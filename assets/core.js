/* ===== EyG Core · núcleo compartido: Odoo + helpers + login/roles + shell ===== */
window.EYG = (function(){
  const SUPABASE_URL  = "https://yxotopoklgjowcudveoj.supabase.co";
  const SUPABASE_ANON = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6Inl4b3RvcG9rbGdqb3djdWR2ZW9qIiwicm9sZSI6ImFub24iLCJpYXQiOjE3ODQ0OTE3OTAsImV4cCI6MjEwMDA2Nzc5MH0.39DqIenUuRZovmgG89R_JgHco4Lg6OvmP9AgF1Hd7rQ";
  const RPC_URL = SUPABASE_URL + "/functions/v1/odoo-rpc";

  /* ---- BASE del sitio (auto-detectada desde la ubicación de core.js) ----
     Sirve para que TODOS los links internos sean absolutos desde la raíz del Core
     (ej. https://drogueriaeyg.com.ar/core/) y no rompan al navegar entre subcarpetas. */
  const SELF = (typeof document!=="undefined" && document.currentScript && document.currentScript.src) || "";
  const BASE = (typeof window!=="undefined" && window.EYG_BASE) || SELF.replace(/assets\/core\.js(\?.*)?$/,"") || "/";
  function abs(p){ if(!p||p==="#") return p||"#"; if(/^(https?:|mailto:|tel:|#)/.test(p)) return p; return BASE + String(p).replace(/^\.?\//,""); }

  let sb = null;
  function supa(){ if(!sb){ if(!window.supabase) throw new Error("supabase-js no cargó"); sb = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON); } return sb; }

  /* ---- Límite de concurrencia hacia Odoo --------------------------------
     Odoo Online (SaaS) tiene pocos workers: mandarle ~15 requests en paralelo
     (ráfagas de .map/Promise.all) lo satura y TODAS tardan ~20 s (medido en los
     logs de la edge function). Con ~4 en vuelo cada una vuelve en ~0.6-1 s. Este
     gate encola el resto. Lo comparten EYG.rpc y los wrappers locales de cada
     módulo (panel/precios/cobranzas/egresos) vía EYG.gate. Solo limita el fetch;
     los reintentos con backoff sueltan el turno mientras esperan. */
  const RPC_MAX = 4;
  /* `peso` (21/10/2026): un LOTE de N consultas ocupa min(N,4) turnos, porque del
     otro lado el conector las corre de a 4 a la vez. Así una pestaña nunca tiene
     más de 4 consultas en Odoo al mismo tiempo, vengan sueltas o en lote. */
  let _rpcActive = 0; const _rpcQ = [];
  function _rpcNext(){
    while(_rpcQ.length && (_rpcActive===0 || _rpcActive + _rpcQ[0].w <= RPC_MAX)){
      const x = _rpcQ.shift(); _rpcActive += x.w; x.go();
    }
  }
  function gate(fn, peso){
    const w = Math.max(1, Math.min(RPC_MAX, (peso|0) || 1));
    return new Promise((res,rej)=>{
      _rpcQ.push({ w, go:()=>{ Promise.resolve().then(fn).then(res,rej).finally(()=>{ _rpcActive -= w; _rpcNext(); }); } });
      _rpcNext();
    });
  }

  /* ---- Quién está escribiendo (para que Odoo lo firme con su nombre) ----
     Odoo le atribuye TODO lo que entra por la API al usuario de las credenciales
     del conector. Por eso, hasta acá, cada nota que el Core dejaba en Odoo salía
     firmada siempre por la misma persona, la hubiera escrito quien la hubiera
     escrito. El arreglo es que el navegador se identifique: mandamos el token de
     la sesión de Supabase y odoo-rpc, del otro lado, cruza ese email contra el
     usuario de Odoo y firma la nota a nombre de quien la escribió. Sin sesión,
     firma Droguería EyG.
     El token se cachea un minuto: getSession() lee del almacenamiento local, pero
     una pantalla dispara decenas de consultas y no hace falta releerlo en cada una.
     REGLA: todo wrapper de rpc de un módulo tiene que mandar estos headers
     (EYG.rpcHead()); si no, la nota vuelve a salir sin nombre.

     ---- Odoo (edge function odoo-rpc) ---- */
  let _tok = { v:null, at:0 };
  async function rpcHead(){
    const h = { "Content-Type":"application/json" };
    try{
      if(!_tok.v || Date.now()-_tok.at > 60000){
        const s = await session();
        _tok = { v:(s && s.access_token) || null, at:Date.now() };
      }
      if(_tok.v) h.Authorization = "Bearer " + _tok.v;
    }catch(e){ /* sin sesión: la nota queda a nombre de Droguería EyG */ }
    return h;
  }

  /* ---- CUÁNDO SE REINTENTA (21/10/2026) ----------------------------------
     Antes se reintentaba TODO error hasta 4 veces. Eso multiplicaba la carga de
     Odoo justo cuando estaba más lento: el recálculo completo del motor de
     precios (run 1213) tarda 1-3 min, el conector corta a los 40 s, y el Core lo
     mandaba de nuevo → hasta 4 recálculos completos A LA VEZ peleándose por los
     mismos precios. Lo mismo con un error de Odoo (un UserError no se arregla
     reintentando) y con las escrituras (un create repetido duplica).
     Regla: sólo se reintenta lo que falló EN EL CAMINO (red, 429, 502-504,
     http2) — nunca un corte por tiempo ni un error de Odoo — y sólo las
     LECTURAS; una escritura se reintenta una vez únicamente si ni llegó. */
  const RPC_LECTURA = /^(search_read|read|search|search_count|read_group|name_search|fields_get|get_param|default_get|web_search_read|web_read|search_fetch|check_access_rights|get_field_translations|compute_all)$/;
  function rpcReintentable(method, msg, llego){
    const m = String(msg||"");
    if(/abort|tiempo|timeout|timed out/i.test(m)) return false;              // tardó: repetirlo sólo suma carga
    const enElCamino = /Failed to fetch|NetworkError|Load failed|http2|connection error|SendRequest|EOF|reset|ECONN|429|502|503|504|RateLimit|Too Many|Unexpected token|JSON/i.test(m);
    if(!enElCamino) return false;                                            // error de Odoo: no se arregla solo
    if(RPC_LECTURA.test(method||"")) return true;
    return !llego && method !== "run";                                       // escritura: sólo si ni salió
  }

  const _maxIntentos = method => RPC_LECTURA.test(method) ? 4 : 2;
  const _espera = i => new Promise(res=>setTimeout(res,900*(i+1)));

  /* Una consulta sola, con su política de reintentos. `desde` = intentos ya gastados. */
  async function _rpcUna(it, desde){
    const head = await rpcHead();
    const max = _maxIntentos(it.method);
    for(let i=desde||0;i<max;i++){
      let llego = false;
      try{
        const r = await gate(()=>fetch(RPC_URL,{method:"POST",headers:head,body:JSON.stringify({model:it.model,method:it.method,args:it.args,kwargs:it.kwargs})}));
        llego = r.status < 502;   // respondió el conector (aunque sea con error); 502-504 = no llegó
        const j = await r.json(); if(j.error) throw new Error(typeof j.error==="string"?j.error:JSON.stringify(j.error));
        return j.result;
      }catch(e){
        if(i===max-1 || !rpcReintentable(it.method, e && e.message, llego)) throw e;
        await _espera(i);
      }
    }
  }

  /* ---- LOTES (21/10/2026) ---------------------------------------------------
     Cada viaje al conector cuesta lo mismo pida una cosa o diez. Las pantallas
     piden de a muchas juntas (Promise.all): el Panel ~60 al abrir, el Líder ~120.
     Ahora las que se piden en el mismo instante viajan JUNTAS (hasta 10 por
     viaje): medido, 14 consultas sueltas = 2,8-3,2 s; en un lote = 1,4 s, y
     Supabase cuenta 1 llamada en vez de 14. Cada consulta del lote anda o falla
     por su cuenta, con los mismos reintentos que si hubiera ido sola. */
  const LOTE_MAX = 10;
  let _lote = [], _loteT = null;
  function _encolar(it){
    return new Promise((res,rej)=>{
      it.res = res; it.rej = rej; _lote.push(it);
      if(!_loteT) _loteT = setTimeout(_despachar, 0);
    });
  }
  function _despachar(){
    _loteT = null; const todos = _lote; _lote = [];
    for(let i=0;i<todos.length;i+=LOTE_MAX) _enviarLote(todos.slice(i,i+LOTE_MAX));
  }
  function _fallo(it, err, llego){
    if(_maxIntentos(it.method) > 1 && rpcReintentable(it.method, err && err.message, llego))
      _espera(0).then(()=>_rpcUna(it, 1)).then(it.res, it.rej);
    else it.rej(err);
  }
  async function _enviarLote(items){
    if(items.length === 1){ const it = items[0]; _rpcUna(it, 0).then(it.res, it.rej); return; }
    let llego = false, j = null, err = null;
    try{
      const head = await rpcHead();
      const body = JSON.stringify({ batch: items.map(x=>({model:x.model, method:x.method, args:x.args, kwargs:x.kwargs})) });
      const r = await gate(()=>fetch(RPC_URL,{method:"POST",headers:head,body}), items.length);
      llego = r.status < 502;
      j = await r.json();
    }catch(e){ err = e; }
    if(j && j.ok && Array.isArray(j.results) && j.results.length === items.length){
      j.results.forEach((x,i)=>{ if(x && x.ok) items[i].res(x.result); else _fallo(items[i], new Error((x && x.error) || "Error de Odoo"), true); });
      return;
    }
    // Falló el viaje entero (red, sesión vencida…): cada una sigue su regla de reintento.
    const e2 = err || new Error((j && (typeof j.error==="string" ? j.error : JSON.stringify(j.error))) || "Error del conector");
    for(const it of items) _fallo(it, e2, llego);
  }

  /* Devuelve el resultado TAL CUAL lo da Odoo (null incluido). Es lo que usan los
     wrappers propios de cada módulo (panel, precios, control, cobranzas, egresos). */
  function rpcExacto(model,method,args=[],kwargs={}){
    return _encolar({model, method, args, kwargs});
  }
  /* EYG.rpc de siempre: si Odoo devuelve null/undefined entrega {ok:true,result},
     igual que antes, para no cambiarle nada a quien ya lo usa. */
  async function rpc(model,method,args=[],kwargs={}){
    const r = await rpcExacto(model,method,args,kwargs);
    return r ?? {ok:true, result:r};
  }

  /* ---- helpers ---- */
  /* ---- QUÉ CUENTA COMO VENTA ----------------------------------------------
     No toda factura de venta de Odoo es una venta. El diario **Redondeo**
     (id 39, tipo caja) emite `out_invoice`/`out_refund` de verdad, pero son
     ajustes que hace Tesorería para acomodar cuentas de clientes — mover deuda
     de una farmacia a otra, cerrar diferencias. El producto de esos renglones
     es "REDONDEO FC" y NO tienen pedido de venta detrás.

     Medido el 24/9/2026: en el mes en curso eran **$24.259.773 = 7,3%** de lo
     que el Inicio mostraba como facturado. En 12 meses, $37,8M (0,9%).
     También aparecen sueltos Mercado Pago (27), Cheques Rechazados (17) y
     Efectivo B (35), con montos chicos.

     La regla es por TIPO de diario, no por id: así se mantiene sola si mañana
     crean otro diario de ajuste. Los diarios de venta reales son "Ventas AFIP
     PdV 005" (9), "Proforma EYG" (34) y la Proforma vieja (28, inactiva).

     ⚠️ Va SÓLO donde el número significa "vendimos / facturamos". NO va donde
     significa deuda o imputación de pagos (cobranzas, cheques, situación
     crediticia): esas facturas de ajuste SÍ son deuda real del cliente y hay
     que poder imputarles un cobro. Tampoco hace falta en las consultas que ya
     se scopean por `sale_line_ids` (facturado por comercial), porque sin pedido
     detrás esos renglones ya quedan afuera — verificado, 0 de 123. */
  const VENTA_REAL = ["journal_id.type","=","sale"];

  /* TRIANGULACION (categoría 448): productos que se facturan con entrega directa del
     proveedor al cliente. No pasan por el depósito, así que no tienen stock ni costo
     propio y su precio lo replica el cron 100 desde el producto original.
     Las comerciales NO los ven en el Core: esas ventas se cargan desde Odoo, para que
     nadie los elija por error creyendo que es el producto de depósito. La mayoría de
     las búsquedas ya los deja afuera porque piden `qty_available > 0` y estos son
     consumibles (siempre 0); este dominio es para las que buscan sin filtro de stock. */
  const CAT_OCULTAS = [448];
  const SIN_OCULTAS = ["!", ["categ_id","child_of",CAT_OCULTAS]];

  /* ---------- QUE CUENTA COMO TRIANGULACION (un solo criterio para todo el Core) ----------
     La regla del negocio la puso Direccion: Lazzari y Sanchez Victoria son clientes de
     triangulacion SIEMPRE, todo lo que se les vende. Los demas casos son mixtos (un mismo
     pedido con renglones triangulados y normales), y ahi el corte va por renglon.

     Por eso son TRES condiciones en OR, y hacen falta las tres:
       · TRI_PARTNERS  el cliente. Es la regla real, y la unica que ve un pedido que
                       todavia no se facturo ni usa los productos TRI-.
       · TRI_CUENTA    la cuenta de ingresos del renglon de factura. Es la que recoge la
                       historia: las facturas de junio a agosto 2026 se hicieron con los
                       productos REALES y se reclasificaron despues.
       · CAT_OCULTAS   la categoria del producto (los codigos TRI-). Ve el renglon del
                       pedido antes de facturarlo.
     Verificado el 29/09/2026: las tres juntas dan lo mismo que la cuenta sola en los cuatro
     meses que hay (jun 19.875.000 · jul 37.338.500 · ago 64.217.490 · sep 46.451.500), asi
     que no se pisan ni suman de mas.

     SI APARECE OTRO CLIENTE DE TRIANGULACION HAY QUE AGREGARLO ACA. No se usa etiqueta de
     contacto porque en esta base las etiquetas son los RUBROS y meter una mas los ensucia. */
  const TRI_PARTNERS = [4117, 4215];   // Lazzari, Augusto · SANCHEZ VICTORIA BELEL
  const TRI_CUENTA   = 409;            // 4.1.1.01.040 Venta de mercaderia TRIANGULACION
  /* renglon de FACTURA (account.move.line) */
  const TRI_DOM_FACT = ["|","|",["partner_id","child_of",TRI_PARTNERS],
                                ["account_id","=",TRI_CUENTA],
                                ["product_id.categ_id","child_of",CAT_OCULTAS]];
  /* renglon de PEDIDO (sale.order.line). Aca NO va la cuenta: cruzar a
     account.move.line desde el pedido obliga a leer contabilidad, y el Inicio lo miran
     roles que no tienen ese permiso. No hace falta: verificado el 29/09/2026 que
     CLIENTE o CATEGORIA dan el total completo ($167.882.490, diferencia $0,00 contra el
     criterio con cuenta). Los pedidos de Lazzari y Sanchez entran por cliente y el
     mixto de Rosaint por categoria. */
  const TRI_DOM_PED  = ["|",["order_partner_id","child_of",TRI_PARTNERS],
                            ["product_id.categ_id","child_of",CAT_OCULTAS]];
  const TRI_COLOR = "#8E5FBF";

  /* PLATA: SIEMPRE con centavos y al centavo de Odoo (regla del 20/10/2026, pedido
     de los comerciales de Instituciones: "$1.234" no es "$1.233,57").
     r2 redondea como Odoo (al centavo, mitad hacia arriba). El toPrecision limpia
     el ruido del punto flotante: 10172,9 × 3 × 0,25 da 7629,674999… en JS y Odoo
     lo guarda 7629,68 — sin esto mostraríamos 7629,67. */
  const r2 = n => { n=+n||0; const s=n<0?-1:1; return s*Math.round(+(Math.abs(n)*100).toPrecision(15))/100; };
  const money = n => "$"+r2(n).toLocaleString("es-AR",{minimumFractionDigits:2,maximumFractionDigits:2});
  /* % de descuento IGUAL que Odoo (13/11/2026, Diego: "lo que se muestra debe ser lo que se cobra al cliente").
     Odoo guarda el descuento con 4 decimales (decimal.precision "Discount" = 4): r4 redondea igual, pct lo
     muestra así y sin ceros de más ("40%", "40,3571%"), pctDe saca el % de un precio contra su base (PVP o
     precio de lista). pctIn es el valor EXACTO para un campo editable (fracción → %): nunca recortado, porque
     lo que se lee del campo es lo que se vuelve a guardar. NUNCA Math.round para un % que ve el cliente. */
  const r4 = n => { n=+n||0; const s=n<0?-1:1; return s*Math.round(+(Math.abs(n)*10000).toPrecision(15))/10000; };
  const pct = n => r4(n).toLocaleString("es-AR",{minimumFractionDigits:0,maximumFractionDigits:4})+"%";
  const pctDe = (precio, base) => (+base>0) ? r4((1-(+precio||0)/(+base))*100) : 0;
  const pctIn = f => +((+f||0)*100).toPrecision(12);
  /* Totales de un pedido IGUAL que Odoo (EyG usa "round_globally", verificado
     contra 600 pedidos el 20/10/2026): cada renglón neto = precio × cant al
     centavo; el IVA se calcula UNA vez por alícuota sobre la suma de los netos de
     esa alícuota, y recién ahí se redondea. Sumar el IVA renglón por renglón
     erra por centavos. lineas = [{neto, tasa}] con tasa en fracción (0,21). */
  const totalesOdoo = lineas => {
    let neto=0; const porTasa={};
    (lineas||[]).forEach(l=>{ const n=r2(l.neto); neto+=n; const t=+l.tasa||0; if(t>0) porTasa[t]=(porTasa[t]||0)+n; });
    const ivas=Object.keys(porTasa).map(t=>({tasa:+t, base:r2(porTasa[t]), iva:r2(porTasa[t]*(+t))})).sort((a,b)=>b.tasa-a.tasa);
    neto=r2(neto); const iva=r2(ivas.reduce((s,x)=>s+x.iva,0));
    return {neto, iva, total:r2(neto+iva), ivas};
  };
  const esc = s => (s==null?"":String(s)).replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
  const hace = d => { const t=new Date(); t.setDate(t.getDate()-d); return t.toISOString().slice(0,10); };

  /* Fechas en hora de Argentina. Odoo guarda todo en UTC: si comparamos contra
     la hora del navegador, entre las 21 y las 24 los pedidos "de hoy" caen en
     el día siguiente. Siempre resolver el día/hora con estos helpers. */
  const TZ = "America/Argentina/Buenos_Aires";
  function argToday(){ return new Intl.DateTimeFormat("en-CA",{timeZone:TZ}).format(new Date()); }
  function argParts(s){
    const d = new Date(String(s).replace(" ","T")+"Z");
    const p = new Intl.DateTimeFormat("en-CA",{timeZone:TZ,year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",hour12:false}).formatToParts(d);
    const g={}; p.forEach(x=>g[x.type]=x.value);
    const hh = (+g.hour)%24;
    return {date:`${g.year}-${g.month}-${g.day}`, hour:hh, min:+g.minute, frac:hh+(+g.minute)/60, hm:String(hh).padStart(2,"0")+":"+g.minute};
  }
  function argNowFrac(){
    const p = new Intl.DateTimeFormat("en-CA",{timeZone:TZ,hour:"2-digit",minute:"2-digit",hour12:false}).formatToParts(new Date());
    const g={}; p.forEach(x=>g[x.type]=x.value); return ((+g.hour)%24)+(+g.minute)/60;
  }

  /* ---- Buscadores: poder escribir sin que el campo "se escape" ----
     Los módulos se dibujan con innerHTML. Si el oninput de la búsqueda dispara
     el render de un bloque que CONTIENE al propio <input>, el navegador tira ese
     input y crea uno nuevo: se pierde el foco y la posición del cursor, y a la
     segunda letra ya no se puede seguir escribiendo. Dos remedios, siempre juntos:
       · debounce  -> filtra/consulta recién cuando dejás de tipear
       · repintar  -> devuelve foco y cursor al campo después del render
     Regla para módulos nuevos: TODO campo de búsqueda lleva id, lleva su
     value="${esc(...)}" en el template, y se engancha con EYG.buscador(). */
  const BUSCA_MS = 280;

  function debounce(fn, ms){
    let t;
    const d = function(){ const args=arguments, self=this; clearTimeout(t); t=setTimeout(()=>fn.apply(self,args), ms==null?BUSCA_MS:ms); };
    d.cancel = ()=>clearTimeout(t);
    return d;
  }

  /* Corre fn() (el render) conservando foco y cursor del campo que está activo.
     Necesita que el campo tenga id: es lo único que sobrevive a un innerHTML. */
  function repintar(fn){
    const a = document.activeElement;
    const campo = !!a && /^(INPUT|TEXTAREA)$/.test(a.tagName||"") && !!a.id;
    let ini=null, fin=null;
    if(campo){ try{ ini=a.selectionStart; fin=a.selectionEnd; }catch(e){} }
    fn();
    if(!campo) return;
    const n = document.getElementById(a.id);
    if(!n || n===a) return;                 // el render no lo tocó: no hay nada que restaurar
    try{
      n.focus({preventScroll:true});
      // setSelectionRange no existe en type=number/date/email: por eso el try
      if(ini!=null && n.setSelectionRange) n.setSelectionRange(ini, fin);
    }catch(e){}
  }

  /* Handler listo para pegar en un oninput:
       const buscar = EYG.buscador(v => { ST.q=v; render(); });
       <input id="q" value="${esc(ST.q)}" oninput="buscar(this.value)">
     Para búsquedas que pegan contra Odoo, pasar un ms más alto (350–400). */
  function buscador(aplicar, ms){
    return debounce(function(v){ repintar(()=>aplicar(v)); }, ms);
  }

  /* ---- auth ---- */
  async function session(){ const {data} = await supa().auth.getSession(); return data.session; }

  /* Huella del email. Sirve para dejar un módulo EN PRUEBAS visible sólo para
     algunas personas sin escribir sus direcciones en el repo (que es público). */
  async function huella(txt){
    try{
      const b = new TextEncoder().encode((txt||"").trim().toLowerCase());
      const h = await crypto.subtle.digest("SHA-256", b);
      return [...new Uint8Array(h)].map(x=>x.toString(16).padStart(2,"0")).join("");
    }catch(e){ return ""; }
  }

  /* Sesión vencida ≠ perfil inexistente -----------------------------------
     Cuando se le cambia la contraseña a alguien, su sesión abierta queda muerta.
     El navegador guarda igual la credencial vieja, getSession() la devuelve como
     si sirviera, y la consulta a core_users vuelve con error de token. Como acá
     antes sólo se miraba si vino el DATO (nunca el error), el Core concluía que
     no existía el perfil y mostraba "no hay un perfil en el Core para tu email,
     pedile al administrador que te cree el acceso" — falso, y encima manda a la
     persona a resolverlo donde no está el problema. Pasó con una comercial y
     después con un socio, a quien le restablecimos la clave al aire por este
     cartel. Ahora se detecta el token muerto, se cierra la sesión sucia y se
     muestra el formulario de ingreso, que es lo único que hace falta. */
  let _sesionVencida = false;
  let _errorPerfil = false;   // no se pudo leer el perfil por conexión (≠ no existe)
  const esErrorDeSesion = e => !!e && /jwt|jws|token|PGRST301|PGRST302|invalid.*claim/i
    .test(String(e.code||"") + " " + String(e.message||""));

  async function perfil(){
    _sesionVencida = false; _errorPerfil = false;
    const s = await session(); if(!s) return null;
    const email = (s.user.email||"").toLowerCase();
    const leer = () => supa().from("core_users").select("email,nombre,rol,comercial_ref,activo,debe_cambiar_pwd,modulos_extra,modulos_quita").eq("email",email).maybeSingle();
    let {data, error} = await leer();
    if(!data && esErrorDeSesion(error)){
      _sesionVencida = true;
      try{ await supa().auth.signOut(); }catch(e){}
      return null;
    }
    /* 23/12/2026 · Ruth vio "No hay un perfil en el Core" teniendo perfil activo.
       Si la credencial guardada quedó vieja (otra pestaña la renovó, la compu
       estuvo suspendida), la consulta sale SIN usuario y la base la contesta
       vacía, sin error: parecía que no existía el perfil. Antes de decir eso se
       confirma la sesión con el servidor, se renueva y se lee de nuevo. Si la
       sesión ya no sirve → a ingresar; si es la conexión → "reintentá", nunca
       "no hay perfil". */
    if(!data){
      let gu = null, ge = null;
      try{ ({data:gu, error:ge} = await supa().auth.getUser()); }catch(e){ ge = e; }
      if(ge && (ge.status===401 || ge.status===403 || esErrorDeSesion(ge) || /session|refresh/i.test(String(ge.message||"")))){
        _sesionVencida = true;
        try{ await supa().auth.signOut(); }catch(e){}
        return null;
      }
      if(ge || !gu || !gu.user){ _errorPerfil = true; return null; }
      let re = null;
      try{ ({error:re} = await supa().auth.refreshSession()); }catch(e){ re = e; }
      if(re){ _sesionVencida = true; try{ await supa().auth.signOut(); }catch(e){} return null; }
      ({data, error} = await leer());
      if(!data && esErrorDeSesion(error)){
        _sesionVencida = true;
        try{ await supa().auth.signOut(); }catch(e){}
        return null;
      }
      if(!data && error){ _errorPerfil = true; return null; }
    }
    if(data) data._h = await huella(data.email || email);
    /* Interruptores del Core (core_config). Se leen acá, una vez, para que el
       encierro del comercial —que es sincrónico— pueda consultarlos. Encender
       algo es cambiar una fila en la base: no hay que tocar código ni publicar. */
    if(data){
      data._cfg = {};
      try{
        const {data:cfg} = await supa().from("core_config").select("clave,valor");
        for(const c of cfg||[]) data._cfg[c.clave]=c.valor;
      }catch(e){ /* sin config, todo queda apagado, que es lo seguro */ }
    }
    return data;
  }
  async function login(email,pwd){ return await supa().auth.signInWithPassword({email:(email||"").trim().toLowerCase(),password:pwd}); }
  async function logout(){ try{ await supa().auth.signOut(); }catch(e){} location.href=BASE; }

  /* ---- Encierro del rol "comercial" ------------------------------------
     Un comercial vive dentro de su sesión de venta y nada más: puede estar en
     su panel y en "Cargar venta" (que se abre desde adentro del panel). Cualquier
     otra página del Core (inicio, precios, comunicaciones, etc.) lo devuelve a su
     panel. Su menú/tarjetas quedan sólo con "Mi Panel" (ver puedeVer). Convive con
     los permisos por persona: si a un comercial se le concede un módulo suelto
     (modulos_extra), esa página SÍ lo deja entrar. Se aplica en requireAuth y en
     guard, apenas se confirma el perfil. Reversible: borrar este bloque y sus dos
     llamadas + la línea de puedeVer. */
  const COMERCIAL_OK = ["panel.html","vender.html","pendientes.html","cotizador.html"];
  function comercialLock(p){
    if(!p || p.rol!=="comercial") return false;
    if(typeof location==="undefined") return false;
    const file = (location.pathname.split("/").pop()||"").toLowerCase();
    if(COMERCIAL_OK.includes(file)) return false;   // ya está donde puede estar
    /* WhatsApp: se abre para comerciales solo si el interruptor está encendido.
       Adentro es de solo lectura y recortado a sus clientes por el servidor
       (wsp-visibles), no por esta página. */
    if(file==="whatsapp.html" && p._cfg && p._cfg.wsp_comerciales===true) return false;
    const mk = railActiveKey();                     // ¿esta página es un módulo concedido?
    if(mk && (p.modulos_extra||[]).includes(mk)) return false;
    location.replace(abs("comercial/panel.html"));  // el resto → a su panel
    return true;
  }

  /* El equipo de Medycin (rol "medycin") sólo usa su sección (tablero y gestión de afiliados), que tiene su
     propia pantalla y su propio ingreso con la marca de Medycin. Si cae en cualquier otra
     página del Core, va al tablero: nunca ve el resto del sistema. */
  function medycinLock(p){
    if(!p || p.rol!=="medycin") return false;
    location.replace(abs("medicyn/tablero.html"));
    return true;
  }

  /* Portón: requireAuth(rolesPermitidos, cb). [] = cualquier logueado. admin/direccion pueden todo. */
  async function requireAuth(roles, cb){
    document.body.innerHTML = '<div class="gate"><div class="spinner"></div><div>Verificando acceso…</div></div>';
    let s; try{ s = await session(); }catch(e){ showLogin(); return; }
    if(!s){ showLogin(); return; }
    const p = await perfil();
    if(_sesionVencida){ showLogin(); return; }          // credencial muerta: a ingresar de nuevo
    if(_errorPerfil){ gateMsg("⚠️","No pudimos verificar tu acceso","Hubo un problema de conexión. Recargá la página en unos segundos; si sigue, cerrá sesión y volvé a ingresar.", false); return; }   // no se pudo leer el perfil (conexión)
    if(!p || !p.activo){ gateMsg("🔒","Sin acceso", accesoMsg(p,s), false); return; }
    if(comercialLock(p)) return;   // comercial fuera de su panel → a su panel
    if(medycinLock(p)) return;     // equipo de Medycin → a su gestión de afiliados
    /* Permisos por persona, igual que en guard(): una concesión (modulos_extra)
       habilita el módulo aunque no sea del rol, y una quita lo bloquea aunque el
       rol lo traiga. Sin esto, habilitarle un módulo a alguien desde "Usuarios y
       accesos" no tenía ningún efecto en las páginas que entran por acá. */
    const mk = railActiveKey();
    const extra = !esSuper(p._h) && !!mk && (p.modulos_extra||[]).includes(mk);
    const quita = !esSuper(p._h) && !!mk && (p.modulos_quita||[]).includes(mk);
    let ok = esSuper(p._h) || p.rol==="admin" || p.rol==="direccion" || !roles.length || roles.includes(p.rol);
    if(quita) ok=false; else if(!ok && extra) ok=true;
    if(!ok){ gateMsg("⛔","No autorizado","Este módulo no está habilitado para tu rol ("+p.rol+").",true); return; }
    if(p.debe_cambiar_pwd){ showChangePwd({force:true}); return; }
    document.body.innerHTML = "";
    cb(p);
  }

  /* Guard para módulos con HTML propio (NO borra el body en caso OK). Devuelve el perfil o nunca resuelve (mostrando login/no-autorizado). */
  async function guard(roles, opts){
    let s; try{ s = await session(); }catch(e){ showLogin(); return new Promise(()=>{}); }
    if(!s){ showLogin(); return new Promise(()=>{}); }
    const p = await perfil();
    if(_sesionVencida){ showLogin(); return new Promise(()=>{}); }   // credencial muerta: a ingresar de nuevo
    if(_errorPerfil){ gateMsg("⚠️","No pudimos verificar tu acceso","Hubo un problema de conexión. Recargá la página en unos segundos; si sigue, cerrá sesión y volvé a ingresar.", false); return new Promise(()=>{}); }   // no se pudo leer el perfil (conexión)
    if(!p || !p.activo){ gateMsg("🔒","Sin acceso", accesoMsg(p,s), false); return new Promise(()=>{}); }
    if(comercialLock(p)) return new Promise(()=>{});   // comercial fuera de su panel → a su panel
    if(medycinLock(p)) return new Promise(()=>{});     // equipo de Medycin → a su gestión de afiliados
    /* Permisos por persona: resolvemos el módulo actual por el archivo (mismo
       criterio que el menú). Una concesión (extra) habilita incluso un módulo
       EN PRUEBAS; una quita lo bloquea. Los supers no se ven afectados. */
    const mk = railActiveKey();
    const extra = !esSuper(p._h) && !!mk && (p.modulos_extra||[]).includes(mk);
    const quita = !esSuper(p._h) && !!mk && (p.modulos_quita||[]).includes(mk);
    // Módulo EN PRUEBAS: sólo huellas listadas, super, o concesión explícita
    const pr = opts && opts.pruebas;
    /* Un interruptor de core_config puede liberar un módulo en pruebas para
       ciertos roles (opts.abre = {clave, roles}). Se usa en WhatsApp: sin él,
       el candado de pruebas frenaría a las comerciales aunque el interruptor
       esté encendido. */
    const abre = opts && opts.abre;
    const liberado = !!(abre && p._cfg && p._cfg[abre.clave]===true && (abre.roles||[]).includes(p.rol));
    if(pr && pr.length && !pr.includes(p._h) && !esSuper(p._h) && !extra && !liberado){
      gateMsg("🚧","En preparación","Este módulo todavía se está construyendo. Va a estar disponible para todo el equipo cuando esté listo.",true);
      return new Promise(()=>{});
    }
    let ok = esSuper(p._h) || p.rol==="admin" || p.rol==="direccion" || !roles.length || roles.includes(p.rol);
    if(quita) ok=false; else if(!ok && extra) ok=true;
    if(!ok){ gateMsg("⛔","No autorizado","Este módulo no está habilitado para tu rol ("+p.rol+").",true); return new Promise(()=>{}); }
    if(p.debe_cambiar_pwd){ showChangePwd({force:true}); return new Promise(()=>{}); }
    try{ rail(p); }catch(e){}   // admin: menú lateral siempre visible (módulos de chrome propio)
    try{ portalVivo(p); }catch(e){}
    return p;
  }

  /* Portal en vivo (assets/portal-vivo.js): la plaquita que avisa a la comercial
     cuando una farmacia de su cartera entra al portal y qué está mirando. Se carga
     aparte y sólo para quien la usa, así no pesa en el resto de las pantallas. */
  function portalVivo(p){
    if(typeof document==="undefined" || window.__eygVivo) return;
    if(!(esSuper(p._h) || ["admin","direccion","comercial","lider"].includes(p.rol))) return;
    if(document.body && document.body.getAttribute("data-eyg-vivo")==="no") return;
    window.__eygVivo=1;
    const s=document.createElement("script");
    s.src=BASE+"assets/portal-vivo.js?v=3"; s.async=true;
    s.onload=()=>{ try{ window.EYGPortalVivo.start(p); }catch(e){} };
    document.head.appendChild(s);
  }

  /* Mensaje del gate "Sin acceso" que dice el email exacto: si no hay perfil, es porque
     no existe una fila en core_users con ESE email; si existe pero inactivo, avisa eso.
     Sirve para diagnosticar altas (email mal tipeado / mayúsculas / dominio distinto). */
  function accesoMsg(p, s){
    const em = (s&&s.user&&s.user.email)||"";
    if(p && !p.activo) return "Tu perfil ("+em+") está desactivado (activo=false). Avisá al administrador.";
    return "No hay un perfil en el Core para "+em+". El administrador tiene que crear tu acceso con ese email exacto.";
  }
  function gateMsg(ic,t,d,back){
    document.body.innerHTML = `<div class="gate"><div class="big">${ic}</div><h3>${esc(t)}</h3><p>${esc(d)}</p>`+
      (back?'<div style="margin-top:16px"><a class="btn-teal" href="'+BASE+'">Ir al inicio</a></div>':"")+
      `<div style="margin-top:14px"><a href="#" onclick="EYG.logout();return false" style="font-size:13px;color:var(--gris)">Cerrar sesión</a></div></div>`;
  }

  function showLogin(){
    document.body.innerHTML = `<div class="login-scrim"><div class="login-card">
      <div class="brand"><div class="mono">E<span class="y">y</span>G</div><div class="d">DROGUERÍA</div></div>
      <h2>EyG Core</h2><div class="sub">Ingresá con tu email para continuar</div>
      <label>Email</label><input id="lg-email" type="email" autocomplete="username" placeholder="nombre@drogueriaeyg.com.ar">
      <label>Contraseña</label><input id="lg-pwd" type="password" autocomplete="current-password" placeholder="••••••••">
      <button class="btn" id="lg-btn">Entrar</button>
      <div class="msg" id="lg-msg"></div>
      <div style="text-align:center;margin-top:12px"><a href="#" id="lg-forgot" style="font-size:13px;color:var(--gris);text-decoration:none">¿Olvidaste tu contraseña?</a></div>
      <div class="hint">Panel interno de Droguería EyG · uso exclusivo del personal</div>
    </div></div>`;
    const em=document.getElementById("lg-email"), pw=document.getElementById("lg-pwd"), bt=document.getElementById("lg-btn"), ms=document.getElementById("lg-msg");
    async function go(){
      ms.className="msg"; ms.textContent="";
      if(!em.value||!pw.value){ ms.className="msg err"; ms.textContent="Completá email y contraseña."; return; }
      bt.disabled=true; bt.textContent="Entrando…";
      const {error} = await login(em.value, pw.value);
      if(error){ bt.disabled=false; bt.textContent="Entrar"; ms.className="msg err"; ms.textContent=/Invalid|credentials/i.test(error.message)?"Email o contraseña incorrectos.":error.message; return; }
      ms.className="msg ok"; ms.textContent="¡Listo!"; setTimeout(()=>location.reload(),300);
    }
    bt.onclick=go; pw.addEventListener("keydown",e=>{ if(e.key==="Enter") go(); });
    /* Olvidé mi contraseña: manda el mail de restablecimiento (SMTP de Supabase)
       que aterriza en recuperar.html con una sesión de recuperación. */
    const fg=document.getElementById("lg-forgot");
    if(fg) fg.onclick=async e=>{
      e.preventDefault();
      const email=(em.value||"").trim().toLowerCase();
      ms.className="msg";
      if(!email){ ms.className="msg err"; ms.textContent="Escribí tu email arriba y volvé a tocar el enlace."; em.focus(); return; }
      const t0=fg.textContent; fg.textContent="Enviando…";
      const {error}=await supa().auth.resetPasswordForEmail(email,{redirectTo:BASE+"recuperar.html"});
      fg.textContent=t0;
      if(error){ ms.className="msg err"; ms.textContent="No pude enviar el mail: "+error.message; return; }
      ms.className="msg ok"; ms.textContent="Te enviamos un mail para restablecer la contraseña. Revisá tu casilla (y el spam).";
    };
    em.focus();
  }

  /* Marca la fila del usuario como "ya cambió la contraseña" (función SECURITY DEFINER en la DB) */
  async function markPwdChanged(){ try{ await supa().rpc("mark_password_changed"); }catch(e){} }

  /* Cambio de contraseña. {force:true} = obligatorio en el primer ingreso (sin cancelar). Sin force = autoservicio. */
  function showChangePwd(opts){
    const force = !!(opts&&opts.force);
    document.body.innerHTML = `<div class="login-scrim"><div class="login-card">
      <div class="brand"><div class="mono">E<span class="y">y</span>G</div><div class="d">DROGUERÍA</div></div>
      <h2>${force?"Creá tu contraseña":"Cambiar contraseña"}</h2>
      <div class="sub">${force?"Por seguridad, definí una contraseña propia para continuar.":"Elegí una contraseña nueva para tu cuenta."}</div>
      <label>Nueva contraseña</label><input id="np1" type="password" autocomplete="new-password" placeholder="Mínimo 8 caracteres">
      <label>Repetir contraseña</label><input id="np2" type="password" autocomplete="new-password" placeholder="Repetí la contraseña">
      <button class="btn" id="npb">Guardar contraseña</button>
      <div class="msg" id="npm"></div>
      ${force?'<div class="hint">Panel interno de Droguería EyG · uso exclusivo del personal</div>':'<div class="hint"><a href="#" id="npcancel" style="color:var(--gris)">Cancelar</a></div>'}
    </div></div>`;
    const a=document.getElementById("np1"), b=document.getElementById("np2"), bt=document.getElementById("npb"), ms=document.getElementById("npm");
    const cancel=document.getElementById("npcancel"); if(cancel) cancel.onclick=e=>{ e.preventDefault(); location.reload(); };
    async function go(){
      ms.className="msg"; ms.textContent="";
      if((a.value||"").length<8){ ms.className="msg err"; ms.textContent="La contraseña debe tener al menos 8 caracteres."; return; }
      if(a.value!==b.value){ ms.className="msg err"; ms.textContent="Las contraseñas no coinciden."; return; }
      bt.disabled=true; bt.textContent="Guardando…";
      const {error} = await supa().auth.updateUser({password:a.value});
      if(error){ bt.disabled=false; bt.textContent="Guardar contraseña"; ms.className="msg err"; ms.textContent=error.message; return; }
      await markPwdChanged();
      ms.className="msg ok"; ms.textContent="¡Contraseña actualizada!"; setTimeout(()=>location.reload(),600);
    }
    bt.onclick=go; b.addEventListener("keydown",e=>{ if(e.key==="Enter") go(); });
    a.focus();
  }

  /* ---- shell ---- */
  function topbar({title, back, perfil}={}){
    return `<div class="eyg-top"><span class="mono">E<span class="y">y</span>G</span><span class="tag">Core</span>`+
      (back?`<a class="back" href="${back}">← Inicio</a>`:"")+
      (title?`<span class="back">${esc(title)}</span>`:"")+
      `<div class="who">`+
      (perfil?`<div style="text-align:right"><b>${esc(perfil.nombre||perfil.email)}</b><span class="rol">${esc(perfil.rol)}</span></div>`:"")+
      `<a href="#" onclick="EYG.showChangePwd();return false" style="font-size:12px;color:var(--gris);text-decoration:none;margin-right:6px">🔑 Contraseña</a>`+
      `<button class="out" onclick="EYG.logout()">Salir</button></div></div>`;
  }

  /* ---- registro de módulos + navegación sidebar ---- */
  /* Áreas del Core, en el orden en que se recorren (menú lateral + inicio).
     Un depto sin módulos habilitados NO se dibuja (ver el .filter de sidebar/home):
     "Depósito y Logística" y "Calidad" quedan creados y listos para llenar. */
  const DEPTS = [
    {key:"comercial", nom:"Comercial"},
    {key:"compras",   nom:"Compras y Abastecimiento"},
    {key:"deposito",  nom:"Depósito y Logística"},
    {key:"calidad",   nom:"Calidad"},
    {key:"finanzas",  nom:"Administración y Finanzas"},
    {key:"precios",   nom:"Precios y Rentabilidad"},
    {key:"portal",    nom:"Portal web"},
    {key:"medycin",   nom:"IPAM Salud - Medycin"},
    {key:"manuales",  nom:"Manuales y Capacitación"},
    {key:"direccion", nom:"Dirección"},
    {key:"admin",     nom:"Sistema"},
  ];
  /* Subgrupos dentro de un área. Un módulo con "grupo" se dibuja bajo su subtítulo,
     tanto en el menú lateral como en el inicio. Sirve para que un área grande
     (Administración tiene 11 herramientas) se lea por lo que uno está haciendo
     y no como una lista larga. Un área sin grupos se dibuja como siempre. */
  /* Reorganización 3.0 (2/12/2026, a pedido de Diego: «está toda la info muy
     repartida y es difícil de comprender»). Antes los grupos eran por TEMA
     —Clientes, Bancos y cheques, Gastos y préstamos— y eso mezclaba mirar con
     hacer: el tablero de Cobranzas quedaba al lado del formulario de Altas.
     Ahora se agrupa por LO QUE UNO VIENE A HACER. */
  const GRUPOS = {
    panorama:  {nom:"Cómo va la droguería"},   /* para entender el negocio */
    dia:       {nom:"El día a día"},           /* la operación de todos los días */
    cargar:    {nom:"Cargar y gestionar"},     /* las herramientas que escriben */
    /* grupos viejos: quedan por si algún módulo todavía los referencia */
    clientes:  {nom:"Clientes"},
    tesoreria: {nom:"Bancos y cheques"},
    egresos:   {nom:"Gastos y préstamos"},
  };

  const MODULOS = [
    /* Portal web = TODO lo del portal de clientes (drogueriaeyg.odoo.com) junto:
       cómo viene el portal, la cinta de avisos que ven los clientes y las noticias.
       Acá se irán sumando notificaciones, campañas y demás cosas de la web. */
    {key:"portal", dept:"portal", cat:"Portal web", ico:"🌐", titulo:"Portal web",
      desc:"Cómo viene el portal de clientes: visitas, pedidos online y clientes que entran. Además, la cinta de avisos que ven en el portal y las noticias que se publican.",
      roles:["lider"], ready:true, path:()=>"portal/portal.html"},
    /* EN PRUEBAS: WhatsApp de EyG. Bandeja propia en Core (los mensajes viven en
       Odoo, que es quien habla con Meta) + interruptor del asistente wsp-agente.
       La config del bot es el parámetro eyg.wsp_bot (activo / números de prueba /
       conversaciones tomadas por el equipo). Para liberarlo: borrar la línea
       `pruebas` de acá y el {pruebas:…} del EYG.guard() de comunicaciones/whatsapp.html. */
    /* 24/12/2026 (Diego): se llamaba «WhatsApp»; es la línea principal de EyG con el bot. Renombrado para no confundirlo con la Central de WhatsApp (números de las comerciales). */
    {key:"whatsapp", dept:"comercial", cat:"Comercial", ico:"🤖", titulo:"Bot de WhatsApp",
      desc:"Los mensajes de los clientes: leelos y respondelos desde acá. Con el asistente que atiende consultas simples y te deriva lo importante — lo encendés y apagás vos.",
      roles:["comercial","lider"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"comunicaciones/whatsapp.html"},
    /* Mi WhatsApp (18/12/2026): el número PROPIO de cada comercial en coexistencia
       (sigue en su celular con WhatsApp Business). Chats, sin responder y
       difusiones SOLO por plantilla aprobada (con topes que cuidan la línea:
       el número de Claudia lo bloqueó WhatsApp por mandar ofertas a mano).
       Datos en wspc_* (RLS por número con wspc_puede); Meta → wspc-webhook.
       NO pasa por Odoo ni por el bot. En pruebas: para habilitar a una comercial,
       sumar "miwsp" a sus modulos_extra (el candado de comerciales lo respeta). */
    {key:"miwsp", dept:"comercial", cat:"Comercial", ico:"📲", titulo:"Mi WhatsApp",
      desc:"Tu número de WhatsApp en el Core, sin dejar el celular: quién espera respuesta, tus chats y las ofertas a tu cartera por plantilla oficial.",
      roles:["comercial","lider"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      ocultarJefes:true,   /* 24/12/2026 (Diego): dirección lo ve todo en la Central de WhatsApp; la página sigue abriendo (botón "Abrir chats") */
      path:()=>"comercial/mi-whatsapp.html"},
    /* Desempeño comercial (24/12/2026, pedido de Diego): cómo trabaja cada comercial
       en SU WhatsApp (mensajes, horarios, tiempo activa, respuesta, productos que
       ofrece, chats para leer) cruzado con lo que vende en Odoo. Los números de
       WhatsApp los arma la función wspc_desempeno de Supabase, que solo responde a
       admin y dirección. Solo dirección: incluye leer las conversaciones. */
    {key:"desempeno", dept:"comercial", cat:"Comercial", ico:"📱", titulo:"Central de WhatsApp",
      desc:"Los WhatsApp de EyG en un solo lugar: estado y conexión de cada número, desempeño de cada comercial (mensajes, horarios, respuesta, productos que ofrece, ventas) y todas sus conversaciones.",
      roles:["direccion"], ready:true, path:()=>"comercial/desempeno.html"},
    /* Plataformas: cómo nos va en los portales de compras de salud (Bionexo, y
       más adelante Portada Salud). Los dos números que manda el tablero miden
       cosas distintas y se arreglan al revés: la TASA DE RESPUESTA (renglones
       cotizados / pedidos) mide horas, y la TASA DE ÉXITO (ganados / cotizados)
       mide precio. v1 con el índice completo de 260 cotizaciones; el detalle
       renglón por renglón se recolecta aparte y despacio, porque Bionexo frena
       si se le piden muchas páginas seguidas. */
    {key:"plataformas", dept:"comercial", cat:"Comercial", ico:"🏥", titulo:"Plataformas",
      desc:"Cómo nos va en los portales donde los hospitales piden cotización: cuánto cotizamos, cuánto ganamos, a quién y en qué productos.",
      roles:["lider"], ready:true, path:()=>"comercial/plataformas.html"},
    /* Medycin: los afiliados crónicos de IPAM Salud (Anexo II C) que EyG va a abastecer.
       Qué toma cada uno, con qué cobertura (100% o 40%, la escrita a mano en el
       Anexo), si lo tenemos y, si falta, sus reemplazos EXACTOS: misma droga y
       misma concentración, otro laboratorio (cruce con el vademécum ANMAT).
       Son datos de salud: viven en Supabase (medicyn_*), protegidos por rol con
       medicyn_puede(); nunca en el repo. Por ahora sólo admin y dirección. */
    /* Sección propia (15/12/2026): IPAM Salud le pasó su cartera de afiliados a Medycin y
       la marca es "IPAM Salud - Medycin". Todo lo de esta cartera vive en su área y no en
       Comercial, porque se le va a ofrecer a Medycin como módulo con su propia dirección.
       La clave "medicyn" se mantiene: la usan los permisos por persona. */
    /* Tablero: quién está conectado y qué hace, afiliados nuevos, recetas que llegaron o esperan
       revisión, vencimientos y las charlas con Medy en vivo (medicyn-tablero.sql). */
    {key:"medycin_tablero", dept:"medycin", cat:"IPAM Salud - Medycin", ico:"📊", titulo:"Tablero de Medycin",
      desc:"Lo que pasa en la sección de un vistazo: quién está conectado y qué hace, afiliados nuevos, recetas que llegaron o esperan revisión, vencimientos y las charlas de los afiliados con Medy en vivo.",
      roles:["direccion","medycin"], ready:true, path:()=>"medicyn/tablero.html"},
    {key:"medicyn", dept:"medycin", cat:"IPAM Salud - Medycin", ico:"📋", titulo:"Crónicos · Anexo II C",
      desc:"Los afiliados crónicos de IPAM Salud que atiende Medycin: qué toma cada uno, con qué cobertura y hasta cuándo, si lo tenemos y, si falta, sus reemplazos exactos (misma droga y concentración, otro laboratorio). Incluye el abastecimiento.",
      roles:["direccion"], ready:true, path:()=>"medicyn/index.html"},
    {key:"medycin_portal", dept:"medycin", cat:"IPAM Salud - Medycin", ico:"📱", titulo:"Portal del afiliado",
      desc:"Lo que ve el afiliado con su número: sus medicamentos, la cobertura, hasta cuándo está autorizada y cuánto paga. Hoy en simulación: sólo personal autorizado.",
      roles:["direccion"], ready:true, path:()=>"medicyn/portal.html"},
    /* Gestión de afiliados: la ficha completa de cada afiliado (documento, afiliación, contacto,
       domicilio de entrega, responsable, médico) con historial de cambios. Tiene su propio
       ingreso con la marca de Medycin (medicyn/ingreso.html) y la usa el equipo de Medycin con
       el rol "medycin", que no ve nada más del Core. Datos: medicyn_afiliado (medicyn-afiliados.sql). */
    {key:"medycin_afiliados", dept:"medycin", cat:"IPAM Salud - Medycin", ico:"🗂️", titulo:"Gestión de afiliados",
      desc:"Para el equipo de Medycin: alta y modificación de afiliados con todos sus datos (documento, afiliación, contacto, domicilio de entrega, responsable y médico), sus medicamentos y el historial de cambios.",
      roles:["direccion","medycin"], ready:true, path:()=>"medicyn/afiliados.html"},
    {key:"medycin_medy", dept:"medycin", cat:"IPAM Salud - Medycin", ico:"💬", titulo:"Asistente Medy (WhatsApp)",
      desc:"Todas las charlas del WhatsApp de Medy, con sus fotos: leer, contestar a mano y encender o apagar a Medy para los afiliados.",
      roles:["direccion","medycin"], ready:true, path:()=>"medicyn/medy.html"},
    /* Mercado Libre: la cuenta de ML de EyG (BG20241203094615) al centavo — cada venta con lo
       que descontó ML, cada publicación con su costo del MOTOR DE PRECIOS y su ganancia. Los datos
       vienen de Vendra (donde está conectada la cuenta) por la función ml-vendra; el vínculo
       publicación → producto de Odoo se guarda en el parámetro eyg.ml_vinculos. En pruebas:
       sólo Diego y Germán (17/11/2026). */
    {key:"mercadolibre", dept:"comercial", cat:"Comercial", ico:"🛒", titulo:"Mercado Libre",
      desc:"La cuenta de Mercado Libre al centavo: cada venta con lo que descontó ML y cada publicación con su costo y su ganancia.",
      roles:["direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122","53ab45c75c97fc80109dddf425c8343ca47287b95bcad8ee868cad8fd3d171bd"],
      path:()=>"comercial/mercadolibre.html"},
    {key:"comunicaciones", dept:"direccion", cat:"Dirección", ico:"📣",
      titulo:p=>(p.rol==="admin"||p.rol==="direccion"||p.rol==="lider")?"Comunicaciones":"Novedades",
      desc:p=>(p.rol==="admin"||p.rol==="direccion")?"Bajá novedades a toda la empresa o a un área y seguí quién las leyó."
             :(p.rol==="lider"?"Novedades para tu equipo y las bajadas de Gerencia, con acuse de lectura.":"Las novedades y bajadas que te llegan de Gerencia y de tu líder."),
      roles:["comercial","lider","finanzas","inventario","cobranzas","maestro"], ready:true,
      path:()=>"comunicaciones/comunicaciones.html"},
    /* Manuales y Capacitación: biblioteca de guías e instructivos por área (inducción,
       procedimientos, etc.). El primer manual es el Guion Comercial. La ven líderes y
       gerencia; los comerciales llegan al Guion por un atajo dentro de su panel (están
       "encerrados" en su sesión). A medida que sumen manuales de Depósito/Calidad/etc.,
       se agregan en manuales/index.html y, si hace falta, se amplían los roles de acá. */
    {key:"manuales", dept:"manuales", cat:"Manuales y Capacitación", ico:"📚", titulo:"Manuales",
      desc:"Guías, instructivos e inducción del equipo, ordenados por área. Empezá por el Guion Comercial de ventas.",
      roles:["lider"], ready:true,
      path:()=>"manuales/index.html"},
    /* Una misma llave, cuatro pantallas según quién entra: gerencia ve el equipo
       entero (comerciales.html), el líder su panel (lider.html), el comercial su
       sesión de venta (panel.html) y ADMINISTRACIÓN entra a comerciales.html pero
       sólo por las comisiones —es quien las paga y las liquida—; adentro esa
       pantalla le esconde la gestión del equipo y le deja la meta y las tasas en
       solo lectura (quien paga no define cuánto se paga). */
    {key:"panel", dept:"comercial", cat:"Comercial", ico:"⚡",
      /* "Mi Panel" es del comercial. Dirección/Gerencia entra a CONDUCIR, no a mirarse a sí
         misma: desde la reestructuración del 28/9/2026 no tiene panel de ventas propio. */
      titulo:p=>(p.rol==="admin"||p.rol==="direccion")?"Panel comerciales":(p.rol==="finanzas"?"Cálculo de comisiones":(p.rol==="lider"?"Conducción comercial":"Mi Panel")),
      desc:p=>(p.rol==="admin"||p.rol==="direccion")?"El equipo: métricas resumidas de cada comercial + acceso a su panel individual y al panel del líder.":(p.rol==="finanzas"?"La comisión de cada comercial mes a mes: el detalle del cálculo para entregar junto con el pago, y el corte para liquidar el mes y dejarlo congelado.":(p.rol==="lider"?"Tu panel de líder: el equipo, cumplimiento y alertas.":"Tu sesión de venta: objetivos, comisión, salud y tu cartera a mano.")),
      roles:["comercial","lider","finanzas"], ready:true,
      path:p=>{ if(p.rol==="admin"||p.rol==="direccion"||p.rol==="finanzas") return "comercial/comerciales.html"; if(p.rol==="lider") return "comercial/lider.html"; return `comercial/panel.html${p&&p.comercial_ref?("?c="+encodeURIComponent(p.comercial_ref)):""}`; }},
    /* RENTABILIDAD COMERCIAL: cuánto deja la fuerza de ventas. Cruza el margen real de los
       pedidos (que vive en la cabecera de sale.order) con lo que cuesta cada comercial: comisión
       liquidada + sueldo + cargas + viáticos.
       OJO con los sueldos: Odoo NO los tiene. El módulo de personal está vacío (0 contratos,
       0 recibos) y en la contabilidad todo cae en "Sueldos Administrativos" — las cuentas
       "Sueldos Comercial" y "Cargas Sociales Comercial" tienen cero asientos en 2026. Por eso el
       básico de cada una se carga en el propio módulo (eyg.costos_comerciales), con FECHA DE
       VIGENCIA: un aumento no reescribe lo que costó un mes ya informado.
       Es de Dirección y Administración: tiene sueldos, no lo ve el equipo comercial. */
    {key:"rentabilidad", dept:"comercial", cat:"Comercial", ico:"📊", titulo:"Rentabilidad comercial",
      desc:"Qué deja la fuerza de ventas: el margen real de lo que vende cada comercial contra lo que cuesta — comisión, sueldo, cargas y viáticos. Mes a mes, día a día y por período.",
      roles:["direccion","admin","finanzas"], ready:true, path:()=>"comercial/rentabilidad.html"},
    /* "Cargar venta" (comercial/vender.html) NO va como módulo suelto del menú:
       se entra desde ADENTRO del panel del comercial (botón "Cargar una venta" en panel.html). */
    {key:"cotizador", dept:"comercial", cat:"Comercial", ico:"🧮", titulo:"Cotizador",
      desc:"Armar una cotización o pasar precios sueltos SIN elegir cliente. Todas las listas de precios a mano y un botón para copiarlo a WhatsApp. Si el cliente la acepta, se guarda como presupuesto y la venta sigue en Cargar venta.",
      roles:["comercial","lider","admin","direccion"], ready:true, path:()=>"comercial/cotizador.html"},
    /* "CRM · Clientes" (comercial/crm.html) se unificó en "Clientes (CRM)" — el módulo real
       es datos/contactos.html (abajo, en Comercial). Se sacó la tarjeta placeholder duplicada. */
    /* Precios y Rentabilidad: función de ADMINISTRACIÓN (define/analiza precios, escalas y
       costos). NO la ve el comercial: cuando carga una venta, Odoo ya calcula el precio. */
    {key:"precios",   dept:"precios", cat:"Precios y Rentabilidad", ico:"🏷️", titulo:"Costos y Rentabilidad", desc:"Costo, escalera de precios por cantidad y margen por tramo, con salud por color. Para definir y analizar los precios.", roles:["finanzas"], ready:true, path:()=>"comercial/precios.html"},
    /* Plan 100x100: 100 farmacias que compren como mínimo $1M en el mes, medido mes a
       mes. El umbral y la meta viven en el parámetro eyg.plan100, porque el millón de
       hoy no es el de mañana. Lo ven las comerciales (para saber cómo van) y la
       conducción (para ver el reparto y avisar quién tiene que acelerar). */
    {key:"plan100", dept:"comercial", cat:"Comercial", ico:"💯", titulo:"Plan 100×100",
      desc:"100 farmacias que compren como mínimo $1M por mes. Cómo viene el plan, qué farmacias llegan, cuáles están cerca y cómo está repartido entre las comerciales.",
      /* Sin "comercial" a propósito: el encierro del rol comercial (comercialLock)
         lo devuelve a su panel igual, y puedeVer ya no le mostraba la tarjeta. Si se
         le quiere dar a una comercial, se le concede desde "Usuarios y accesos"
         (modulos_extra), que el encierro sí respeta. */
      roles:["lider","direccion"], ready:true, path:()=>"comercial/plan100.html"},
    {key:"config-precios", dept:"precios", cat:"Precios y Rentabilidad", ico:"⚙️", titulo:"Motor de precios", desc:"Reglas del motor por categoría: recargo, cortes, descuentos, IVA al costo y piso de margen. Las ofertas se crean en Oportunidades y Ofertas.", roles:["finanzas"], ready:true, path:()=>"comercial/config-precios.html"},
    /* EN PRUEBAS: Facturación (el puesto de Vanesa). La cola de pedidos por facturar
       con las notas que le dejan las comerciales pegadas al pedido, y los botones de
       Confirmar / Facturar que escriben en Odoo. Oculto al equipo hasta probarlo con
       ella: para liberarlo, borrar la línea `pruebas` de acá y el {pruebas:…} del
       EYG.guard() de finanzas/facturacion.html. */
    {key:"facturacion", dept:"finanzas", grupo:"dia", cat:"El día a día", ico:"🧾", titulo:"Facturación", desc:"La cola de pedidos por facturar, con lo que te avisó cada comercial a la vista. Confirmá y facturá sin entrar a Odoo, y mirá cómo viene el día y el mes.", roles:["finanzas"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"finanzas/facturacion.html"},
    {key:"cobranzas", dept:"finanzas", grupo:"dia", cat:"El día a día", ico:"💳", titulo:"Cobranzas", desc:"Deuda por cliente con antigüedad (+30/+60/+90/+120) para reclamar y detectar incobrables.", roles:["finanzas","cobranzas"], ready:true, path:()=>"finanzas/cobranzas.html"},
    /* EN PRUEBAS: legajos de clientes (documentación de alta). Lo gestiona Administración
       (Vanesa/Bárbara). Oculto al equipo hasta liberarlo: se le da acceso puntual por persona
       (modulos_extra) desde "Usuarios y accesos", o se borra la línea `pruebas` de acá y el
       {pruebas:…} del EYG.guard() de finanzas/legajos.html para abrirlo a los roles. */
    {key:"legajos", dept:"finanzas", grupo:"cargar", cat:"Cargar y gestionar", ico:"📁", titulo:"Legajos de clientes", desc:"Documentación de alta de cada cliente: habilitación sanitaria y constancia de CUIT, con vencimientos y estado a simple vista. Los archivos quedan pegados al contacto.", roles:["finanzas","cobranzas","admin","direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"finanzas/legajos.html"},
    /* Altas de clientes: las solicitudes del formulario drogueriaeyg.odoo.com/alta.
       Ninguna se aprueba sola. Aprueban Germán y Bárbara (concesión por persona,
       modulos_extra) y los admin; quién puede aprobar lo decide la función portal-alta. */
    {key:"altas", dept:"finanzas", grupo:"cargar", cat:"Cargar y gestionar", ico:"🪪", titulo:"Altas de clientes", desc:"Clientes que pidieron acceso al portal desde el formulario /alta: la habilitación leída, el CUIT en ARCA y lo que hay en Odoo, para aprobar o rechazar. Nada se crea en Odoo hasta aprobar.", roles:["admin"], ready:true,
      path:()=>"finanzas/altas.html"},
    /* EN PRUEBAS: consulta crediticia por CUIT (Central de Deudores del BCRA, fuente pública/gratis).
       La página le pega directo al BCRA (no usa Supabase). Gateada al super-admin hasta revisarla.
       Para liberarla: borrar la línea `pruebas` de acá y el {pruebas:…} del EYG.guard() de finanzas/situacion-crediticia.html. */
    {key:"credito", dept:"finanzas", grupo:"cargar", cat:"Cargar y gestionar", ico:"🔎", titulo:"Situación crediticia", desc:"Consultá por CUIT la deuda en bancos, cheques rechazados y el historial de 2 años, directo del BCRA. Para decidir beneficios de pago sin pagar Veraz/Nosis.", roles:["finanzas","direccion","comercial","lider"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"finanzas/situacion-crediticia.html"},
    /* EN PRUEBAS: módulo de Egresos (espejo de Cobranzas). Oculto para todo el equipo
       hasta terminarlo — sólo la huella del dueño. Para liberarlo: borrar la línea
       `pruebas` de acá y el {pruebas:…} del EYG.guard() de finanzas/egresos.html. */
    /* EN PRUEBAS: el diagnóstico. Primero del grupo porque es la puerta de entrada:
       junta en una pantalla el resultado, el punto de equilibrio, qué se debe y qué
       está por entrar. SOLO LECTURA. */
    {key:"diagnostico", dept:"finanzas", grupo:"panorama", cat:"Cómo va la droguería", ico:"🩺", titulo:"Diagnóstico de la droguería", desc:"La foto completa en una pantalla: cuánto se vende y con qué margen, cuánto hay que vender para no perder plata, en qué se va, cuánto se debe y cuánta plata está por entrar.", roles:["finanzas","direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"finanzas/diagnostico.html"},
    {key:"egresos", dept:"finanzas", grupo:"panorama", cat:"Cómo va la droguería", ico:"💸", titulo:"Egresos", desc:"Todo lo que sale: compras de mercadería, gastos operativos, financieros, impuestos y pagos a proveedores. El panorama del egreso, por naturaleza y por proveedor.", roles:["finanzas","direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"finanzas/egresos.html"},
    /* EN PRUEBAS: herramienta para cargar préstamos bancarios (comprobantes OC-X) en Odoo.
       Gateada al super-admin hasta terminarla. */
    /* Préstamos tomados: el cuadro de cuotas de cada uno cruzado contra Odoo.
       El estado no se guarda: una cuota figura paga cuando hay un apunte al debe
       por su capital en la cuenta del préstamo. El cuadro vive en
       finanzas/prestamos.json (lo carga Claude cuando el banco manda el papel). */
    {key:"prestamos", dept:"finanzas", grupo:"dia", cat:"El día a día", ico:"📆", titulo:"Préstamos", desc:"El cuadro de cuotas de cada préstamo que debemos, cruzado con Odoo: cuáles están pagas, cuál vence ahora y cuáles venció el banco sin debitar. Con un botón que busca el débito en el extracto y asienta el pago solo.", roles:["finanzas","direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"finanzas/prestamos.html"},
    {key:"creditos-banc", dept:"finanzas", grupo:"cargar", cat:"Cargar y gestionar", ico:"🏦", titulo:"Cargar crédito bancario", desc:"Cargá los préstamos que pedís a los bancos: pegás el PDF del banco y el neto acreditado, y genera el comprobante OC-X en Odoo con capital, interés, sellados, IVA y todas las cuotas.", roles:["finanzas","direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"finanzas/creditos-bancarios.html"},
    /* EN PRUEBAS: Impuestos y planes de pago. SOLO LECTURA: no escribe nada en Odoo.
       Cruza el informe de la contadora (constantes del archivo, con su fecha a la vista)
       contra lo que está registrado en los libros, que lee de Odoo en vivo.
       Para liberarlo: borrar la línea `pruebas` de acá y el {pruebas:…} del requireAuth(). */
    {key:"impuestos", dept:"finanzas", grupo:"panorama", cat:"Cómo va la droguería", ico:"🧮", titulo:"Impuestos y planes de pago", desc:"La deuda con ARCA y la Municipalidad: los planes vigentes con sus cuotas, los próximos vencimientos, lo que no entra en ningún plan y los planes caducados. Al lado de cada cosa, si está registrada en los libros o no.", roles:["finanzas","direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"finanzas/impuestos.html"},
    /* EN PRUEBAS: Tesorería (el día a día de Federico). SOLO LECTURA: no escribe nada en Odoo.
       Para liberarlo: borrar la línea `pruebas` de acá y el {pruebas:…} del EYG.guard() de finanzas/tesoreria.html. */
    {key:"tesoreria", dept:"finanzas", grupo:"dia", cat:"El día a día", ico:"💰", titulo:"Tesorería", desc:"Dónde está la plata hoy: saldo de cada banco y caja, cheques de terceros en cartera con sus vencimientos, y qué falta cruzar con el resumen del banco.", roles:["finanzas","direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"finanzas/tesoreria.html"},
    /* EN PRUEBAS: Conciliación bancaria. ESCRIBE en Odoo (carga el extracto, imputa impuestos,
       crea los pagos de comisiones y concilia). Nunca pisa lo ya cargado: detecta duplicados por
       día contando repeticiones, porque hay movimientos legítimamente idénticos (seis comisiones
       de $600 el mismo día son seis e-cheq distintos, no un duplicado).
       Para liberarlo: borrar la línea `pruebas` de acá y el {pruebas:…} del EYG.guard() de finanzas/conciliacion.html. */
    {key:"conciliacion", dept:"finanzas", grupo:"dia", cat:"El día a día", ico:"🏦", titulo:"Conciliación bancaria", desc:"Subís el resumen del banco y se carga solo: valida que el saldo cierre, detecta lo que ya estaba, imputa impuestos, crea los pagos de comisiones y empareja los cobros con su cliente. Lo que queda en duda te lo muestra para que decidas.", roles:["finanzas","direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"finanzas/conciliacion.html"},
    /* EN PRUEBAS: emision de cheques propios para pagar a proveedores. Es el circuito
       INVERSO al de "Cargar cheques", que son los de terceros que entran, y por eso va
       en un modulo aparte: distinta cuenta, distinto diario y distinto sentido.
       Calcula la retencion de Ganancias por la RG 830 (enajenacion de bienes: 2% sobre
       el neto sin IVA con minimo no imponible de $224.000 que se computa una vez por
       mes) y valida la tanda antes de escribir: numero sin repetir contra Odoo y contra
       las otras filas, fecha de cobro razonable, y suma exacta.
       Para liberarlo: borrar la linea pruebas de aca y el {pruebas:...} del guard. */
    {key:"pagoscheque", dept:"finanzas", grupo:"cargar", cat:"Cargar y gestionar", ico:"💳", titulo:"Pagos con cheque", desc:"Elegís el proveedor, ves su deuda con lo vencido marcado, tildás qué comprobantes cancela el pago y calcula la retención de Ganancias sola. Cargás la tanda de cheques emitidos y los crea en Odoo, imputados a esas facturas.", roles:["finanzas","direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"finanzas/pagos-cheque.html"},
    /* EN PRUEBAS: carga de cheques de terceros (lo urgente de Federico). Crea el recibo RE-X
       en el diario "Cheques de terceros" igual que Odoo, y lo imputa a las facturas del cliente.
       Para liberarlo: borrar la línea `pruebas` de acá y el {pruebas:…} del EYG.guard() de finanzas/cheques.html. */
    {key:"cheques", dept:"finanzas", grupo:"cargar", cat:"Cargar y gestionar", ico:"🧾", titulo:"Cargar cheques", desc:"Cargá los cheques de terceros que trae un cliente, todos juntos, y se imputan solos a sus facturas pendientes. Guarda el CUIT del emisor y el banco, que hoy casi nunca quedan registrados.", roles:["finanzas","direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"finanzas/cheques.html"},
    {key:"stock",     dept:"compras", cat:"Compras", ico:"📦", titulo:"Stock, Compras y Reposición", desc:"Qué conviene comprar y cuándo, pedido por proveedor (borrador en Odoo), productos ganadores, sobrestock y vencimientos. Con tarjeta de salud del abastecimiento.", roles:["finanzas","inventario"], ready:true, path:()=>"inventario/stock.html"},
    /* Vademécum: consulta de medicamentos. La monografía se guarda POR DROGA y
       cada ficha de producto la hereda; las presentaciones autorizadas salen del
       Vademécum Nacional (ANMAT). SOLO LECTURA sobre Odoo: busca en la copia
       `catalogo` y muestra el stock del momento. No escribe nada en Odoo.
       ABIERTO AL EQUIPO desde el 2/9/2026, con el barrido del Vademécum Nacional
       todavía en curso: el módulo muestra arriba qué porcentaje va cargado, así
       que un "no se encontró" no se lee como "no existe". */
    {key:"vademecum", dept:"deposito", cat:"Depósito", ico:"💊", titulo:"Vademécum",
      desc:"Qué es cada medicamento, para qué sirve, cómo se administra y en qué presentaciones está autorizado — con la fuente y la fecha de cada dato. Y cuáles de esas presentaciones tenemos.",
      roles:["inventario","maestro","comercial","lider","finanzas"], ready:true,
      path:()=>"inventario/vademecum.html"},
    /* Ficha de producto e Ingreso de mercadería son DOS PANTALLAS DE LO MISMO:
       comparten assets/producto.js (buscador + ficha completa). Al escanear en
       el ingreso un código que no existe, se abre la ficha ahí mismo. */
    {key:"producto", dept:"deposito", cat:"Depósito", ico:"🔎", titulo:"Ficha de producto",
      desc:"Buscá cualquier producto por nombre, código o código de barras y vas a ver TODO lo que se sabe de él, editable en el momento — con su foto. Si no existe, se crea; y si está en el registro oficial del Ministerio, viene casi entero cargado.",
      roles:["inventario","maestro","finanzas"], ready:true, path:()=>"inventario/producto.html"},
    {key:"ingreso", dept:"deposito", cat:"Depósito", ico:"📥", titulo:"Ingreso de mercadería",
      desc:"Recibí lo que llega: escaneás la caja, cargás lote y vencimiento, y confirmás. Los códigos de barras que falten se van cargando en el momento, sobre la marcha.",
      roles:["inventario","maestro"], ready:true, path:()=>"inventario/ingreso.html"},
    /* INGRESO SIN ORDEN DE COMPRA (29/12/2026): paso a paso para Martina; proveedor y pago los completa administración.
       El servidor controla lo mismo (ml-vendra, acciones compra_*). */
    {key:"ingreso-nuevo", dept:"deposito", cat:"Depósito", ico:"📥", titulo:"Nuevo ingreso", desc:"Mercadería que llega sin orden de compra: producto, costo, lotes y vencimientos, y cuánto queda en EyG y cuánto va a Vit. El stock se acomoda solo, también en Mercado Libre.", roles:["maestro","finanzas"], ready:true, path:()=>"inventario/ingreso-nuevo.html"},
    {key:"nombres",   dept:"deposito", cat:"Depósito", ico:"🏷️", titulo:"Maestro de productos", desc:"Ordená el dato maestro de cada producto: nombre, unidades, embalaje y subcategoría. Detecta errores y completa lo que falta, con un clic.", roles:["inventario","maestro"], ready:true, path:()=>"inventario/nombres.html"},
    /* DESPACHOS ML (15/12/2026): la pantalla del depósito para las ventas de Mercado Libre: qué juntar, armar e
       imprimir (etiquetas de ML), con la cuenta regresiva al cierre del punto de entrega. Sin plata. */
    {key:"ml-despacho", dept:"deposito", cat:"Depósito", ico:"📦", titulo:"Despachos Mercado Libre", desc:"Las ventas de Mercado Libre del día: qué juntar, qué armar y hasta qué hora hay para llevarlo al punto de entrega. Imprimí las etiquetas desde acá.", roles:["inventario","maestro"], ready:true, path:()=>"inventario/ml-despacho.html"},
    {key:"deposito-control", dept:"deposito", cat:"Depósito", ico:"🩺", titulo:"Control de Depósito", desc:"Saneá el depósito: contá y ajustá el stock físico, corregí la valuación torcida, completá costos faltantes y limpiá archivados y basura. Deja el inventario fiel a la realidad.", roles:["inventario","maestro"], ready:true, path:()=>"inventario/control.html"},
    {key:"oportunidades", dept:"compras", cat:"Compras", ico:"💡", titulo:"Oportunidades y Ofertas", desc:"Cuando un costo baja, el sistema detecta una oportunidad de oferta. Confirmala (precio, stock, vigencia) o armá combos, y van a la tarjeta de los comerciales.", roles:["inventario"], ready:true, path:()=>"inventario/oportunidades.html"},
    {key:"pendientes", dept:"compras", cat:"Compras", ico:"📋", titulo:"Pendientes de reposición", desc:"Lo que los clientes pidieron y no había stock: qué reponer y para quién. Los comerciales cargan el faltante al vender; dirección y compras lo gestionan hasta reponerlo.", roles:["direccion","finanzas","inventario","comercial","lider","admin","maestro"], ready:true, path:()=>"inventario/pendientes.html"},
    /* EN PRUEBAS: ficha de laboratorio/proveedor para captación. Métricas de cómo
       compramos y vendemos sus productos (facturación 12m, alcance en farmacias/
       instituciones, evolución y top), lista para mostrarle a un proveedor que nos
       visita (botón Imprimir/PDF). Oculta hasta liberarla: borrar la línea `pruebas`
       de acá y el {pruebas:…} del EYG.guard() de direccion/metricas-lab.html. */
    {key:"metricas-lab", dept:"compras", cat:"Compras", ico:"🤝", titulo:"Laboratorios y proveedores",
      desc:"La ficha de cada laboratorio o proveedor: cuánto vendemos de sus productos, a cuántas farmacias e instituciones llega, cómo viene mes a mes y su top de productos. Pensada para mostrársela a quien nos visita.",
      roles:["direccion","inventario"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"direccion/metricas-lab.html"},
    /* EN PRUEBAS: CRM de contactos (existentes + por conquistar). Oculto para todo
       el equipo hasta terminarlo — sólo super-admins (Diego/German). Para liberarlo:
       borrar la línea `pruebas` de acá y el {pruebas:…} del EYG.guard() de datos/contactos.html. */
    /* EN PRUEBAS: sólo super-admins (Diego/German). Desde acá German/Diego envían prospectos
       del padrón a la carpeta de potenciales de cada comercial. */
    /* Revisión de duplicados: la pantalla para sentarse con las comerciales y
       resolver caso por caso si dos fichas son el mismo cliente. Lo que se marca
       queda en el parámetro eyg.contactos.revision_dup y NO toca las fichas: se
       aplica después, en una pasada controlada. */
    {key:"revision-dup", dept:"comercial", cat:"Comercial", ico:"🔀", titulo:"Revisión de duplicados",
      desc:"Las fichas que parecen estar cargadas dos veces, para resolverlas con cada comercial: si son el mismo cliente o no. Se guarda solo y se puede cortar y seguir.",
      roles:["lider","direccion"], ready:true, path:()=>"datos/revision-duplicados.html"},
    {key:"contactos", dept:"comercial", cat:"Comercial", ico:"👥", titulo:"Contactos", desc:"La base única de contactos de EyG: la ficha completa de cada cliente (con sus direcciones de entrega y todos sus teléfonos), el control de duplicados y los Potenciales del padrón oficial, con mapa para armar recorridos.", roles:["comercial","lider","admin","direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"datos/contactos.html"},
    /* EN PRUEBAS: oculto para todo el equipo hasta terminarlo. `pruebas` son
       huellas (SHA-256) de email — así no publicamos direcciones en el repo.
       Para liberarlo a todos: borrar la línea `pruebas` de acá y el {pruebas:…}
       del EYG.guard() de direccion/tablero.html. */
    {key:"tablero", dept:"direccion", cat:"Dirección", ico:"🗺️", titulo:"Tablero en vivo", desc:"Mapa con nuestras farmacias e instituciones, clientes activos y nuevos en tiempo real, cobertura por zona y cuánto mercado falta conquistar. Pensado para pantalla grande.", roles:["comercial","finanzas","inventario"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"direccion/tablero.html"},
    /* Métricas: réplica del tablero de Métricas del Core de Rosaint con los datos de
       la droguería (ventas, compras, margen, pedidos, canales, rubros y mapa por
       departamento de Santa Fe). Reemplaza al placeholder "Radiografía". Sólo
       admin/dirección: muestra toda la plata de la empresa. */
    /* PLAN RUEDA (17/11/2026): el seguimiento de la estrategia que arrancó el 16/11 — que el stock
       gire y vuelva como plata de contado (Superofertas de contado + freno de compras + stock hacia
       la meta de fondo). Día a día contra los N días anteriores, márgenes con y sin comisión, cobro,
       clientes y proyección. El cálculo vive en assets/rueda.js (sólo lee Odoo). Muestra plata y
       márgenes: sólo Dirección. */
    {key:"rueda", dept:"direccion", cat:"Dirección", ico:"🔄", titulo:"Plan Rueda", desc:"Cómo rinde la estrategia de stock que gira y plata de contado: superofertas día a día, márgenes exactos con y sin comisión, cobro, clientes, compras y stock, comparado con lo que venía pasando.", roles:["direccion"], ready:true, path:()=>"direccion/rueda.html"},
    {key:"metricas",dept:"direccion", cat:"Dirección", ico:"📊", titulo:"Métricas", desc:"Ventas, compras y margen de toda la droguería desde marzo 2025, con pedidos sin facturar, canales, rubros, productos, comerciales y el mapa de ventas por departamento de Santa Fe. Cada número se comprueba al centavo.", roles:["direccion"], ready:true, path:()=>"direccion/metricas.html"},
    /* EN PRUEBAS: el mapa vivo del sistema (registro maestro / ley). Sólo super-admins
       hasta liberarlo: borrar la línea `pruebas` de acá y el {pruebas:…} del
       EYG.guard() de direccion/mapa.html. */
    {key:"mapa", dept:"direccion", cat:"Dirección", ico:"🧠", titulo:"Mapa del sistema", desc:"El sistema entero en 3D: Odoo en el núcleo, los módulos del Core alrededor, Supabase, GitHub y la web, con cada conexión y cada fórmula nuestra. Es ley: todo cambio se registra acá.", roles:["direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"direccion/mapa.html"},
    /* EN PRUEBAS: el Asistente EyG (superagente, Fase 1). Chat con IA conectado a
       Odoo (solo lectura), al buscador del catálogo y a la web. Los precios y el
       stock salen SIEMPRE de Odoo. Cerebro: edge function eyg-agente (Supabase).
       Para liberarlo: borrar la línea `pruebas` de acá y el {pruebas:…} del
       EYG.guard() de direccion/agente.html, y ampliar roles si hace falta. */
    {key:"agente", dept:"direccion", cat:"Dirección", ico:"✨", titulo:"Asistente EyG", desc:"El experto interno en un HUD en vivo: preguntale por ventas, precios, stock, clientes o deuda y consulta Odoo al instante, mostrando el conocimiento que va adquiriendo. La web solo para lo externo, citando fuente.", roles:["direccion"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"direccion/agente.html"},
    {key:"usuarios",  dept:"admin", cat:"Sistema", ico:"👤", titulo:"Usuarios y accesos", desc:"Altas de personal, roles y permisos por persona (qué módulos ve cada uno). Restablecé contraseñas por mail.", roles:["admin"], ready:true, path:()=>"admin/usuarios.html"},
    /* EN PRUEBAS: Estado del sistema (la "status page" de EyG). La revisión la
       hace sola la function `status-check` en Supabase cada 5 min; esta página
       solo LEE lo ya calculado (por eso no le pesa a nadie). Para liberarlo:
       borrar la línea `pruebas` de acá y el {pruebas:…} del EYG.guard() de
       direccion/status.html. */
    {key:"status", dept:"admin", cat:"Sistema", ico:"🩺", titulo:"Estado del sistema", desc:"Cómo viene cada pieza en vivo: el dominio, Odoo, la base, los motores de precios, WhatsApp y el buscador. Con la historia de los últimos 90 días y aviso por WhatsApp cuando algo se cae.", roles:["direccion","admin"], ready:true,
      pruebas:["a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122"],
      path:()=>"direccion/status.html"},
  ];
  /* Acepta el perfil entero (o sólo el rol, por compatibilidad).
     `pruebas` = lista de huellas de email: mientras esté puesta, el módulo NO
     aparece para nadie más, ni siquiera para admin/dirección. */
  /* Super-admin(s): huella(email) del administrador principal (Diego Velázquez).
     SIEMPRE acceso total, incluso a módulos EN PRUEBAS. Así cualquier módulo nuevo
     que se deje con `pruebas` se le muestra automáticamente, sin sumarlo a cada lista. */
  const SUPER = [
    "a3dfd1b309dd41ad2c8ae3562a8e00c09ae03f8dd8194b75eea5a3db5c003122", // Diego Velázquez (d.velazquez@)
    "53ab45c75c97fc80109dddf425c8343ca47287b95bcad8ee868cad8fd3d171bd", // German Banquero (g.banquero@)
  ];
  const esSuper = h => !!h && SUPER.includes(h);

  function puedeVer(m, perfilORol){
    const p = (typeof perfilORol === "string") ? {rol:perfilORol} : (perfilORol||{});
    if(esSuper(p._h)) return true;   // super-admins (German y Diego) ven todo
    /* Permisos POR PERSONA (los asigna el módulo "Usuarios y accesos"). Se
       resuelven ANTES que el candado "en pruebas": una concesión explícita
       (modulos_extra) habilita el módulo aunque esté en pruebas o no sea de su
       rol; una quita (modulos_quita) lo saca aunque el rol lo traiga. */
    if((p.modulos_quita||[]).includes(m.key)) return false;
    if((p.modulos_extra||[]).includes(m.key)) return true;
    /* WhatsApp para comerciales y líderes: lo gobierna el interruptor
       core_config.wsp_comerciales, y adentro es de solo lectura y recortado a
       sus clientes por el servidor. Pasa por encima del candado "en pruebas"
       a propósito: el interruptor es el que manda. */
    const wspOk = m.key==="whatsapp" && p._cfg && p._cfg.wsp_comerciales===true
                  && (p.rol==="comercial" || p.rol==="lider" || p.rol==="cobranzas");
    if(wspOk) return true;
    if(p.rol==="comercial") return m.key==="panel";   // comercial: sólo su panel (salvo concesión explícita, ya resuelta arriba)
    if(m.pruebas && m.pruebas.length && !m.pruebas.includes(p._h)) return false;
    if(p.rol==="admin"||p.rol==="direccion") return true;
    return m.roles.includes(p.rol);
  }
  /* Módulos que dirección no necesita en el menú (ocultarJefes): siguen abriendo por link. */
  function ocultoJefe(m, p){ p=p||{}; return !!m.ocultarJefes && (esSuper(p._h) || p.rol==="admin" || p.rol==="direccion"); }
  function enMenu(m, p){ return puedeVer(m,p) && !ocultoJefe(m,p); }
  function T(v,p){ return typeof v==="function" ? v(p) : v; }  // título/desc pueden depender del rol

  function sidebar(perfil, activeKey){
    const vis = MODULOS.filter(m=>enMenu(m,perfil));
    const grupos = DEPTS.map(d=>({d, mods:vis.filter(m=>m.dept===d.key)})).filter(x=>x.mods.length);
    return `<aside class="side" id="eygSide">
      <div class="sbrand"><a href="${BASE}"><span class="mono">E<span class="y">y</span>G</span><span class="ctag">Core</span></a></div>
      <nav class="snav">
        <a class="item ${activeKey==="home"?"active":""}" href="${BASE}"><span class="ic">🏠</span>Inicio</a>
        ${grupos.map(({d,mods})=>{
          const item = m => {
            const dis=!m.ready; const href=dis?"#":abs(m.path(perfil));
            return `<a class="item ${activeKey===m.key?"active":""} ${dis?"dis":""}" href="${href}" ${dis?'onclick="return false"':""}><span class="ic">${m.ico}</span><span class="tx">${esc(T(m.titulo,perfil))}</span>${dis?'<span class="soon">pronto</span>':""}</a>`;
          };
          let html = `<div class="grp">${d.nom}</div>` + mods.filter(m=>!m.grupo).map(item).join("");
          const vistos = Object.keys(GRUPOS).filter(g=>mods.some(m=>m.grupo===g));
          vistos.forEach(g=>{
            html += `<div class="sgrp">${esc(GRUPOS[g].nom)}</div>`
                  + `<div class="sgrpbox">${mods.filter(m=>m.grupo===g).map(item).join("")}</div>`;
          });
          return html;
        }).join("")}
      </nav>
      <div class="sfoot"><div class="u"><b>${esc(perfil.nombre||perfil.email)}</b><span>${esc(perfil.rol)}</span></div><a href="#" onclick="EYG.showChangePwd();return false" style="display:block;font-size:12px;color:var(--gris);text-decoration:none;margin:2px 0 8px">🔑 Cambiar contraseña</a><button class="out" onclick="EYG.logout()">Salir ↪</button></div>
    </aside>`;
  }
  function layout(perfil, activeKey, main, pageTitle){
    const mod = MODULOS.find(m=>m.key===activeKey);
    const title = pageTitle || (mod?mod.titulo:"Inicio");
    return `<div class="app">${sidebar(perfil,activeKey)}<main class="main"><div class="mbar"><button class="ham" onclick="document.getElementById('eygSide').classList.toggle('open')">☰</button><h1>${esc(title)}</h1></div><div class="mbody">${main}</div></main><div class="side-scrim" onclick="document.getElementById('eygSide').classList.remove('open')"></div></div>`;
  }
  function homeMain(perfil){
    const vis = MODULOS.filter(m=>enMenu(m,perfil));
    const grupos = DEPTS.map(d=>({d, mods:vis.filter(m=>m.dept===d.key)})).filter(x=>x.mods.length);
    const nombre = (perfil.nombre||perfil.email||"").split(" ")[0];
    return `<div class="hero"><h1>Hola, ${esc(nombre)} 👋</h1><p>Tus herramientas de Droguería EyG, conectadas en vivo a Odoo. Elegí un módulo del menú o de las tarjetas.</p></div>
      ${grupos.map(({d,mods})=>{
        const card = m => {
          const dis=!m.ready; const href=dis?"#":abs(m.path(perfil));
          const badge=dis?'<span class="badge soon">Próximamente</span>':'<span class="badge ready">Abrir</span>';
          const inner=`${badge}<div class="ico">${m.ico}</div><div class="cat">${esc(T(m.cat,perfil))}</div><h3>${esc(T(m.titulo,perfil))}</h3><p>${esc(T(m.desc,perfil))}</p>`;
          return dis?`<div class="card soon">${inner}</div>`:`<a class="card" href="${href}">${inner}</a>`;
        };
        const sueltos = mods.filter(m=>!m.grupo);
        const vistos = Object.keys(GRUPOS).filter(g=>mods.some(m=>m.grupo===g));
        let cuerpo = sueltos.length ? `<div class="grid">${sueltos.map(card).join("")}</div>` : "";
        vistos.forEach(g=>{
          cuerpo += `<div class="sgrp2">${esc(GRUPOS[g].nom)}</div>`
                  + `<div class="grid">${mods.filter(m=>m.grupo===g).map(card).join("")}</div>`;
        });
        return `<div class="dept"><h2>${d.nom}</h2>${cuerpo}</div>`;
      }).join("")}`;
  }

  /* ---- Rail lateral para ADMIN en módulos de chrome propio (panel/cobranzas/precios/…) ----
     Preferencia del usuario (2026-08-09): un administrador debe ver SIEMPRE el menú lateral
     para saltar de un módulo a otro sin tener que volver al inicio. Los roles de acceso
     especial (comercial, cobranzas, finanzas, inventario, maestro) conservan la vista simple
     del módulo. Los módulos que ya dibujan su propio sidebar (EYG.layout → #eygSide) se saltean.
     No reconstruye la maqueta del módulo: mueve su contenido a una columna que flexea a la
     derecha del sidebar (se preservan nodos y listeners; getElementById sigue resolviendo). */
  function railActiveKey(){
    const path = (typeof location!=="undefined" ? location.pathname : "");
    const file = (path.split("/").pop()||"").toLowerCase();
    let key = "";
    /* Un mismo módulo puede llevar a VARIAS pantallas según el rol: "panel" abre
       comerciales.html a gerencia y administración, lider.html al líder y
       panel.html al comercial. Probando sólo con perfil vacío se reconocía una
       sola, y en las otras la clave salía vacía —lo que dejaba sin efecto los
       permisos por persona (modulos_extra/quita) de esas páginas. */
    const perfiles = [{},{rol:"admin"},{rol:"direccion"},{rol:"finanzas"},{rol:"lider"},
                      {rol:"comercial"},{rol:"inventario"},{rol:"maestro"},{rol:"cobranzas"}];
    MODULOS.forEach(m=>{
      for(const p0 of perfiles){
        try{ const pp=String(m.path(p0)).split("?")[0].split("/").pop().toLowerCase(); if(pp && file===pp){ key=m.key; break; } }catch(e){}
      }
    });
    return key;
  }
  function rail(perfil){
    if(typeof document==="undefined" || !perfil) return;
    const admin = esSuper(perfil._h) || perfil.rol==="admin" || perfil.rol==="direccion";
    /* Concesiones por persona: a quien tiene un módulo suelto (modulos_extra) hay
       que DARLE CÓMO LLEGAR. Sin esto el permiso existía pero no había ningún
       enlace: el comercial entra directo a su panel (index.html lo redirige) y el
       menú sólo se dibujaba para admin/dirección, así que el módulo concedido era
       invisible en la práctica. Pasó al habilitarle Cobranzas a una comercial que
       cubre a Cobranzas por unos días. El menú muestra sólo lo que puedeVer()
       aprueba, así que sigue sin poder ver nada que no se le haya concedido. */
    const concedidos = (perfil.modulos_extra||[]).length > 0;
    if(!admin && !concedidos) return;                  // accesos especiales: sin cambios
    /* Módulos "kiosco" (pantalla completa, chrome propio) se bajan del riel con
       <body data-eyg-rail="no">. Sin esto, el rail se lleva el body ANTES de que
       el módulo arme su pantalla, y ésta queda fuera de la vista: el admin ve
       negro. Le pasó al Tablero en vivo. */
    if(document.body.getAttribute("data-eyg-rail")==="no") return;
    if(document.getElementById("eygSide")) return;     // el módulo ya tiene menú lateral
    if(document.getElementById("eygRailApp")) return;  // idempotente
    const content = document.createElement("div");
    content.className = "eyg-railmain";
    while(document.body.firstChild){ content.appendChild(document.body.firstChild); }
    const app = document.createElement("div");
    app.className = "app"; app.id = "eygRailApp";
    app.innerHTML = sidebar(perfil, railActiveKey());
    app.appendChild(content);
    const scrim = document.createElement("div");
    scrim.className = "side-scrim";
    scrim.onclick = ()=>{ const s=document.getElementById("eygSide"); if(s) s.classList.remove("open"); };
    app.appendChild(scrim);
    document.body.appendChild(app);
    const ham = document.createElement("button");
    ham.className = "eyg-railham"; ham.type = "button"; ham.setAttribute("aria-label","Menú"); ham.textContent = "☰";
    ham.onclick = ()=>{ const s=document.getElementById("eygSide"); if(s) s.classList.toggle("open"); };
    document.body.appendChild(ham);
  }

  /* ---- Stock real de las ofertas ----
     Una oferta cuyo producto se quedo sin stock se APAGA SOLA: desaparece del panel de los
     comerciales (y del inicio y la tarjeta del lider) y queda en gris "Agotada" en el modulo
     Oportunidades y Ofertas, para reponer stock o eliminarla. Al reponer, revive sola.
     Devuelve {idVariante: qty_available}, o null si Odoo no respondio — en ese caso NO se
     filtra nada (mejor mostrar una oferta agotada que esconder todas por un error de red). */
  async function ofStockMap(pids){
    const ids=[...new Set((pids||[]).filter(Boolean))];
    if(!ids.length) return {};
    try{
      const rows=await rpc("product.product","read",[ids,["qty_available"]]);
      const m={}; (rows||[]).forEach(r=>{ m[r.id]=r.qty_available||0; });
      return m;
    }catch(e){ return null; }
  }
  /* Agotada = algun producto de la oferta sin stock (un combo no se entrega si le falta una parte).
     COMBOS-RECETA (24/10/2026): sus productos van en "lineas" (items vacío a propósito), y antes
     nunca daban agotados. Ahora: agotado si a algún renglón no le alcanza el stock para UN combo
     (stock < cantidad del renglón). Para eso el mapa de stock tiene que traer esas variantes:
     armarlo con ofPids(lista). */
  function ofAgotada(o,map){
    if(!map) return false;
    const its=((o&&o.items)||[]).filter(i=>i&&i.id);
    const lin=((o&&o.lineas)||[]).filter(l=>l&&l.id);
    if(!its.length && !lin.length) return false;
    if(its.some(i=>(map[i.id]||0)<=0)) return true;
    return lin.some(l=>(map[l.id]||0) < (+l.qty||1));
  }
  // todas las variantes de una lista de ofertas: productos sueltos y renglones de los combos
  function ofPids(lista){ return (lista||[]).flatMap(o=>[].concat(((o&&o.items)||[]).map(i=>i&&i.id), ((o&&o.lineas)||[]).map(l=>l&&l.id))).filter(Boolean); }

  /* ---- Tarjeta "Combos y ofertas de la semana" (compartida: panel comercial + lider) ----
     Lee las ofertas activas del parametro eyg.ofertas (las carga el modulo Oportunidades). */
  // CSS de las tarjetas de oferta del líder (incluye el 🔥 latiendo). Se inyecta 1 vez.
  function ofStyles(){
    if(typeof document==="undefined"||document.getElementById("eyg-lof-css")) return;
    const s=document.createElement("style"); s.id="eyg-lof-css"; s.textContent=
    ".lofbox{background:linear-gradient(135deg,#04635F,#048782);border-radius:16px;padding:15px 16px;margin:14px 0}"+
    ".lof-head{color:#fff;font-weight:800;font-size:16px;margin-bottom:11px}.lof-head span{opacity:.8;font-weight:600;font-size:12px}"+
    ".lof-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:11px;align-items:stretch}"+
    ".lof-card{background:#fff;border-radius:12px;padding:12px 13px;box-shadow:0 2px 10px rgba(0,0,0,.08);display:flex;flex-direction:column;border:1px solid transparent}"+
    ".lof-card.hot{border-color:#F0B15A;box-shadow:0 0 0 1px #F0B15A,0 6px 18px rgba(255,140,60,.18)}"+
    ".lof-tag{font-size:10px;font-weight:800;text-transform:uppercase;letter-spacing:.5px;color:#048782}"+
    ".lof-name{font-weight:800;font-size:14px;color:#0E1F1D;margin:3px 0;line-height:1.25;min-height:34px;display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}"+
    ".lof-prod{font-size:11px;color:#8A9A97;min-height:15px;line-height:1.3;display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden}"+
    ".lof-price{display:flex;align-items:baseline;gap:7px;margin:6px 0 4px;min-height:24px}.lof-old{color:#8A9A97;text-decoration:line-through;font-size:12px}.lof-new{color:#1E7D46;font-weight:900;font-size:18px}.lof-off{background:#e7f6ec;color:#1E7D46;font-weight:800;font-size:11px;border-radius:20px;padding:1px 7px}"+
    ".lof-perf{display:flex;gap:5px;flex-wrap:wrap;margin:2px 0}.lof-perf span{background:#F1F5F4;border-radius:20px;padding:2px 8px;font-size:10.5px;font-weight:700;color:#5F716E;white-space:nowrap}.lof-perf b{color:#0E1F1D}"+
    ".lof-rend.alta{background:#E4F5E9;color:#1E7D46}.lof-rend.media{background:#FBF0DA;color:#9A6B12}.lof-rend.baja{background:#F1F5F4;color:#8A9A97}"+
    ".lof-extra{font-size:10.5px;color:#8A9A97;margin-top:4px;min-height:14px}"+
    ".lof-hot{margin-top:auto;padding-top:8px;font-size:11px;font-weight:800;color:#B45816}"+
    ".of-fire{display:inline-block;animation:ofFire 1.15s ease-in-out infinite;transform-origin:center}"+
    "@keyframes ofFire{0%,100%{transform:scale(1);filter:drop-shadow(0 0 0 rgba(255,140,60,0))}50%{transform:scale(1.25);filter:drop-shadow(0 0 7px rgba(255,140,60,.8))}}"+
    "@media(prefers-reduced-motion:reduce){.of-fire{animation:none}}";
    document.head.appendChild(s);
  }
  async function cardOfertasSemana(elId){
    const el = document.getElementById(elId); if(!el) return;
    ofStyles();
    let ofertas=[];
    try{ const raw = await rpc("ir.config_parameter","get_param",["eyg.ofertas"]); ofertas = JSON.parse(raw||"[]"); }catch(e){ return; }
    const hoy = new Date().toISOString().slice(0,10);
    let act = ofertas.filter(o=>o && o.id && !o.pausada && (!o.hasta || o.hasta>=hoy));
    // sin stock = no se ofrece: la oferta se apaga sola (queda gris en Oportunidades y Ofertas)
    const sm = await ofStockMap(ofPids(act));
    if(sm) act = act.filter(o=>!ofAgotada(o,sm));
    if(!act.length){ el.innerHTML=""; return; }
    // Rendimiento GLOBAL por oferta (todos los comerciales), igual criterio que el panel del comercial.
    const d120 = new Date(Date.now()-120*864e5).toISOString().slice(0,10);
    const stat={};
    try{
      // Mismo LIKE caro, y el panel del comercial hacia EXACTAMENTE esta misma
      // consulta por su cuenta. Ahora la comparten por la misma clave: la
      // calcula el primero que entra y el resto la lee.
      const allEnv = await cacheOdoo("ofertas-enviadas-120d", 600, ()=>rpc("mail.message","search_read",[[["model","=","res.partner"],["body","like","EyGOFENV"],["date",">=",d120+" 00:00:00"]]],{fields:["body"],limit:0}));
      const envTexts = allEnv.map(m=>(m.body||"").replace(/<[^>]+>/g,""));
      await Promise.all(act.map(async o=>{
        const pids=(o.items||[]).map(i=>i.id).filter(Boolean);
        const tit=o.titulo || (o.items||[]).map(i=>i.nombre).join(" + ");
        const env = tit ? envTexts.filter(b=>b.includes(tit)).length : 0;
        let ven=0;
        if(pids.length){ const desde=(o.creada||(d120+" 00:00:00")), hasta=(o.hasta||hoy);
          // Una consulta POR OFERTA, y el panel del comercial hace la misma.
          // Es un read_group sobre sale.order.line, de las caras. El resultado
          // es GLOBAL (no depende de quién mire), así que se comparte: la
          // calcula el primero que entra y el resto la lee.
          try{ const g=await cacheOdoo("oferta-ventas-"+o.id, 600, ()=>rpc("sale.order.line","read_group",[[["product_id","in",pids],["state","in",["sale","done"]],["order_id.date_order",">=",desde],["order_id.date_order","<=",hasta+" 23:59:59"]],["price_subtotal:sum"],["order_partner_id"]],{lazy:false})); ven=g.length; }catch(e){} }
        stat[o.id]={env,ven,conv:env>0?ven/env:0, score:(env>0?ven/env:0)*100+ven};
      }));
    }catch(e){}
    // Las mejores: hasta 4 con ventas reales, ordenadas por rendimiento. Llevan la llamita.
    const hotIds=new Set(act.map(o=>({id:o.id,s:stat[o.id]||{}})).filter(x=>(x.s.ven||0)>=1)
      .sort((a,b)=>(b.s.score||0)-(a.s.score||0)).slice(0,4).map(x=>x.id));
    const esHot=o=>hotIds.has(o.id);
    // Orden: primero las mejores (por rendimiento), después las nuevas/resto (orden original).
    act.sort((a,b)=>{ const ha=hotIds.has(a.id), hb=hotIds.has(b.id);
      if(ha!==hb) return ha?-1:1;
      if(ha&&hb) return ((stat[b.id]||{}).score||0)-((stat[a.id]||{}).score||0);
      return 0; });
    const fD=s=>s?(s.slice(8,10)+"/"+s.slice(5,7)):"";
    const card=o=>{
      const items=(o.items||[]).map(i=>i.nombre).join(" + ");
      const ah=(o.precioAntes>o.precio)?pctDe(o.precio,o.precioAntes):0;   // el % como Odoo, no entero
      const s=stat[o.id]||{env:0,ven:0}; const hot=esHot(o); const rendPct=s.env>0?Math.round(s.conv*100):null;
      const rc=rendPct==null?'':(rendPct>=40?'alta':rendPct>=15?'media':'baja');
      return `<div class="lof-card${hot?' hot':''}">
        <div class="lof-tag">${o.tipo==='combo'?'🎁 Combo':'🏷️ Oferta'}${o.hasta?' · hasta '+fD(o.hasta):''}</div>
        <div class="lof-name">${esc(o.titulo||items)}</div>
        <div class="lof-prod">${(o.titulo&&items&&items!==o.titulo)?esc(items):'&nbsp;'}</div>
        <div class="lof-price">${o.precioAntes>o.precio?`<span class="lof-old">${money(o.precioAntes)}</span>`:""}<span class="lof-new">${money(o.precio)}</span>${ah?`<span class="lof-off">−${pct(ah)}</span>`:""}</div>
        <div class="lof-perf" title="Rendimiento en toda la droguería (120 días)"><span>📤 <b>${s.env}</b></span><span>🛒 <b>${s.ven}</b></span>${rendPct!=null?`<span class="lof-rend ${rc}">${rendPct}%</span>`:''}</div>
        <div class="lof-extra">${o.stock?('📦 '+o.stock+' disp.'+(o.nota?' · 📝 '+esc(o.nota):'')):(o.nota?('📝 '+esc(o.nota)):'&nbsp;')}</div>
        ${hot?'<div class="lof-hot"><span class="of-fire">🔥</span> Mejor rendimiento — ofrecela</div>':''}
      </div>`;
    };
    el.innerHTML = `<div class="lofbox"><div class="lof-head">🏷️ Combos y ofertas de la semana <span>· ${act.length}</span></div>
      <div class="lof-grid">${act.map(card).join("")}</div></div>`;
  }

  /* ===== Comunicaciones · novedades internas (parámetro eyg.comunicaciones) =====
     Molde igual al de las ofertas: un array JSON en ir.config_parameter que escribe
     el módulo "Comunicaciones" y leen las tarjetas de los paneles. Cada novedad se
     dirige por `alcance`: 'todos' (empresa), 'departamento' (áreas elegidas) o
     'equipo' (los comerciales de un líder, guardados como `destinatarios`). El acuse
     de lectura vive en `leidoPor` (para el reporte al emisor). */
  const COM_KEY = "eyg.comunicaciones";
  const COM_DEPTS = [
    {key:"comercial", nom:"Comercial"},
    {key:"finanzas",  nom:"Finanzas"},
    {key:"inventario",nom:"Inventario"},
    {key:"direccion", nom:"Dirección"},
  ];
  /* Departamento al que pertenece cada rol (para saber qué bajadas le tocan). */
  function comDeptDeRol(rol){
    return ({comercial:"comercial", lider:"comercial", finanzas:"finanzas", cobranzas:"finanzas",
             inventario:"inventario", maestro:"inventario", direccion:"direccion", admin:"direccion"})[rol] || rol;
  }
  async function comsLeer(){
    try{ return JSON.parse(await rpc("ir.config_parameter","get_param",[COM_KEY])||"[]")||[]; }catch(e){ return []; }
  }
  /* ARCHIVO (21/10/2026): este parámetro se lee entero en CADA pantalla (campanita)
     y llegó a 177 KB con 175 novedades, 108 ya vencidas que nadie ve. Al guardar, las
     vencidas hace más de 7 días pasan a eyg.comunicaciones_archivo: no se borra nada,
     y el módulo Comunicaciones las sigue mostrando en «Enviadas» (reporte de lectura).
     Si no se puede escribir el archivo, no se saca nada. */
  const COM_ARCH_KEY = "eyg.comunicaciones_archivo";
  async function comsLeerArchivo(){
    try{ return JSON.parse(await rpc("ir.config_parameter","get_param",[COM_ARCH_KEY])||"[]")||[]; }catch(e){ return []; }
  }
  async function comsGuardar(arr){
    const lim = new Date(Date.now()-7*864e5).toISOString().slice(0,10);
    const viejas = (arr||[]).filter(x=>x && x.hasta && String(x.hasta).slice(0,10) < lim);
    if(viejas.length){
      try{
        const arch = await comsLeerArchivo(); const ya = new Set(arch.map(x=>x.id));
        for(const v of viejas) if(!ya.has(v.id)) arch.push(v);
        await rpc("ir.config_parameter","set_param",[COM_ARCH_KEY, JSON.stringify(arch)]);
        arr = arr.filter(x=>!viejas.includes(x));
      }catch(e){ /* sin archivo no se saca nada */ }
    }
    return rpc("ir.config_parameter","set_param",[COM_KEY, JSON.stringify(arr)]);
  }

  /* Padrón del Core (para el selector de destinatarios y el denominador de lectura).
     Viene de la función SECURITY DEFINER list_core_roster: sólo responde a un usuario
     logueado y activo del Core. Se cachea. Filtra filas con email inválido. */
  let _roster=null;
  async function rosterCore(force){
    if(_roster && !force) return _roster;
    try{ const {data,error}=await supa().rpc("list_core_roster"); _roster = error?[]:(data||[]).filter(u=>u&&u.email&&u.email.includes("@")); }
    catch(e){ _roster=[]; }
    return _roster;
  }

  /* Crea una NOVEDAD (aparece en la campanita) dirigida a los usuarios con esos roles.
     Usa el roster del Core para resolver emails y la manda por alcance personas. */
  async function notificarRoles(roles, opts){
    opts=opts||{}; roles=roles||[];
    let emails=[];
    try{ const r=await rosterCore(); emails=(r||[]).filter(u=>roles.includes(u.rol)).map(u=>(u.email||"").toLowerCase()).filter(Boolean); }catch(e){}
    emails=[...new Set(emails)];
    if(!emails.length) return false;
    const arr=await comsLeer();
    arr.push({ id:"nv_"+Date.now().toString(36)+"_"+Math.random().toString(36).slice(2,6),
      clase:"novedad", alcance:"personas", personas:emails,
      titulo:opts.titulo||"Novedad", cuerpo:opts.cuerpo||"", autor:opts.autor||"Sistema",
      prioridad:opts.prioridad||"", ts:new Date().toISOString(), activo:true, leidoPor:[] });
    await comsGuardar(arr); return true;
  }
  /* ===== Organigrama (hr.employee.parent_id) para acotar por equipo ===== */
  const _normNom = s => (s||"").normalize("NFD").replace(/[̀-ͯ]/g,"").toLowerCase().replace(/\s+/g," ").trim();
  let _org=null;
  async function orgCargar(force){
    if(_org && !force) return _org;
    try{ const e=await rpc("hr.employee","search_read",[[]],{fields:["id","name","parent_id"]}); _org=(e||[]).map(x=>({name:x.name, parent:x.parent_id?x.parent_id[1]:null})); }
    catch(e){ _org=[]; }
    return _org;
  }
  function _empByName(org,nombre){ const n=_normNom(nombre); return org.find(x=>_normNom(x.name)===n)||null; }
  // Nombres del subárbol de `nombre` (subordinados directos e indirectos; sin incluirlo).
  async function orgDescendientes(nombre){
    const org=await orgCargar(); const start=_empByName(org,nombre); const out=new Set(); if(!start) return out;
    let front=[start.name], guard=0;
    while(front.length && guard++<20){ const fn=front.map(_normNom), next=[];
      org.forEach(x=>{ if(x.parent && fn.includes(_normNom(x.parent)) && !out.has(x.name)){ out.add(x.name); next.push(x.name); } });
      front=next; }
    return out;
  }
  // Nombres de los jefes hacia arriba (líder directo y sus superiores).
  async function orgAncestros(nombre){
    const org=await orgCargar(); let cur=_empByName(org,nombre); const out=[]; let guard=0;
    while(cur && cur.parent && guard++<10){ out.push(cur.parent); cur=_empByName(org,cur.parent); }
    return out;
  }

  /* ===== GERENCIA — la conducción comercial (reestructuración 28/9/2026) ==================
     Cómo quedó la estructura:
       · DIRECCIÓN — Diego Velázquez, por encima de todo.
       · GERENCIA  — Irene Ercoli y Germán Banquero: conducen a TODOS los comerciales y
                     además venden, cada uno con su propio panel de ventas.
       · COMERCIALES — el departamento Ventas.
     **Se eliminó la figura de LÍDER COMERCIAL** (el escalón intermedio que ocupaba Marcela).

     Por qué Gerencia vive ACÁ y no en el organigrama de Odoo: en Odoo cada empleado tiene UN
     solo jefe (`parent_id`), así que no se puede colgar a un comercial de dos personas a la
     vez. El Core resuelve la conducción por su cuenta: Gerencia = quienes están en el
     departamento "Gerencia" de Odoo, y el Core los trata como jefes de TODA la fuerza de
     ventas, cuelgue cada comercial de quien cuelgue. Si mañana entra o sale alguien de
     Gerencia en Odoo, esto se acomoda solo: no hay ninguna lista de nombres que mantener. */
  let _ger=null, _gerProm=null;
  async function gerencia(force){
    if(_ger && !force) return _ger;
    if(_gerProm && !force) return _gerProm;
    _gerProm=(async()=>{
      try{
        const dep=await rpc("hr.department","search_read",[[["name","=","Gerencia"]]],{fields:["id"],limit:1});
        if(!dep.length){ _ger=[]; return _ger; }
        const e=await rpc("hr.employee","search_read",[[["department_id","=",dep[0].id],["active","=",true]]],
          {fields:["id","name","job_title","user_id"],context:{lang:"es_AR"}});
        _ger=(e||[]).map(x=>({emp:x.id, nombre:x.user_id?x.user_id[1]:x.name, uid:x.user_id?x.user_id[0]:null, cargo:x.job_title||"Gerencia"}));
        _gerUidSet=new Set(_ger.map(x=>x.uid).filter(Boolean));
      }catch(e){ _ger=[]; }
      _gerProm=null; return _ger;
    })();
    return _gerProm;
  }
  /* ===== DE QUIÉN ES CADA VENTA (para deuda y facturación) =====
     El vendedor "Droguería EyG" (uid 452) es un usuario genérico que quedó de cuando los
     pedidos institucionales se cargaban a su nombre: 3.061 pedidos, ninguno del portal web.
     Hoy ya no se usa (1 solo cliente y 1 pedido en septiembre).
     Antes el Core le atribuía esa venta A QUIEN ATIENDE HOY AL CLIENTE. Estaba mal: son
     pedidos que cargó otro comercial y que el cliente heredó al cambiar de manos — le metían
     $9,7M de vencido ajeno a Natividad sin que ella hubiera vendido nada de eso.
     Decisión del dueño (28/9/2026): esa deuda va a GERENCIA, que no se evalúa por rendimiento,
     en vez de castigar al comercial que atiende la cuenta. Medido antes de cambiarlo: no mueve
     ni un peso de facturación de nadie (por el genérico ya no entra venta nueva), sólo saca
     $10.050.140,82 de vencido de encima de los comerciales. */
  const VENDEDOR_GENERICO=452;
  let _gerUidSet=null;
  /* Devuelve el pedazo de dominio "la venta es de este usuario", listo para concatenar con ... .
     `prefijo` es el camino hasta el pedido, p.ej. "sale_line_ids.order_id." */
  function domVendedor(prefijo, uid){
    const f=(prefijo||"")+"user_id";
    return (_gerUidSet && _gerUidSet.has(uid))
      ? ["|",[f,"=",uid],[f,"=",VENDEDOR_GENERICO]]   // Gerencia carga con lo del genérico
      : [[f,"=",uid]];
  }
  /* Con qué nombre figura esta persona en el organigrama de Odoo.
     El perfil del Core puede traer `comercial_ref` (el nombre exacto de su usuario de Odoo),
     sólo `nombre`, o los dos distintos según cómo lo hayan cargado en Usuarios. Si se elige mal,
     el Core no la reconoce y le muestra de más (ej.: alguien de Gerencia vería TODOS los
     comerciales, incluido el equipo propio de Dirección). Por eso se prueban los dos contra el
     organigrama y contra Gerencia, y recién si ninguno matchea se usa el primero que haya. */
  async function nombreOrg(perfil){
    const cands=[perfil&&perfil.comercial_ref, perfil&&perfil.nombre].filter(Boolean);
    if(!cands.length) return "";
    try{
      const org=await orgCargar();
      for(const c of cands) if(_empByName(org,c)) return c;     // _normNom ya ignora acentos
      const g=await gerencia();
      for(const c of cands) if(g.some(x=>_normNom(x.nombre)===_normNom(c))) return c;
      /* Último recurso: el perfil trae sólo el nombre de pila ("Irene" por "Irene Ercoli").
         Se acepta SÓLO si hay una sola persona que empiece así — con dos (Maricruz y María
         Emilia) no se adivina y se devuelve lo que vino, que dará el aviso de siempre. */
      const todos=[...new Set([...org.map(x=>x.name), ...g.map(x=>x.nombre)].filter(Boolean))];
      for(const c of cands){
        const n=_normNom(c);
        const hit=todos.filter(x=>_normNom(x).startsWith(n+" "));
        if(hit.length===1) return hit[0];
      }
    }catch(e){}
    return cands[0];
  }
  async function esGerencia(nombre){
    if(!nombre) return false;
    const g=await gerencia(); const n=_normNom(nombre);
    return g.some(x=>_normNom(x.nombre)===n);
  }
  /* La fuerza de ventas: los comerciales de verdad (departamento Ventas, activos).
     Ya NO se excluye a nadie por ser "jefe de otro": ese escalón dejó de existir. */
  async function fuerzaVentas(force){
    try{
      const e=await rpc("hr.employee","search_read",[[["department_id.name","ilike","venta"],["active","=",true]]],
        {fields:["id","name","job_title","user_id"],context:{lang:"es_AR"}});
      const g=await gerencia(force);
      const ger=new Set(g.map(x=>_normNom(x.nombre)));
      return (e||[]).filter(x=>x.user_id && !ger.has(_normNom(x.user_id[1])))
        .map(x=>({emp:x.id, nombre:x.user_id[1], uid:x.user_id[0], cargo:x.job_title||"Comercial"}));
    }catch(e){ return []; }
  }
  /* Quiénes conducen a esta persona: su cadena de jefes del organigrama MÁS Gerencia
     (que conduce a todos). Es lo que usan los avisos y el alcance de los paneles. */
  async function lideresDe(nombre){
    const anc=await orgAncestros(nombre);
    const g=await gerencia();
    const yo=_normNom(nombre);
    const out=[...anc];
    g.forEach(x=>{ if(_normNom(x.nombre)!==yo && !out.some(a=>_normNom(a)===_normNom(x.nombre))) out.push(x.nombre); });
    return out;
  }
  /* DIRECCIÓN CON EQUIPO PROPIO: quien conduce comerciales sin ser de Gerencia (hoy, Diego con
     Lucía y María Emilia). Su equipo queda APARTE y **Gerencia no lo ve** — decisión del dueño
     del 28/9/2026. Se deduce del organigrama, no hay nombres escritos: es quien figura como
     jefe de alguien de Ventas y no está en Gerencia. */
  async function jefesConEquipoPropio(){
    try{
      const vent=await rpc("hr.employee","search_read",[[["department_id.name","ilike","venta"],["active","=",true]]],
        {fields:["id","name","parent_id","user_id"],context:{lang:"es_AR"}});
      const ventIds=new Set(vent.map(e=>e.id));
      const g=await gerencia(); const ger=new Set(g.map(x=>x.emp));
      const pids=[...new Set(vent.map(e=>e.parent_id&&e.parent_id[0]).filter(p=>p&&!ger.has(p)&&!ventIds.has(p)))];
      if(!pids.length) return [];
      const jefes=await rpc("hr.employee","read",[pids,["id","name","user_id"]],{context:{lang:"es_AR"}});
      return jefes.filter(j=>j.user_id).map(j=>({emp:j.id, nombre:j.user_id[1], uid:j.user_id[0],
        equipo:vent.filter(e=>e.parent_id&&e.parent_id[0]===j.id&&e.user_id).map(e=>e.user_id[1])}));
    }catch(e){ return []; }
  }
  /* A quiénes tiene a cargo cada uno, ya filtrado:
     · GERENCIA → la fuerza de ventas de la casa, SIN el equipo propio de Dirección.
     · DIRECCIÓN con equipo propio → ve TODO (los suyos y los de la casa).
     · cualquier otro → su subárbol del organigrama. */
  async function aCargoDe(nombre){
    const propios=await jefesConEquipoPropio();
    const yo=_normNom(nombre);
    if(propios.some(j=>_normNom(j.nombre)===yo)){
      const fv=await fuerzaVentas();
      return new Set(fv.map(x=>x.nombre));
    }
    if(await esGerencia(nombre)){
      const fv=await fuerzaVentas();
      const ajenos=new Set(propios.flatMap(j=>j.equipo).map(_normNom));
      return new Set(fv.map(x=>x.nombre).filter(n=>!ajenos.has(_normNom(n))));
    }
    return orgDescendientes(nombre);
  }
  /* Notifica (campanita) a quienes conducen al comercial: su cadena de jefes MÁS Gerencia.
     Desde la reestructuración del 28/9/2026, Gerencia (Irene y Germán) recibe todo. */
  async function notificarLideresDe(nombreComercial, opts){
    const anc=await lideresDe(nombreComercial);
    let emails=[];
    try{ const r=await rosterCore(); emails=(r||[]).filter(u=>anc.some(a=>_normNom(a)===_normNom(u.nombre))).map(u=>(u.email||"").toLowerCase()).filter(Boolean); }catch(e){}
    emails=[...new Set(emails)];
    if(!emails.length) return false;
    opts=opts||{};
    const arr=await comsLeer();
    arr.push({ id:"nv_"+Date.now().toString(36)+"_"+Math.random().toString(36).slice(2,6),
      clase:"novedad", alcance:"personas", personas:emails,
      titulo:opts.titulo||"Novedad", cuerpo:opts.cuerpo||"", autor:opts.autor||"Sistema",
      prioridad:opts.prioridad||"", ts:new Date().toISOString(), activo:true, leidoPor:[] });
    await comsGuardar(arr); return true;
  }


  /* Novedades vigentes dirigidas a este perfil. admin/dirección ven todas (supervisión). */
  function comsParaMi(perfil, arr){
    const hoy = argToday(), dept = comDeptDeRol(perfil.rol), ref = perfil.comercial_ref || "", email=(perfil.email||"").toLowerCase();
    const manda = perfil.rol==="admin" || perfil.rol==="direccion";
    return (arr||[]).filter(c=>{
      if(!c || c.activo===false) return false;
      if(c.clase && c.clase!=="novedad") return false;           // sólo novedades
      if(c.desde && c.desde>hoy) return false;
      if(c.hasta && c.hasta<hoy) return false;
      if(c.alcance==="personas") return (c.personas||[]).includes(email);   // dirigida: incluso admin/dir sólo si está en la lista
      if(manda) return true;
      if(c.alcance==="todos") return true;
      if(c.alcance==="departamento") return (c.departamentos||[]).includes(dept);
      if(c.alcance==="equipo") return (c.destinatarios||[]).includes(ref);
      return false;
    });
  }
  function comLeida(c, email){ return (c.leidoPor||[]).some(x=>x.email===(email||"").toLowerCase()); }

  /* Marca una novedad como leída (read-modify-write; relee justo antes para no pisar
     acuses de otros). El reporte del emisor se arma con estos leidoPor. */
  async function comMarcarLeido(perfil, id){
    const email=(perfil.email||"").toLowerCase();
    const arr=await comsLeer(); const c=arr.find(x=>x.id===id); if(!c) return;
    c.leidoPor=c.leidoPor||[];
    if(c.leidoPor.some(x=>x.email===email)) return;
    c.leidoPor.push({email, nombre:perfil.nombre||email, ts:new Date().toISOString()});
    await comsGuardar(arr);
  }

  /* ===== Mensajes de WhatsApp a clientes (clase 'wa') =====
     Van DIRECTO al panel de los comerciales para que los disparen a su cartera (sin aprobación
     del líder). origen 'gerencia' llega a todos los comerciales; origen 'lider' sólo a su equipo
     (destinatarios). Cada tarjeta muestra quién lo creó (autor). El envío a cada cliente se mide
     con una nota [EyGWA] campana/<id> en el partner (ver waMarker). */
  function _comVig(c,hoy){ return (!c.desde||c.desde<=hoy) && (!c.hasta||c.hasta>=hoy); }
  /* Mensajes WA que este comercial puede enviar a su cartera. Targeting por `alcance`:
     'comerciales' (todos), 'equipo' (destinatarios) o 'personas' (emails). Fallback para
     registros viejos sin alcance: gerencia→comerciales, líder→equipo. */
  function wasParaComercial(perfil, arr){
    const hoy=argToday(), ref=perfil.comercial_ref||"", email=(perfil.email||"").toLowerCase();
    return (arr||[]).filter(c=>{
      if(!(c && c.clase==="wa" && c.activo!==false && _comVig(c,hoy))) return false;
      const alc = c.alcance || (c.origen==="gerencia"?"comerciales":"equipo");
      if(alc==="comerciales") return true;
      if(alc==="equipo") return (c.destinatarios||[]).includes(ref);
      if(alc==="personas") return (c.personas||[]).includes(email);
      return false;
    }).sort((a,b)=>String(b.ts||"").localeCompare(String(a.ts||"")));
  }
  function comVistoWA(c, email){ return (c.vistoPor||[]).includes((email||"").toLowerCase()); }
  /* Marca WA como "visto" por el comercial (para apagar el aviso de la campana). RMW. */
  async function comMarcarVistoWA(perfil, ids){
    const email=(perfil.email||"").toLowerCase(), set=new Set(ids||[]);
    if(!set.size) return;
    const arr=await comsLeer(); let ch=false;
    arr.forEach(c=>{ if(set.has(c.id)){ c.vistoPor=c.vistoPor||[]; if(!c.vistoPor.includes(email)){ c.vistoPor.push(email); ch=true; } } });
    if(ch) await comsGuardar(arr);
  }
  /* Marcador de la nota que se postea en el partner cuando el comercial envía la campaña.
     Cuenta como contacto [EyGWA] (suma a la meta diaria) y permite medir alcance por mensaje. */
  const waMarker = id => "[EyGWA] campana/"+id;

  /* ===== Campana de novedades (ícono para el header de los paneles) =====
     Reemplaza a la tarjeta grande: un ícono 🔔 con badge de no leídas y un
     desplegable con las novedades. COM_CTX guarda el perfil por punto de montaje.
     (Fase 2: la misma campana avisará de mensajes de WhatsApp nuevos.) */
  const COM_CTX = {};   // mountId -> {perfil, opts, mountId, arr}
  let _bellOpen = null;
  let _lastBellMount = null;              // última campana montada (para el gestor/overlay)
  let _gs = {tab:"activas", open:new Set()};  // estado del gestor "Ver todas"
  function comBellStyles(){
    if(typeof document==="undefined" || document.getElementById("eyg-bell-css")) return;
    const s=document.createElement("style"); s.id="eyg-bell-css";
    s.textContent=`
    .eyg-bell-wrap{position:relative;display:inline-flex}
    .eyg-bell-btn{background:transparent;border:0;color:inherit;cursor:pointer;font-size:20px;line-height:1;padding:5px;border-radius:10px;position:relative;display:inline-flex;align-items:center;justify-content:center}
    .eyg-bell-btn:hover{background:rgba(127,127,127,.16)}
    .eyg-bell-badge{position:absolute;top:-1px;right:-1px;min-width:16px;height:16px;padding:0 4px;background:#EC5E4F;color:#fff;font-size:10px;font-weight:800;border-radius:20px;display:flex;align-items:center;justify-content:center;box-shadow:0 0 0 2px rgba(0,0,0,.12);z-index:2}
    /* Onda sonora que sale de la campanita cuando hay notificaciones (llama la atención) */
    .eyg-bell-ripple{position:absolute;left:50%;top:52%;width:20px;height:20px;margin:-10px 0 0 -10px;border-radius:50%;border:2px solid rgba(236,94,79,.6);pointer-events:none;z-index:0;animation:eygBellRing 1.9s ease-out infinite}
    .eyg-bell-ripple.d2{animation-delay:.95s}
    .eyg-bell-wrap.has-notif .eyg-bell-btn{animation:eygBellSwing 1.9s ease-in-out infinite;transform-origin:top center}
    @keyframes eygBellRing{0%{transform:scale(.5);opacity:.65}70%{opacity:.12}100%{transform:scale(2.7);opacity:0}}
    @keyframes eygBellSwing{0%,60%,100%{transform:rotate(0)}68%{transform:rotate(11deg)}76%{transform:rotate(-9deg)}84%{transform:rotate(6deg)}92%{transform:rotate(-3deg)}}
    @media(prefers-reduced-motion:reduce){.eyg-bell-ripple,.eyg-bell-wrap.has-notif .eyg-bell-btn{animation:none}}
    .eyg-bell-dd{position:absolute;right:0;top:calc(100% + 8px);width:344px;max-width:88vw;max-height:66vh;overflow:auto;background:#fff;border:1px solid #e5eae9;border-radius:14px;box-shadow:0 18px 50px rgba(0,0,0,.24);z-index:9999;padding:8px;text-align:left}
    .eyg-bell-dd .hd{display:flex;align-items:center;justify-content:space-between;padding:6px 8px 8px;border-bottom:1px solid #eef1f0;margin-bottom:4px}
    .eyg-bell-dd .hd b{font-size:14px;color:#0E1F1D}
    .eyg-bell-dd .allread{background:none;border:0;color:#048782;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit;padding:0}
    .eyg-wa-banner{display:flex;align-items:center;gap:7px;background:#e7f7ee;border:1px solid #bfe6cc;color:#1b6b3e;border-radius:10px;padding:9px 11px;font-size:12.5px;font-weight:600;cursor:pointer;margin-bottom:6px}
    .eyg-wa-banner b{color:#12592f} .eyg-wa-banner .go{margin-left:auto;color:#1E7D46;font-weight:800;white-space:nowrap}
    .eyg-nov{padding:9px 8px;border-radius:10px}
    .eyg-nov + .eyg-nov{border-top:1px solid #f0f3f2}
    .eyg-nov.unread{background:#f2fbfa}
    .eyg-nov .t{font-weight:800;font-size:13.5px;color:#0E1F1D;display:flex;align-items:center;gap:6px;line-height:1.25}
    .eyg-nov .dot{width:7px;height:7px;border-radius:50%;background:#048782;flex:none}
    .eyg-nov .bd{font-size:12.5px;color:#3a4a47;white-space:pre-wrap;line-height:1.4;margin-top:3px}
    .eyg-nov .mt{font-size:11px;color:#8A9A97;margin-top:6px;display:flex;justify-content:space-between;gap:8px;align-items:center}
    .eyg-nov .mk{background:#04635F;color:#fff;border:0;border-radius:7px;padding:4px 10px;font-size:11.5px;font-weight:700;cursor:pointer;font-family:inherit}
    .eyg-bell-empty{padding:22px 12px;text-align:center;color:#8A9A97;font-size:13px}
    .eyg-bell-alta{background:#fbe4e3;color:#b0322f;font-size:9.5px;font-weight:800;text-transform:uppercase;letter-spacing:.4px;border-radius:20px;padding:1px 7px}
    @keyframes eygWaFlash{0%{box-shadow:0 0 0 0 rgba(30,125,70,.55)}100%{box-shadow:0 0 0 10px rgba(30,125,70,0)}}
    .eyg-wa-flash{animation:eygWaFlash 1.2s ease-out 1;border-radius:16px}
    /* item de la campana: clickable → popup individual, cuerpo recortado a 2 líneas */
    .eyg-nov{cursor:pointer}
    .eyg-nov .bd.clip{display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
    .eyg-nov .go2{color:#048782;font-weight:800;white-space:nowrap}
    .eyg-bell-foot{border-top:1px solid #eef1f0;margin-top:4px;padding:9px 8px 4px;text-align:center}
    .eyg-bell-foot button{background:none;border:0;color:#048782;font-size:12.5px;font-weight:800;cursor:pointer;font-family:inherit}
    /* ===== Overlay gestor + popup individual ===== */
    .eyg-ov{position:fixed;inset:0;background:rgba(6,40,38,.5);z-index:10000;display:flex;justify-content:center;align-items:flex-start;padding:40px 14px;animation:eygOvIn .18s ease}
    @keyframes eygOvIn{from{opacity:0}to{opacity:1}}
    .eyg-ov .card{background:#fff;border-radius:16px;max-width:640px;width:100%;max-height:86vh;display:flex;flex-direction:column;box-shadow:0 24px 70px rgba(0,0,0,.35);overflow:hidden;font-family:'Archivo',system-ui,sans-serif}
    .eyg-ov .ohd{display:flex;align-items:center;gap:10px;padding:15px 18px;border-bottom:1px solid #eef1f0}
    .eyg-ov .ohd b{font-size:16px;color:#0E1F1D;flex:1;line-height:1.25}
    .eyg-ov .ohd .allread{background:none;border:0;color:#048782;font-size:12px;font-weight:700;cursor:pointer;font-family:inherit;white-space:nowrap}
    .eyg-ov .ox{cursor:pointer;color:#5F716E;font-size:19px;line-height:1;background:none;border:0;padding:2px 4px}
    .eyg-ov .otabs{display:flex;gap:8px;padding:12px 18px 2px}
    .eyg-ov .otab{font-size:12.5px;font-weight:700;border:1px solid #DCE8E6;background:#fff;color:#5F716E;border-radius:20px;padding:6px 13px;cursor:pointer;font-family:inherit}
    .eyg-ov .otab.on{background:#048782;border-color:#048782;color:#fff}
    .eyg-ov .obody{overflow:auto;padding:8px 12px 14px}
    .eyg-nacc{border:1px solid #e7edec;border-radius:12px;margin:8px 0;overflow:hidden;background:#fff}
    .eyg-nacc.unread{border-color:#bfe6e2;background:#f5fcfb}
    .eyg-nacc .nh{display:flex;align-items:center;gap:9px;padding:12px 14px;cursor:pointer}
    .eyg-nacc .nh .dot{width:8px;height:8px;border-radius:50%;background:#048782;flex:none}
    .eyg-nacc .nh .tt{flex:1;font-weight:800;font-size:13.5px;color:#0E1F1D;line-height:1.3}
    .eyg-nacc .nh .dd{font-size:11px;color:#8A9A97;white-space:nowrap}
    .eyg-nacc .nh .cv{color:#8A9A97;transition:transform .2s;font-size:12px}
    .eyg-nacc.open .nh .cv{transform:rotate(180deg)}
    .eyg-nacc .nb{display:grid;grid-template-rows:0fr;transition:grid-template-rows .28s ease}
    .eyg-nacc.open .nb{grid-template-rows:1fr}
    .eyg-nacc .nbw{overflow:hidden}
    .eyg-nacc .nbin{padding:0 14px 12px}
    .eyg-nacc .nbin .bd{font-size:13px;color:#3a4a47;white-space:pre-wrap;line-height:1.5}
    .eyg-nacc .nact{display:flex;gap:8px;flex-wrap:wrap;margin-top:11px}
    .eyg-nacc .nact button{font-family:inherit;font-size:12px;font-weight:700;border-radius:8px;padding:6px 12px;cursor:pointer;border:1px solid #DCE8E6;background:#fff;color:#3a4a47}
    .eyg-nacc .nact button.pri{background:#04635F;color:#fff;border-color:#04635F}
    .eyg-nmodal .card{max-width:520px}
    .eyg-nmodal .nmbody{padding:16px 20px;overflow:auto}
    .eyg-nmodal .nmbody .meta{font-size:11.5px;color:#8A9A97}
    .eyg-nmodal .nmbody .bd{font-size:14px;color:#2a3a37;white-space:pre-wrap;line-height:1.55;margin-top:9px}
    .eyg-nmodal .nmfoot{display:flex;gap:10px;padding:12px 18px;border-top:1px solid #eef1f0}
    .eyg-nmodal .nmfoot button{flex:1;font-family:inherit;font-size:13.5px;font-weight:700;border-radius:10px;padding:11px;cursor:pointer;border:1px solid #DCE8E6;background:#fff;color:#3a4a47}
    .eyg-nmodal .nmfoot button.pri{background:#048782;color:#fff;border-color:#048782}
    .eyg-nmodal .nmfoot button:disabled{opacity:.5;cursor:default}`;
    document.head.appendChild(s);
  }
  function comCerrarBells(){ if(typeof document==="undefined") return; document.querySelectorAll(".eyg-bell-dd").forEach(d=>d.style.display="none"); _bellOpen=null; }
  if(typeof document!=="undefined"){ document.addEventListener("click",e=>{ if(!(e.target.closest && e.target.closest(".eyg-bell-wrap"))) comCerrarBells(); }); }

  /* Monta/re-pinta la campana en el elemento `mountId`. Idempotente: llamala cada vez.
     opts.wa=true agrega el aviso de mensajes de WhatsApp para enviar; opts.waTarget = id del
     bloque de la sección WhatsApp al que hace scroll el botón "Ver". */
  async function bellComunicaciones(mountId, perfil, opts){
    const mount=document.getElementById(mountId); if(!mount||!perfil) return;
    opts=opts||{}; comBellStyles(); COM_CTX[mountId]={perfil, opts, mountId}; _lastBellMount=mountId;
    let arr; try{ arr=await comsLeer(); }catch(e){ arr=[]; }
    COM_CTX[mountId].arr=arr;
    const email=(perfil.email||"").toLowerCase();
    // La campana muestra las ACTIVAS (no archivadas). Las archivadas viven en el gestor "Ver todas".
    const mineAll=comsParaMi(perfil,arr);
    const mine=mineAll.filter(c=>!comArchivada(c,email)).sort((a,b)=>{ const la=comLeida(a,email),lb=comLeida(b,email); if(la!==lb) return la?1:-1; return ((b.prioridad==="alta")-(a.prioridad==="alta"))||String(b.ts||"").localeCompare(String(a.ts||"")); });
    const nUnread=mine.filter(c=>!comLeida(c,email)).length;
    const waNuevos = opts.wa ? wasParaComercial(perfil,arr).filter(c=>!comVistoWA(c,email)) : [];
    const nBadge = nUnread + waNuevos.length;
    const fD=s=>s?(String(s).slice(8,10)+"/"+String(s).slice(5,7)):"";
    const abierto=_bellOpen===mountId;
    // Item compacto: tocarlo abre el popup individual (ventana emergente) para leerlo completo.
    const item=c=>{ const leida=comLeida(c,email);
      return `<div class="eyg-nov ${leida?'':'unread'}" onclick="EYG.comAbrirNota('${mountId}','${c.id}')">
        <div class="t">${!leida?'<span class="dot"></span>':''}${c.prioridad==="alta"?'<span class="eyg-bell-alta">Importante</span>':''}${esc(c.titulo||"")}</div>
        <div class="bd clip">${esc(c.cuerpo||"")}</div>
        <div class="mt"><span>${esc(c.autor||"")}${c.ts?" · "+fD(c.ts.slice(0,10)):""}</span><span class="go2">Abrir →</span></div>
      </div>`;
    };
    const waBanner = waNuevos.length ? `<div class="eyg-wa-banner" onclick="EYG.comVerWA('${mountId}')">📱 <span><b>${waNuevos.length}</b> mensaje${waNuevos.length>1?'s':''} de WhatsApp para enviar a tus clientes</span><span class="go">Ver ↓</span></div>` : '';
    mount.innerHTML=`<div class="eyg-bell-wrap${nBadge?' has-notif':''}">
      ${nBadge?'<span class="eyg-bell-ripple"></span><span class="eyg-bell-ripple d2"></span>':''}
      <button class="eyg-bell-btn" title="Notificaciones" onclick="EYG.comToggleBell(event,'${mountId}')">🔔${nBadge?`<span class="eyg-bell-badge">${nBadge>9?'9+':nBadge}</span>`:''}</button>
      <div class="eyg-bell-dd" style="display:${abierto?'block':'none'}">
        ${waBanner}
        <div class="hd"><b>🔔 Notificaciones</b>${nUnread?`<button class="allread" onclick="EYG.comMarcarTodas('${mountId}')">Marcar todas leídas</button>`:''}</div>
        ${mine.length?mine.map(item).join(""):'<div class="eyg-bell-empty">No tenés notificaciones nuevas.</div>'}
        <div class="eyg-bell-foot"><button onclick="EYG.comAbrirGestor('${mountId}')">🗂️ Ver todas${mineAll.length?` (${mineAll.length})`:''} →</button></div>
      </div>
    </div>`;
  }
  function comToggleBell(ev, mountId){
    if(ev){ ev.stopPropagation(); }
    const mount=document.getElementById(mountId); const dd=mount&&mount.querySelector(".eyg-bell-dd"); if(!dd) return;
    const abrir = dd.style.display==="none";
    comCerrarBells();
    if(abrir){ dd.style.display="block"; _bellOpen=mountId; }
  }
  async function comMarcarYRepintar(mountId, id){ const cx=COM_CTX[mountId]; if(!cx) return; _bellOpen=mountId; await comMarcarLeido(cx.perfil,id); await bellComunicaciones(mountId,cx.perfil,cx.opts); }
  async function comMarcarTodas(mountId){
    const cx=COM_CTX[mountId]; if(!cx) return; const p=cx.perfil; _bellOpen=mountId;
    const arr=await comsLeer(); const email=(p.email||"").toLowerCase(); let ch=false;
    comsParaMi(p,arr).forEach(c=>{ if(!comLeida(c,email)){ (c.leidoPor=c.leidoPor||[]).push({email,nombre:p.nombre||email,ts:new Date().toISOString()}); ch=true; } });
    if(ch) await comsGuardar(arr);
    await bellComunicaciones(mountId,p,cx.opts);
  }
  /* "Ver" del aviso WA: marca los mensajes como vistos, cierra la campana y hace scroll a la sección. */
  async function comVerWA(mountId){
    const cx=COM_CTX[mountId]; if(!cx) return; const p=cx.perfil, opts=cx.opts||{};
    const arr=await comsLeer(); const email=(p.email||"").toLowerCase();
    const nuevos=wasParaComercial(p,arr).filter(c=>!comVistoWA(c,email)).map(c=>c.id);
    await comMarcarVistoWA(p, nuevos);
    comCerrarBells();
    if(opts.waTarget && typeof document!=="undefined"){ const t=document.getElementById(opts.waTarget); if(t){ t.scrollIntoView({behavior:"smooth",block:"start"}); t.classList.add("eyg-wa-flash"); setTimeout(()=>t.classList.remove("eyg-wa-flash"),1300); } }
    await bellComunicaciones(mountId,p,opts);
  }

  /* ===== GESTOR DE NOTIFICACIONES =====
     Archivado por-usuario (archivadoPor, igual molde que leidoPor: RMW del array compartido, no
     borra la novedad para los demás). Popup individual (leer completo) + overlay "Ver todas" con
     acordeón, pestañas Activas/Archivadas y acciones (leído/archivar/restaurar). */
  function comArchivada(c, email){ return (c.archivadoPor||[]).includes((email||"").toLowerCase()); }
  async function comSetArchivo(perfil, id, arch){
    const email=(perfil.email||"").toLowerCase();
    const arr=await comsLeer(); const c=arr.find(x=>x.id===id); if(!c) return;
    c.archivadoPor=c.archivadoPor||[]; const has=c.archivadoPor.includes(email);
    if(arch && !has) c.archivadoPor.push(email);
    else if(!arch && has) c.archivadoPor=c.archivadoPor.filter(e=>e!==email);
    await comsGuardar(arr);
  }
  const _fFecha=s=>s?(String(s).slice(8,10)+"/"+String(s).slice(5,7)+"/"+String(s).slice(0,4)):"";
  function _ovHost(){ let h=document.getElementById("eyg-ov-host"); if(!h){ h=document.createElement("div"); h.id="eyg-ov-host"; document.body.appendChild(h); } return h; }
  function comCerrarOverlay(){ const h=document.getElementById("eyg-ov-host"); if(h) h.innerHTML=""; }
  function _ovBg(ev){ if(ev.target.classList && ev.target.classList.contains("eyg-ov")) comCerrarOverlay(); }
  async function _refrescar(cx){
    if(cx && cx.mountId) await bellComunicaciones(cx.mountId, cx.perfil, cx.opts);
    const host=document.getElementById("eyg-ov-host");
    if(host && host.querySelector(".eyg-ov") && !host.querySelector(".eyg-nmodal")) await _pintarGestor(cx);
  }
  /* Popup individual: abre para leer completo y marca leído (leer = leído). */
  async function comAbrirNota(mountId, id){
    const cx=COM_CTX[mountId]||COM_CTX[_lastBellMount]; if(!cx) return; _lastBellMount=cx.mountId;
    comCerrarBells();
    await comMarcarLeido(cx.perfil, id);
    const arr=await comsLeer(); cx.arr=arr;
    const email=(cx.perfil.email||"").toLowerCase();
    const c=arr.find(x=>x.id===id);
    await bellComunicaciones(cx.mountId, cx.perfil, cx.opts);
    if(!c){ return; }
    const arch=comArchivada(c,email);
    _ovHost().innerHTML=`<div class="eyg-ov eyg-nmodal" onclick="EYG._ovBg(event)"><div class="card">
      <div class="ohd">${c.prioridad==="alta"?'<span class="eyg-bell-alta">Importante</span>':''}<b>${esc(c.titulo||"")}</b><button class="ox" title="Cerrar" onclick="EYG.comCerrarOverlay()">✕</button></div>
      <div class="nmbody"><div class="meta">${esc(c.autor||"")}${c.ts?" · "+_fFecha(c.ts.slice(0,10)):""}</div><div class="bd">${esc(c.cuerpo||"")||"(sin texto)"}</div></div>
      <div class="nmfoot">
        <button onclick="EYG.comArchivarDesde('${c.id}',${arch?'false':'true'})">${arch?'♻️ Restaurar':'🗂️ Archivar'}</button>
        ${c.link?`<button class="pri" onclick="EYG.comCerrarOverlay();location.href=EYG.abs('${esc(c.link)}')">${esc(c.linkLabel||'Ir →')}</button>`:''}
        <button class="${c.link?'':'pri'}" onclick="EYG.comCerrarOverlay()">Cerrar</button>
      </div>
    </div></div>`;
  }
  /* Overlay "Ver todas": acordeón con pestañas Activas / Archivadas. */
  async function comAbrirGestor(mountId){
    const cx=COM_CTX[mountId]||COM_CTX[_lastBellMount]; if(!cx) return; _lastBellMount=cx.mountId;
    comCerrarBells(); _gs.tab="activas"; _gs.open=new Set();
    await _pintarGestor(cx);
  }
  async function _pintarGestor(cx){
    if(!cx) return; const p=cx.perfil, email=(p.email||"").toLowerCase();
    const arr=await comsLeer(); cx.arr=arr;
    const mine=comsParaMi(p,arr);
    const activas=mine.filter(c=>!comArchivada(c,email));
    const archivadas=mine.filter(c=>comArchivada(c,email));
    const lista=(_gs.tab==="activas"?activas:archivadas).slice().sort((a,b)=>{
      const la=comLeida(a,email),lb=comLeida(b,email); if(_gs.tab==="activas" && la!==lb) return la?1:-1;
      return ((b.prioridad==="alta")-(a.prioridad==="alta"))||String(b.ts||"").localeCompare(String(a.ts||""));
    });
    const nUnread=activas.filter(c=>!comLeida(c,email)).length;
    const item=c=>{ const leida=comLeida(c,email), open=_gs.open.has(c.id), a=comArchivada(c,email);
      return `<div class="eyg-nacc ${leida?'':'unread'} ${open?'open':''}" data-id="${c.id}">
        <div class="nh" onclick="EYG._gsToggle(event,'${c.id}')">${!leida?'<span class="dot"></span>':''}<span class="tt">${c.prioridad==="alta"?'⚠️ ':''}${esc(c.titulo||"")}</span><span class="dd">${c.ts?_fFecha(c.ts.slice(0,10)):""}</span><span class="cv">▾</span></div>
        <div class="nb"><div class="nbw"><div class="nbin">
          <div style="font-size:11px;color:#8A9A97;margin-bottom:6px">${esc(c.autor||"")}</div>
          <div class="bd">${esc(c.cuerpo||"")||"(sin texto)"}</div>
          <div class="nact">
            ${leida?'':`<button class="pri" onclick="EYG.comLeidoDesde('${c.id}')">✓ Marcar leído</button>`}
            <button onclick="EYG.comArchivarDesde('${c.id}',${a?'false':'true'})">${a?'♻️ Restaurar':'🗂️ Archivar'}</button>
          </div>
        </div></div></div>
      </div>`;
    };
    const vacio=_gs.tab==="activas"?"No tenés notificaciones activas.":"No hay notificaciones archivadas.";
    _ovHost().innerHTML=`<div class="eyg-ov" onclick="EYG._ovBg(event)"><div class="card">
      <div class="ohd"><b>🔔 Notificaciones</b>${nUnread?`<button class="allread" onclick="EYG.comMarcarTodasGestor()">Marcar todas leídas</button>`:''}<button class="ox" title="Cerrar" onclick="EYG.comCerrarOverlay()">✕</button></div>
      <div class="otabs">
        <button class="otab ${_gs.tab==="activas"?"on":""}" onclick="EYG._gsTab('activas')">Activas (${activas.length})</button>
        <button class="otab ${_gs.tab==="archivadas"?"on":""}" onclick="EYG._gsTab('archivadas')">Archivadas (${archivadas.length})</button>
      </div>
      <div class="obody">${lista.length?lista.map(item).join(""):'<div class="eyg-bell-empty">'+vacio+'</div>'}</div>
    </div></div>`;
  }
  function _gsTab(t){ _gs.tab=t; _gs.open=new Set(); _pintarGestor(COM_CTX[_lastBellMount]); }
  /* Abrir/cerrar acordeón sin re-render (preserva scroll). */
  function _gsToggle(ev, id){ if(ev) ev.stopPropagation(); const card=ev.target.closest(".eyg-nacc"); if(!card) return; const open=card.classList.toggle("open"); if(open) _gs.open.add(id); else _gs.open.delete(id); }
  async function comLeidoDesde(id){ const cx=COM_CTX[_lastBellMount]; if(!cx) return; await comMarcarLeido(cx.perfil,id); await _refrescar(cx); }
  async function comArchivarDesde(id, arch){ const cx=COM_CTX[_lastBellMount]; if(!cx) return; await comSetArchivo(cx.perfil,id, arch!==false && arch!=="false"); if(document.getElementById("eyg-ov-host")&&document.querySelector(".eyg-nmodal")) comCerrarOverlay(); await _refrescar(cx); }
  async function comMarcarTodasGestor(){
    const cx=COM_CTX[_lastBellMount]; if(!cx) return; const p=cx.perfil, email=(p.email||"").toLowerCase();
    const arr=await comsLeer(); let ch=false;
    comsParaMi(p,arr).filter(c=>!comArchivada(c,email)).forEach(c=>{ if(!comLeida(c,email)){ (c.leidoPor=c.leidoPor||[]).push({email,nombre:p.nombre||email,ts:new Date().toISOString()}); ch=true; } });
    if(ch) await comsGuardar(arr);
    await _refrescar(cx);
  }

  /* ===== CACHE COMPARTIDO (Supabase) - para las consultas CARAS a Odoo =====
     El problema que resuelve, medido el 1/9/2026: hay consultas del Core que
     buscan marcadores de texto dentro del chatter de Odoo (body like
     '[BOVEDA]', 'EyGOFENV'). Ese LIKE no usa indice: obliga a Odoo a leer las
     822.598 filas de mail.message. Cronometrado alternando con un control,
     tres vueltas seguidas:

         sin body-like: 1,5 s | 1,9 s | 0,8 s
         con body-like: 3,0 s | 3,9 s | 3,2 s

     O sea ~2 segundos de CPU de Odoo por llamada, y Odoo tiene pocos workers:
     mientras uno escanea, el resto espera. Eso incluye al bot de WhatsApp, que
     no usa NINGUNA de estas consultas pero comparte los mismos workers (medido:
     su consulta pasa de 1,5 s a 8,5 s cuando cae detras de un barrido).

     Cada panel recalculaba lo mismo por su cuenta, varias veces por hora. Ahora
     se calcula UNA vez y lo leen todos.

     Uso:  const x = await EYG.cacheOdoo("clave", 300, () => rpc(...));
     Al ESCRIBIR el dato que alimenta un cache hay que olvidarlo, si no la
     persona que acaba de marcar algo no ve su propio cambio:
           await EYG.cacheOlvidar("clave");
     Ante cualquier falla de Supabase se calcula igual: el cache NUNCA puede ser
     el motivo de que un panel se quede sin datos. */
  const _cacheMem = {};
  async function cacheOdoo(clave, ttlSeg, calcular){
    const ahora = Date.now(), ttl = (ttlSeg||300)*1000;
    const m = _cacheMem[clave];
    if(m && ahora-m.t < ttl) return m.v;
    try{
      const {data} = await supa().from("eyg_cache").select("valor,cuando").eq("clave",clave).maybeSingle();
      if(data && ahora-new Date(data.cuando).getTime() < ttl){ _cacheMem[clave]={t:ahora,v:data.valor}; return data.valor; }
    }catch(e){}
    const valor = await calcular();
    _cacheMem[clave] = {t:ahora, v:valor};
    try{ await supa().from("eyg_cache").upsert({clave, valor, cuando:new Date().toISOString()}); }catch(e){}
    return valor;
  }
  async function cacheOlvidar(clave){
    delete _cacheMem[clave];
    try{ await supa().from("eyg_cache").delete().eq("clave",clave); }catch(e){}
  }

  /* ---- RECÁLCULO COMPLETO DEL MOTOR DE PRECIOS (21/10/2026) ----
     Antes, "Guardar y recalcular" corría la acción 1213 (el motor, ~4.200
     productos, 1-3 minutos) DENTRO de la conexión del navegador: ocupaba uno de
     los pocos workers web de Odoo todo ese rato, el conector cortaba a los 40 s
     y el Core reintentaba → varios recálculos completos a la vez. Era la causa
     principal de que Odoo y el Core se trabaran cuando alguien guardaba precios.
     Ahora se le pide a la tarea programada del motor (cron 92) que corra YA: lo
     hace en el proceso de tareas de Odoo, una sola vez aunque lo pidan varios
     (Odoo nunca corre dos veces la misma tarea en paralelo), y esta función
     espera a que termine mirando el parámetro que el motor escribe al final.
     El MOTOR NO SE TOCA: es el mismo código, corrido por su propia tarea.
     El recálculo de UN producto (eyg_solo_producto) sigue como antes: es rápido. */
  const MOTOR_CRON = 92;
  async function recalcularPreciosTodo(onEstado, opts){
    const leer = async ()=>{ const r = await rpc("ir.config_parameter","search_read",[[["key","=","eyg.precios.sync"]]],{fields:["write_date"]}); return (r&&r[0]&&r[0].write_date)||""; };
    const esperar = !(opts && opts.esperar === false);
    const antes = esperar ? await leer() : "";
    const ahoraUTC = new Date().toISOString().slice(0,19).replace("T"," ");
    await rpc("ir.cron.trigger","create",[{cron_id:MOTOR_CRON, call_at:ahoraUTC}]);
    if(!esperar) return null;
    const t0 = Date.now();
    // El motor deja eyg.precios.sync al terminar; su fecha cambia cuando corrió de nuevo.
    while(Date.now()-t0 < 10*60000){
      await new Promise(r=>setTimeout(r,15000));
      if(onEstado) try{ onEstado(Math.round((Date.now()-t0)/1000)); }catch(e){}
      let w=""; try{ w = await leer(); }catch(e){ continue; }
      if(w && w !== antes) return true;
    }
    return false;   // sigue en cola: se aplica solo cuando le toque
  }

  /* ---- Presencia (heartbeat en el Core) ----
     Cada comercial registra SU PROPIA franja de conexión del día en el parámetro
     tabla `eyg_presencia` de Supabase (solo él escribe su fila → sin carreras).
     El panel del líder lo lee para ver quién está en línea y cuánto se conecta.
     bandas = [[inicioISO, finISO], ...] del día; un hueco > 5 min abre una banda nueva. */
  let _presTimer=null, _lastPing=0, _lastAct=Date.now();
  // Se considera "activo" si la pestaña está en primer plano O si hubo interacción real
  // (mouse/clic/teclado/scroll) en los últimos 5 min. Un fondo quieto NO cuenta.
  function _presActivo(){
    if(typeof document==="undefined") return true;
    return document.visibilityState==="visible" || (Date.now()-_lastAct < 5*60000);
  }
  // EL LATIDO YA NO VA A ODOO. Vivía en ir.config_parameter: un get_param + un
  // set_param por minuto y por panel abierto. Medido el 1/9/2026 fueron 3.119
  // llamadas en 3 horas, el ~21% de todo el tráfico del Core a Odoo, para
  // guardar quién está conectado. Odoo tiene pocos workers y cada uno ocupado
  // acá es uno que le falta a las consultas de verdad — y al bot de WhatsApp,
  // que comparte los mismos. El dato es nuestro: va a Supabase (eyg_presencia),
  // donde no le cuesta a nadie. El objeto guardado es EL MISMO de antes.
  async function presenciaPing(uid, force){
    if(!uid) return;
    if(!force && !_presActivo()) return;   // fondo quieto: no cuenta ni escribe (menos carga)
    try{
      let st = await _presLeer(uid);
      const now=new Date(), nowISO=now.toISOString(), hoy=argToday();
      if(st.dia!==hoy){ st.dia=hoy; st.bandas=[]; }
      const b=Array.isArray(st.bandas)?st.bandas:[]; const last=b[b.length-1];
      // hueco < 6 min → sigue la misma banda; si no, abre una nueva (marca un corte real).
      if(last && (now-new Date(last[1]))<6*60000){ last[1]=nowISO; } else { b.push([nowISO,nowISO]); }
      st.bandas=b; st.online=nowISO;
      if(Date.now()-_lastAct < 90000) st.lastAct=nowISO;   // última interacción (mouse/clic/teclado)
      await supa().from("eyg_presencia").upsert({uid:Number(uid), estado:st, cuando:nowISO});
    }catch(e){}
  }
  // Lee el latido propio. La PRIMERA vez que no encuentra nada en Supabase se
  // fija en Odoo: así el día del cambio nadie pierde las franjas que ya llevaba
  // acumuladas hoy. Después la fila existe y no se vuelve a preguntar.
  async function _presLeer(uid){
    try{
      const {data}=await supa().from("eyg_presencia").select("estado").eq("uid",Number(uid)).maybeSingle();
      if(data && data.estado) return data.estado;
    }catch(e){}
    try{
      const raw=await rpc("ir.config_parameter","get_param",["eyg.presencia."+uid]).catch(()=>null);
      return JSON.parse(raw||"{}")||{};
    }catch(e){ return {}; }
  }
  function startPresencia(uid){
    if(!uid || _presTimer) return;
    const ping=(force)=>{ _lastPing=Date.now(); presenciaPing(uid, force); };
    ping(true);
    _presTimer=setInterval(()=>ping(false), 60000);   // cada 1 min (más fino que antes)
    if(typeof document==="undefined") return;
    document.addEventListener("visibilitychange",()=>{ if(document.visibilityState==="visible") ping(true); });
    // Interacción real → marca actividad y, si pasó >25s del último ping, refresca ya.
    const onAct=()=>{ _lastAct=Date.now(); if(Date.now()-_lastPing>25000) ping(true); };
    ["mousemove","mousedown","keydown","scroll","touchstart","wheel"].forEach(ev=>document.addEventListener(ev,onAct,{passive:true}));
    // Al cerrar/ocultar la ventana → cierra la banda en el horario EXACTO del cierre.
    window.addEventListener("pagehide",()=>{ try{ ping(true); }catch(e){} });
    document.addEventListener("visibilitychange",()=>{ if(document.visibilityState==="hidden") ping(true); });
  }

  /* ===== Riesgo de pago del contacto (COMPARTIDO en todo el Core) =====
     Un solo vistazo del riesgo, encadenando datos VIVOS: la cuenta corriente real
     (misma base que Cobranzas) + marcadores (bóveda "incobrable" de Cobranzas y una
     marca manual de "problemas de pago"). Como se deriva del dato vivo, si el cliente
     regulariza (paga lo vencido / sale de bóveda) la alerta se apaga SOLA. El BCRA
     (situación crediticia) es una consulta aparte por CUIT: riesgoBCRA(cuit).
     Uso en cualquier módulo:
       const R = await EYG.riesgoCartera();        // {partnerId: {nivel, vencido, mora, ...}}
       elem.innerHTML = EYG.badgeRiesgo(R[id]?.nivel);   // ⚠ badge (o "")
     Niveles: 'alto' (⚠ no ofrecer plazos) · 'atencion' (deuda vencida) · 'ok'. */
  const RIESGO_TAG="[RIESGO-PAGO]";
  async function riesgoCartera(){
    const hoy=argToday();
    const dom=[["account_id.account_type","=","asset_receivable"],["parent_state","=","posted"],["full_reconcile_id","=",false],["amount_residual","!=",0]];
    const [lines,msgs]=await Promise.all([
      // Toda la cuenta corriente abierta de la empresa (~1.800 renglones, ~1,6 s). Es la
      // misma para todos: el panel de cada comercial, Vender y Contactos la pedían cada uno
      // por su lado (Contactos cada 3 min). Ahora se comparte con 3 min de vigencia.
      cacheOdoo("cc-abierta", 180, ()=>rpc("account.move.line","search_read",[dom,["partner_id","amount_residual","date_maturity","move_type"]],{limit:0})),
      // ESTE es el barrido caro: sin cota de fecha, LIKE sobre 822k filas. Se
      // comparte entre todos los paneles y se refresca cada 5 minutos. Lo
      // invalidan marcarRiesgo/sacarRiesgo y la boveda de Cobranzas, asi que
      // quien marca a un cliente ve su propio cambio en el acto.
      cacheOdoo("marcadores-riesgo", 300, ()=>rpc("mail.message","search_read",[[["model","=","res.partner"],"|",["body","like","[BOVEDA]"],["body","like",RIESGO_TAG]]],{fields:["res_id","body","date"],limit:0}))
    ]);
    const M={}; const g=id=>M[id]||(M[id]={deuda:0,vgross:0,gris:0,venc:null});
    for(const l of lines){ if(!l.partner_id) continue; const o=g(l.partner_id[0]); const r=l.amount_residual||0; o.deuda+=r;
      if(l.move_type==="entry" && r<0) o.gris+=-r;                                   // cobrado sin imputar (retenciones/gris)
      else if(r>0 && l.date_maturity && l.date_maturity<hoy){ o.vgross+=r; if(!o.venc||l.date_maturity<o.venc) o.venc=l.date_maturity; } }
    msgs.sort((a,b)=>(b.date||"").localeCompare(a.date||"")); const vb=new Set(),vr=new Set();
    for(const m of msgs){ const b=(m.body||"").replace(/<[^>]+>/g," ").replace(/&nbsp;/g," ");
      if(b.includes("[BOVEDA]") && !b.includes("[BOVEDA-CONTACTO]")){ if(!vb.has(m.res_id)){ vb.add(m.res_id); if(!/salir/i.test(b) && /incobrable/i.test(b)) g(m.res_id).bovIncobrable=true; } }
      else if(b.includes(RIESGO_TAG)){ if(!vr.has(m.res_id)){ vr.add(m.res_id); const o=g(m.res_id); if(/salir/i.test(b)) o.manual=false; else { o.manual=true; o.manualNota=(b.split("]").slice(1).join("]")||"").trim(); } } } }
    for(const id in M){ const o=M[id]; o.vencido=Math.max(0,(o.vgross||0)-(o.gris||0)); o.mora=o.venc?Math.max(0,Math.floor((new Date(hoy+"T00:00:00")-new Date(String(o.venc).slice(0,10)+"T00:00:00"))/864e5)):0; o.nivel=riesgoNivel(o); o.motivo=riesgoMotivo(o); }
    return M;
  }
  function riesgoNivel(o){ const V=o.vencido||0, mora=o.mora||0;
    // exige deuda vencida REAL (si el gris/retenciones cubrió lo vencido, no alerta)
    if(o.manual || o.bovIncobrable || (V>1000&&mora>=90)) return "alto";
    if(V>1000 && mora>=30) return "atencion";
    return "ok"; }
  function riesgoMotivo(o){ const mot=[]; const V=o.vencido||0, mora=o.mora||0;
    if(o.manual) mot.push(o.manualNota?("⚑ "+o.manualNota):"marcado con problemas de pago");
    if(o.bovIncobrable) mot.push("marcado incobrable en Cobranzas");
    if(V>1000 && mora>=121) mot.push("deuda vencida +120 días ("+money(V)+")");
    else if(V>1000 && mora>=30) mot.push("deuda vencida hace "+mora+" días ("+money(V)+")");
    return mot.join(" · "); }
  function riesgoStyles(){ if(typeof document==="undefined"||document.getElementById("eyg-riesgo-css")) return; const s=document.createElement("style"); s.id="eyg-riesgo-css"; s.textContent=".eyg-riesgo{display:inline-flex;align-items:center;gap:3px;font-size:10.5px;font-weight:800;padding:2px 8px;border-radius:20px;white-space:nowrap}.eyg-riesgo.alto{background:#FBE4E3;color:#B0322F}.eyg-riesgo.aten{background:#FBF0DA;color:#9A6B12}"; document.head.appendChild(s); }
  function badgeRiesgo(nivel){ if(!nivel||nivel==="ok") return ""; riesgoStyles(); return nivel==="alto"?'<span class="eyg-riesgo alto" title="No ofrecer plazos de pago">⚠ Riesgo de pago</span>':'<span class="eyg-riesgo aten" title="Tiene deuda vencida">⚠ Atención</span>'; }
  // Al marcar o desmarcar hay que OLVIDAR el cache: si no, quien acaba de tocar
  // el interruptor no ve su propio cambio hasta cinco minutos despues.
  async function marcarRiesgo(id,nota){ const r=await rpc("res.partner","message_post",[[id]],{body:"⚑ "+RIESGO_TAG+" "+(nota||""),message_type:"comment"}); await cacheOlvidar("marcadores-riesgo"); return r; }
  async function sacarRiesgo(id){ const r=await rpc("res.partner","message_post",[[id]],{body:"✅ "+RIESGO_TAG+" salir",message_type:"comment"}); await cacheOlvidar("marcadores-riesgo"); return r; }
  /* BCRA (Central de Deudores) por CUIT → resumen + nivel ponderado por monto. */
  async function riesgoBCRA(cuit){
    const c=(cuit||"").replace(/\D/g,""); if(c.length!==11) return null;
    try{
      const r=await fetch("https://api.bcra.gob.ar/centraldedeudores/v1.0/Deudas/"+c,{headers:{Accept:"application/json"}});
      if(r.status===404) return {sinRegistros:true};
      if(!r.ok) throw new Error("BCRA "+r.status);
      const res=(await r.json()).results||{}; const per=(res.periodos&&res.periodos[0])||null;
      const ents=((per&&per.entidades)||[]).filter(e=>e.situacion>0||e.monto>0);
      let total=0,irreg=0,sitMax=0,jud=false;
      ents.forEach(e=>{ const m=(e.monto||0)*1000; total+=m; const s=e.situacion||0; if(s>sitMax)sitMax=s; if(s>=3)irreg+=m; if(e.procesoJud||e.situacionJuridica)jud=true; });
      // semáforo PONDERADO por monto (no por la peor situación puntual): rojo solo si lo
      // irregular pesa ≥10% del total o hay proceso judicial. Un gran deudor sano con una
      // deuda chica en sit.5 queda amarillo, no rojo (ver [[eyg-core-situacion-crediticia]]).
      const pct=total?irreg/total:0;
      const nivel=(jud||pct>=0.10)?"alto":(irreg>0)?"atencion":"ok";
      return {periodo:per&&per.periodo, total, irreg, sitMax, pct, jud, nivel, n:ents.length};
    }catch(e){ return {error:e.message}; }
  }

  /* ===== SITUACIÓN CREDITICIA (BCRA) — helpers compartidos + CACHE por CUIT =====
     Mismo semáforo que el módulo "Situación crediticia" (ponderado por monto). Se usa en el
     badge de la lista de contactos y en la ficha. CACHE compartida en ir.config_parameter
     `eyg.bcra` (mapa CUIT→resumen): el badge aparece al instante y no re-consulta a cada rato;
     se refresca si está viejo. "Ligada al contacto" = keyed por su CUIT (la ve comercial y líder). */
  const BCRA_URL="https://api.bcra.gob.ar/centraldedeudores/v1.0";
  const BCRA_KEY="eyg.bcra";
  async function bcraTraer(path){ const r=await fetch(BCRA_URL+path,{headers:{Accept:"application/json"}}); if(r.status===404) return null; if(!r.ok) throw new Error("BCRA "+r.status); return (await r.json()).results||null; }
  async function bcraFull(cuit){ const c=(cuit||"").replace(/\D/g,""); if(c.length!==11) return null;
    const [deudas,historicas,cheques]=await Promise.all([ bcraTraer("/Deudas/"+c), bcraTraer("/Deudas/Historicas/"+c).catch(()=>null), bcraTraer("/Deudas/ChequesRechazados/"+c).catch(()=>null) ]);
    return {deudas,historicas,cheques}; }
  function bcraClasificar(data){
    const {deudas,historicas,cheques}=data||{};
    const actual=(deudas&&deudas.periodos&&deudas.periodos[0])||(historicas&&historicas.periodos&&historicas.periodos[0])||null;
    const nombre=(deudas&&deudas.denominacion)||(historicas&&historicas.denominacion)||(cheques&&cheques.denominacion)||"";
    const peor=ents=>(ents||[]).reduce((m,e)=>(e.situacion>0&&e.situacion>m)?e.situacion:m,0);
    let chDet=[],chImpagos=0;
    if(cheques&&cheques.causales){ cheques.causales.forEach(x=>(x.entidades||[]).forEach(en=>(en.detalle||[]).forEach(d=>{ chDet.push({entidad:en.entidad||x.causal||"",...d}); if(!d.fechaPago) chImpagos++; }))); }
    const hayCheques=chDet.length>0;
    if(!actual && !cheques){ return {luz:"g",sin:true,est:"Sin registros",nombre,expli:"No figura con deuda en el sistema financiero ni cheques rechazados en el BCRA. Puede no tener productos bancarios.",deuda:0,irreg:0,pctIrreg:0,cheques:0,chImpagos:0,ws:0,ents:[],chDet:[],historicas:null,periodo:null}; }
    const ents=((actual&&actual.entidades)||[]).filter(e=>e.situacion>0||e.monto>0);
    const ws=peor(ents);
    const totalMiles=ents.reduce((a,e)=>a+(e.monto||0),0);
    const irregEnts=ents.filter(e=>e.situacion>=3);
    const irregMiles=irregEnts.reduce((a,e)=>a+(e.monto||0),0);
    const wsIrreg=peor(irregEnts);
    const pctIrreg=totalMiles>0?irregMiles/totalMiles:(irregEnts.length?1:0);
    const legalEnts=ents.filter(e=>e.procesoJud||e.situacionJuridica);
    const legalMaterial=legalEnts.some(e=> totalMiles>0 ? (e.monto/totalMiles)>=0.10 : true);
    let luz="g",est="Apto",expli="";
    if(chImpagos>0||pctIrreg>=0.10||legalMaterial){ luz="r"; est="Revisar con cuidado"; const mot=[]; if(pctIrreg>=0.10) mot.push("parte de su deuda está en situación "+wsIrreg); if(chImpagos>0) mot.push(chImpagos+" cheque"+(chImpagos>1?"s":"")+" impago"+(chImpagos>1?"s":"")); if(legalMaterial) mot.push("proceso judicial"); expli="Presenta "+mot.join(", ")+". Conviene revisar antes de otorgar beneficios de pago (ej. cheque a 120 días)."; }
    else if(irregMiles>0||ws===2||hayCheques||legalEnts.length){ luz="y"; est="Con reparos"; expli="Mayormente en orden, con alguna marca menor. Se puede avanzar con criterio."; }
    else { luz="g"; est="Apto"; expli=ents.length?"Toda su deuda en situación normal, sin cheques rechazados. Buen perfil para beneficios de pago.":"Sin irregularidades en el BCRA."; }
    return {luz,sin:false,est,nombre,expli,deuda:totalMiles*1000,irreg:irregMiles*1000,pctIrreg,cheques:chDet.length,chImpagos,ws,wsIrreg,hayCheques,ents,chDet,historicas,periodo:actual&&actual.periodo};
  }
  /* Resumen LITE para badge/cache (2 endpoints: Deudas + Cheques). */
  async function bcraResumen(cuit){ const c=(cuit||"").replace(/\D/g,""); if(c.length!==11) return null;
    try{ const [deudas,cheques]=await Promise.all([ bcraTraer("/Deudas/"+c), bcraTraer("/Deudas/ChequesRechazados/"+c).catch(()=>null) ]);
      const s=bcraClasificar({deudas,historicas:null,cheques});
      return {luz:s.luz,sin:s.sin,est:s.est,deuda:Math.round(s.deuda),irreg:Math.round(s.irreg),cheques:s.cheques,chImpagos:s.chImpagos,ws:s.ws,nombre:s.nombre};
    }catch(e){ return {error:e.message}; }
  }
  async function bcraCacheLeer(){ try{ return JSON.parse(await rpc("ir.config_parameter","get_param",[BCRA_KEY])||"{}")||{}; }catch(e){ return {}; } }
  async function bcraCacheMerge(obj){ if(!obj||!Object.keys(obj).length) return; try{ const cur=await bcraCacheLeer(); Object.assign(cur,obj); await rpc("ir.config_parameter","set_param",[BCRA_KEY,JSON.stringify(cur)]); }catch(e){} }
  function bcraStyles(){ if(typeof document==="undefined"||document.getElementById("eyg-bcra-css")) return; const s=document.createElement("style"); s.id="eyg-bcra-css"; s.textContent=".eyg-bcra{display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:800;padding:2px 8px;border-radius:20px;white-space:nowrap}.eyg-bcra .pt{width:7px;height:7px;border-radius:50%;background:currentColor}.eyg-bcra.g{background:#E4F5E9;color:#1E7D46}.eyg-bcra.y{background:#FBF0DA;color:#9A6B12}.eyg-bcra.r{background:#FBE4E3;color:#B0322F}.eyg-bcra.load{background:#eef3f2;color:#8A9A97}"; document.head.appendChild(s); }
  /* Badge para la lista: r=undefined → "consultando"; r.error → nada. */
  function badgeBCRA(r){ bcraStyles(); if(r===null) return ""; if(!r) return '<span class="eyg-bcra load" title="Consultando situación crediticia (BCRA)…"><span class="pt"></span>crédito…</span>'; if(r.error) return ""; const luz=r.luz||"g"; const t=r.sin?"Apto · sin deuda":(luz==="g"?"Apto":luz==="y"?"Con reparos":"Revisar"); return `<span class="eyg-bcra ${luz}" title="Situación crediticia BCRA: ${esc(r.est||t)}${r.chImpagos?(' · '+r.chImpagos+' cheque(s) impago(s)'):''}"><span class="pt"></span>${t}</span>`; }

  /* ===== VEREDICTO DE CRÉDITO (para el comercial) =====
     Cruza TODAS las fuentes (como la evaluación de Cobranzas): externo (BCRA: situación,
     cheques, judicial) + interno (historial de pago con EyG: vencido, mora, incobrable/marca).
     Devuelve UN resultado simple (sin desglose): apto · reparos · consultar · noapto. Aplica a
     CUALQUIER beneficio (plazos de pago, cheque, etc.). El umbral para "consultar con Cobranzas"
     es CONFIGURABLE en ir.config_parameter `eyg.credito` (moraConsultar/moraNoApto/vencidoMin):
     Cobranzas ajusta desde dónde debe intervenir, porque es quien define tras una evaluación
     más profunda. El comercial solo ve el veredicto; el detalle vive en el módulo de Cobranzas. */
  const CRED_KEY="eyg.credito";
  let _credCfg=null;
  async function creditoConfig(force){ if(_credCfg && !force) return _credCfg; let o={}; try{ o=JSON.parse(await rpc("ir.config_parameter","get_param",[CRED_KEY])||"{}")||{}; }catch(e){} _credCfg=Object.assign({moraConsultar:30, moraNoApto:90, vencidoMin:1000}, o); return _credCfg; }
  const CRED_NIV={
    apto:     {luz:"g", chip:"Apto",       titulo:"Apto",                    sub:"Apto para otorgar beneficios de pago (plazos, cheques, etc.)."},
    reparos:  {luz:"y", chip:"Con reparos", titulo:"Apto con reparos",        sub:"Podés otorgar beneficios de pago, con criterio."},
    consultar:{luz:"o", chip:"Consultar",  titulo:"Consultar con Cobranzas", sub:"Antes de otorgar un beneficio de pago (plazo, cheque), consultá con Cobranzas."},
    noapto:   {luz:"r", chip:"No apto",     titulo:"No apto",                 sub:"No conviene otorgar beneficios de pago (plazos, cheques) por ahora."},
  };
  function _cred(nivel,mot){ const m=CRED_NIV[nivel]; return {nivel, luz:m.luz, titulo:m.titulo, sub:m.sub, motivo:(mot||[]).join(" · ")}; }
  /* interno = fila de riesgoCartera(): {nivel:'ok'|'atencion'|'alto', vencido, mora, bovIncobrable, manual}. */
  function evalCredito(bcra, interno, cfg){
    cfg=cfg||_credCfg||{moraConsultar:30, moraNoApto:90, vencidoMin:1000};
    const iv=interno||{}, mora=iv.mora||0, venc=iv.vencido||0, vmin=cfg.vencidoMin||1000;
    const incob=!!(iv.bovIncobrable||iv.manual);
    const b=bcra||{}, chImp=(b.chImpagos||0)>0, bR=b.luz==="r", bY=b.luz==="y";
    // No apto — señales fuertes
    if(incob) return _cred("noapto",[iv.manual?"marcado con problemas de pago":"marcado incobrable en Cobranzas"]);
    if(chImp) return _cred("noapto",["cheques rechazados sin pagar"]);
    if(venc>vmin && mora>=cfg.moraNoApto) return _cred("noapto",["deuda muy atrasada con EyG"]);
    // Consultar con Cobranzas — señales medias (umbral configurable)
    const mc=[];
    if(bR) mc.push("situación irregular en el sistema financiero");
    if(venc>vmin && mora>=cfg.moraConsultar) mc.push("registra atrasos de pago con EyG");
    if(mc.length) return _cred("consultar",mc);
    // Apto con reparos — marcas menores
    const mr=[];
    if(bY) mr.push("alguna marca menor en el BCRA");
    if(venc>vmin && mora>0) mr.push("atraso leve de pago");
    if(mr.length) return _cred("reparos",mr);
    // Apto
    return _cred("apto",[]);
  }
  function credStyles(){ if(typeof document==="undefined"||document.getElementById("eyg-cred-css")) return; const s=document.createElement("style"); s.id="eyg-cred-css"; s.textContent=".eyg-cred{display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:800;padding:2px 9px;border-radius:20px;white-space:nowrap}.eyg-cred .pt{width:7px;height:7px;border-radius:50%;background:currentColor}.eyg-cred.g{background:#E4F5E9;color:#1E7D46}.eyg-cred.y{background:#FBF0DA;color:#9A6B12}.eyg-cred.o{background:#FBE3D4;color:#B45816}.eyg-cred.r{background:#FBE4E3;color:#B0322F}.eyg-cred.load{background:#eef3f2;color:#8A9A97}"+
    ".eyg-credleg{display:flex;flex-direction:column;gap:7px;background:#F4F8F7;border:1px solid #DCE8E6;border-radius:10px;padding:11px 13px}.eyg-credleg .cl-row{display:flex;gap:9px;align-items:flex-start;font-size:12px;color:#3a4a47;line-height:1.35}.eyg-credleg .cl-dot{width:11px;height:11px;border-radius:50%;flex:none;margin-top:2px}.eyg-credleg .cl-dot.g{background:#1E7D46}.eyg-credleg .cl-dot.y{background:#B7791F}.eyg-credleg .cl-dot.o{background:#C4602A}.eyg-credleg .cl-dot.r{background:#B0322F}.eyg-credleg b{color:#0E1F1D}"; document.head.appendChild(s); }
  function badgeCredito(v){ credStyles(); if(!v) return ""; if(v.loading) return '<span class="eyg-cred load" title="Evaluando…"><span class="pt"></span>evaluando…</span>'; return `<span class="eyg-cred ${v.luz}" title="Evaluación para beneficios: ${esc(v.titulo)}${v.motivo?(' — '+esc(v.motivo)):''}"><span class="pt"></span>${esc(v.titulo)}</span>`; }
  /* Leyenda de los 4 niveles (qué significa cada uno). Reutilizable en cualquier módulo. */
  function credLeyendaHTML(){ credStyles(); return '<div class="eyg-credleg">'+["apto","reparos","consultar","noapto"].map(k=>{const m=CRED_NIV[k]; return `<div class="cl-row"><span class="cl-dot ${m.luz}"></span><div><b>${esc(m.titulo)}</b> — ${esc(m.sub)}</div></div>`;}).join("")+'</div>'; }

  /* ===== RUBRO DEL CLIENTE · UNA SOLA DEFINICIÓN PARA TODO EL CORE =====
     El rubro vive en el campo "Rubro" de la ficha de Odoo (uno solo por cliente).

     POR QUÉ ESTÁ ACÁ: hasta el 15/9/2026 convivían DOS sistemas. El panel del
     comercial, el del líder y el tablero escribían ETIQUETAS (res.partner.category);
     cobranzas y contactos leían el CAMPO. Un cliente cargado desde el panel no
     aparecía con rubro en cobranzas, y cada módulo tenía su propia lista copiada.
     Ahora se ESCRIBE sólo el campo y la lista vive acá: si hay que agregar o
     cambiar un rubro, se toca este bloque y lo heredan todos los módulos.

     SON SEIS (más "Personal", que es interno). Estuvieron partidos en nueve unos
     días —sanatorios separados de centros, obras sociales aparte— y se volvió
     atrás por pedido de Dirección: la distinción no se podía aplicar igual dos
     veces y hacía ilegible el tablero. Lo que de verdad explica la rentabilidad
     no es el cartel de la puerta sino el PLAZO de pago, y ese dato ya está
     cargado en todos los clientes: el corte por plazo vive en el módulo de
     Rentabilidad, no acá. Ver [[eyg-rentabilidad-rubros]].

     RESPALDO MIENTRAS SE CATALOGA: las etiquetas viejas NO se borran; `rubroDe`
     las sigue LEYENDO cuando el campo está vacío, así ninguna ficha que hoy
     muestra rubro aparece de golpe en blanco.

     ALIAS: los valores de la etapa de nueve rubros se traducen solos al que
     corresponde. Si quedó alguna ficha sin migrar, se sigue viendo bien. */
  /* ============================================================
     NOMBRE DE FANTASÍA  (campo de Odoo, lo escribe el gestor de contactos)
     El contacto se llama por el TITULAR del CUIT ("Belmonte, Gabriela Maria")
     y el cartel del local vive acá ("Fcia. Grandoli"). Si el buscador no lo
     mira, el comercial escribe "Grandoli" y no encuentra a su propia clienta.
     Por eso todo buscador de clientes del Core pasa por acá.
     ============================================================ */
  const FANT = "x_studio_nombre_de_fantasia";
  const fantasia = c => { const v = c && c[FANT]; return (typeof v === "string" && v.trim()) ? v.trim() : ""; };
  /* ===== El cartel, por rubro =====
     Una farmacia se anota "Fcia. Grandoli" y una distribuidora
     "Distr. del Litoral". Los rubros que no tienen una abreviatura clara
     (instituciones, SAMCO) van sin prefijo: el cartel solo. */
  const CARTEL_PREF = {
    FARMACIAS:      {ab:"Fcia.",  ej:"Ej: Fcia. Grandoli",       otras:["farmacia","farmacias","fcia","fcias","fcia:"]},
    DISTRIBUIDORAS: {ab:"Distr.", ej:"Ej: Distr. del Litoral",   otras:["distribuidora","distribuidoras","distr","distrib","dist"]},
  };
  const cartelPref    = r => CARTEL_PREF[String(r||"").toUpperCase()] || null;
  const cartelPrefijo = r => { const p=cartelPref(r); return p ? p.ab : ""; };
  const cartelEjemplo = r => { const p=cartelPref(r); return p ? p.ej : "Ej: el nombre del cartel"; };
  /* Deja el texto como lo escribieron y solo arregla el prefijo: saca la
     palabra generica del principio ("FARMACIA", "Fcia", "Distribuidora") y
     pone la abreviatura. No toca el resto, para no convertir
     "Fcia. del Centro" en "Fcia. Del Centro". */
  /* Título para el cartel: las partículas van en minúscula salvo al principio
     ("Fcia. de los Ángeles"). */
  const CARTEL_PART = ["de","del","la","las","los","y","e"];
  const CARTEL_PART0 = ["de","del"];   // las únicas que van en minúscula al principio
  const cartelTitulo = t => String(t||"").split(" ").filter(Boolean).map((w,i)=>{
    const b=w.toLowerCase(), n=_normNom(b);
    if(i===0 ? CARTEL_PART0.includes(n) : CARTEL_PART.includes(n)) return b;
    return b.charAt(0).toUpperCase()+b.slice(1);
  }).join(" ");
  function cartelNorm(txt, rubro){
    let t = String(txt==null?"":txt).replace(/\s+/g," ").trim();
    if(!t) return "";
    const p = cartelPref(rubro);
    if(!p) return t;
    /* Se saca cualquier palabra genérica conocida, no sólo la del rubro de
       ahora: si la ficha pasa de farmacia a distribuidora, "Fcia. Grandoli"
       tiene que quedar "Distr. Grandoli" y no "Distr. Fcia. Grandoli". */
    const genericas = Object.values(CARTEL_PREF)
      .reduce((a,x)=>a.concat(x.otras, _normNom(x.ab).replace(/[.:]+$/,"")), []);
    const primera = _normNom(t.split(" ")[0].replace(/[.:]+$/,""));
    if(genericas.includes(primera)) t = t.split(" ").slice(1).join(" ").replace(/^[\s.:-]+/,"").trim();
    if(t && (t===t.toUpperCase() || t===t.toLowerCase())) t = cartelTitulo(t);
    return t ? p.ab+" "+t : "";
  }

  /* Texto donde se busca: nombre + cartel + CUIT + localidad, todo sin acentos. */
  const buscaTxt = c => _normNom([(c&&c.name)||"", fantasia(c), (c&&c.vat)||"", (c&&c.city)||""].join(" "));
  /* Cada palabra tipeada tiene que aparecer en alguna parte, en cualquier orden:
     "grandoli", "fcia grandoli" y "belmonte grandoli" encuentran la misma ficha. */
  function buscaOk(c, q, extra){
    const t=_normNom(q); if(!t) return true;
    const h=buscaTxt(c)+(extra?" "+_normNom(extra):"");
    return t.split(" ").every(w => h.includes(w));
  }
  /* Para buscar del lado de Odoo, cuando la lista no está cargada en memoria. */
  const domBusca = q => ["|","|",["name","ilike",q],[FANT,"ilike",q],["vat","ilike",q]];
  /* Chip para mostrar el cartel al lado del nombre del titular. */
  /* ===== Teléfonos: celular (WhatsApp) y fijo =====
     WhatsApp manda los celulares como +54 9 <área> <número>, y Odoo compara ese
     número contra phone_sanitized, que toma el campo CELULAR (mobile) antes que el
     fijo (phone). Hasta el 13/11/2026 el Core guardaba todo en phone, sin el 9, y
     vaciaba mobile: cada vez que un cliente escribía, Odoo no lo reconocía y le
     creaba una ficha fantasma (había 160). La regla ahora es una sola, para todas
     las pantallas: el celular va en mobile y con el 9; el fijo va en phone. */
  const _telDig = raw => { let d=String(raw==null?"":raw).replace(/\D/g,"");
    if(d.startsWith("0054")) d=d.slice(4); else if(d.startsWith("54")) d=d.slice(2);
    return d; };
  /* área y número: 11 es Buenos Aires (2 dígitos); con 11 dígitos el área es de
     4; si no, de 3. Es la misma partición que se venía usando: sólo cambia cómo
     se ve, no los dígitos, que es lo que Odoo compara. */
  function _telArmar(d){
    let area, local;
    if(d.startsWith("11")){ area="11"; local=d.slice(2); }
    else if(d.length===11){ area=d.slice(0,4); local=d.slice(4); }
    else { area=d.slice(0,3); local=d.slice(3); }
    const ls = local.length>=8 ? local.slice(0,4)+"-"+local.slice(4) : local.slice(0,3)+"-"+local.slice(3);
    return area+" "+ls;
  }
  /* Celular: "" si está vacío, null si no es un celular argentino (no llega a
     área + número = 10 dígitos), o "+54 9 341 503-3943". Acepta como lo escriban:
     con 0, con 15, con +54 9. */
  function telCel(raw){
    let d=_telDig(raw); if(!d) return "";
    if(d.length===11 && d[0]==="9") d=d.slice(1);                       // el 9 internacional
    d=d.replace(/^0/,"");                                                // el 0 de larga distancia
    if(d.length===12) d=d.replace(/^(\d{2,4})15(\d{6,8})$/,"$1$2");     // el 15 local
    if(d.length!==10) return null;
    return "+54 9 "+_telArmar(d);
  }
  /* Fijo: igual que el formato de siempre (+54 341 491-0559). */
  function telFijo(raw){
    let d=_telDig(raw); if(!d) return "";
    d=d.replace(/^0/,"");
    if(d.length>10) d=d.replace(/^(\d{2,4})15(\d{6,8})$/,"$1$2");
    if(d.length<8) return String(raw).trim();
    if(d.length===10 || d.length===11) return "+54 "+_telArmar(d);
    return "+54 "+d;
  }
  /* Para MOSTRAR cualquier número guardado: si es un celular con el 9 lo muestra
     como celular; si no, como fijo. Antes, un celular bien guardado se veía
     como "+54 9341 503-3943". */
  function telVer(raw){
    const d=_telDig(raw);
    if(d.length===11 && d[0]==="9") return "+54 9 "+_telArmar(d.slice(1));
    return telFijo(raw);
  }
  function telStyles(){ if(typeof document==="undefined"||document.getElementById("eyg-tel-css")) return;
    const s=document.createElement("style"); s.id="eyg-tel-css";
    s.textContent=".tel-mover{font:inherit;font-size:12px;font-weight:600;border:1px solid currentColor;background:transparent;color:inherit;border-radius:5px;padding:1px 7px;margin-left:4px;cursor:pointer}"
      +".tel-mal{color:#B4432E;font-weight:600}";
    document.head.appendChild(s); }
  /* Los dos campos, iguales en todas las pantallas. `p` es el prefijo de los ids:
     p_cel (celular) y p_phone (fijo). `o.falta` marca que la ficha no tiene
     ningún teléfono. */
  function telCampos(p, c, o){
    o=o||{}; telStyles();
    const cel=(c&&c.mobile)||"", fijo=(c&&c.phone)||"";
    const falta=o.falta?' <span class="miss">falta</span>':'';
    return '<div class="fld"><label for="'+p+'_cel">Celular / WhatsApp'+falta+'</label>'
      +'<input id="'+p+'_cel" value="'+esc(cel)+'" oninput="EYG.telPrev(\''+p+'\')" placeholder="341 155033943" inputmode="tel" autocomplete="off">'
      +'<div class="hint">Con código de área. Se guarda con el 9 adelante, que es como WhatsApp reconoce al cliente.</div>'
      +'<div class="prev" id="'+p+'_cel_prev"></div></div>'
      +'<div class="fld"><label for="'+p+'_phone">Teléfono fijo</label>'
      +'<input id="'+p+'_phone" value="'+esc(fijo)+'" oninput="EYG.telPrev(\''+p+'\')" placeholder="0341 4910559" inputmode="tel" autocomplete="off">'
      +'<div class="prev" id="'+p+'_phone_prev"></div></div>';
  }
  /* Muestra cómo va a quedar cada número. Si la ficha tiene un número sólo como
     fijo y el celular vacío, ofrece pasarlo: casi siempre es el celular que se
     guardó mal antes de este cambio. */
  function telPrev(p){
    if(typeof document==="undefined") return;
    const ci=document.getElementById(p+"_cel"), fi=document.getElementById(p+"_phone");
    const cp=document.getElementById(p+"_cel_prev"), fp=document.getElementById(p+"_phone_prev");
    if(ci && cp){ const v=ci.value.trim(), r=telCel(v); cp.textContent=""; cp.className="prev"+(r===null?" tel-mal":"");
      if(v) cp.textContent = r===null ? "Le falta el código de área o sobran números: tienen que ser 10 dígitos." : "Se guardará: "+r; }
    if(fi && fp){ const v=fi.value.trim(); fp.textContent="";
      if(v){ fp.appendChild(document.createTextNode("Se guardará: "+telFijo(v)));
        if(ci && !ci.value.trim()){
          const b=document.createElement("button"); b.type="button"; b.className="tel-mover";
          b.textContent="Es celular: pasarlo arriba";
          b.addEventListener("click",()=>{ ci.value=fi.value; fi.value=""; telPrev(p); ci.focus(); });
          fp.appendChild(document.createTextNode(" ")); fp.appendChild(b); } } }
  }
  /* Lee los dos campos para guardar. Sólo devuelve las claves de los campos que
     existen en la pantalla: si una no muestra el celular, no lo borra. */
  function telLeer(p){
    if(typeof document==="undefined") return {ok:true, vals:{}};
    const ci=document.getElementById(p+"_cel"), fi=document.getElementById(p+"_phone");
    const vals={};
    if(ci){ const v=ci.value.trim(), r=telCel(v);
      if(v && r===null) return {ok:false, msg:"Revisá el celular: va con código de área y número, 10 dígitos (por ejemplo 341 155033943)."};
      vals.mobile=r||false; }
    if(fi){ const v=fi.value.trim(); vals.phone=v?telFijo(v):false; }
    return {ok:true, vals};
  }
  /* ===== Antes de crear un contacto: ¿ya está cargado? =====
     13/11/2026: aparecieron farmacias cargadas DOS veces desde el Panel Comercial
     (Cerino, Di Mauro, Lagreca, Libardi, Luraschi). La ficha nueva se creaba sin mirar
     y, un minuto después, se le daba el acceso al portal: las compras, la deuda y el
     WhatsApp del cliente quedaban partidos en dos fichas. Se escapaban porque el CUIT
     estaba escrito distinto (con o sin guiones, o el DNI en lugar del CUIT) y nadie
     miraba el teléfono. parecidos() busca por:
       · CUIT o DNI: compara los 8 dígitos del documento, se escriba como se escriba;
       · teléfono: los últimos 8 dígitos, en el fijo o en el celular (phone_mobile_search
         de Odoo, que no mira guiones ni espacios);
       · correo;
       · nombre o cartel en la misma localidad.
     Dos CUIT completos sólo coinciden si son iguales; el DNI se compara contra el
     documento del medio del CUIT (así se encuentra al que lo cargó con DNI).
     Sólo fichas principales (no contactos hijos ni direcciones), también archivadas.
     Si la búsqueda falla, devuelve [] : nunca frena el alta. */
  const _parDni = v => { const d=String(v||"").replace(/\D/g,""); if(d.length===11) return d.slice(2,10); if(d.length>=7&&d.length<=8) return d.padStart(8,"0"); return ""; };
  const _parN = s => String(s||"").normalize("NFD").replace(/[̀-ͯ]/g,"").toLowerCase();
  const _PAR_GEN = new Set(["farmacia","fcia","frmacia","farm","drogueria","distr","distribuidora","sanatorio","clinica","veterinaria","perfumeria","sociedad","responsabilidad","limitada","contacto"]);
  function _parClave(s){ return _parN(s).replace(/[^a-z0-9ñ ]+/g," ").split(/\s+/).filter(w=>w.length>=4&&!_PAR_GEN.has(w)).sort((a,b)=>b.length-a.length)[0]||""; }
  async function parecidos(d){
    d=d||{}; const ex=new Set((d.excluir||[]).map(Number));
    const K={fields:["id","name","city","street","user_id","active","vat","sale_order_count","x_studio_nombre_de_fantasia"],limit:12,context:{lang:"es_AR",active_test:false}};
    const base=[["parent_id","=",false]], q=[];
    const dni=_parDni(d.vat);
    if(dni){ const pl=dni.replace(/^0+/,""), pun=pl.replace(/\B(?=(\d{3})+(?!\d))/g,".");
      q.push(["mismo CUIT o DNI", ["|",["vat","ilike",pl],["vat","ilike",pun]], x=>{ const v1=String(d.vat||"").replace(/\D/g,""), v2=String(x.vat||"").replace(/\D/g,""); return (v1.length===11&&v2.length===11) ? v1===v2 : _parDni(x.vat)===dni; }]); }
    [d.mobile,d.phone].map(t=>String(t||"").replace(/\D/g,"").slice(-8)).filter((t,i,a)=>t.length===8&&a.indexOf(t)===i)
      .forEach(t=>q.push(["mismo teléfono", [["phone_mobile_search","ilike",t]], null]));
    const mail=String(d.email||"").trim(); if(/@/.test(mail)) q.push(["mismo correo", [["email","=ilike",mail]], null]);
    const cl=_parClave(d.fant)||_parClave(d.name);
    const ci=_parN(d.city).replace(/[^a-z ]+/g," ").split(/\s+/).sort((a,b)=>b.length-a.length)[0]||"";
    if(cl && ci.length>=3){ const w=cl.replace(/[aeiou]/g,"_"), wc=ci.replace(/[aeiou]/g,"_");
      q.push(["mismo nombre y localidad", ["|",["name","ilike",w],["x_studio_nombre_de_fantasia","ilike",w],["city","ilike",wc]], null]); }
    if(!q.length) return [];
    const res=await Promise.all(q.map(([m,dom,ok])=>rpc("res.partner","search_read",[base.concat(dom)],K)
      .then(r=>(r||[]).filter(x=>!ok||ok(x)).map(x=>[m,x])).catch(()=>[])));
    const por={};
    res.flat().forEach(([m,x])=>{ if(ex.has(x.id)) return; const o=por[x.id]||(por[x.id]=Object.assign({},x,{motivos:[]})); if(!o.motivos.includes(m)) o.motivos.push(m); });
    const peso=x=>x.motivos.reduce((s,m)=>s+(m==="mismo CUIT o DNI"?4:m==="mismo nombre y localidad"?1:2),0);
    return Object.values(por).sort((a,b)=>peso(b)-peso(a)).slice(0,10);
  }
  function _parStyles(){ if(typeof document==="undefined"||document.getElementById("eyg-par-css")) return; const s=document.createElement("style"); s.id="eyg-par-css";
    s.textContent=".eyg-par-scrim{position:fixed;inset:0;z-index:100000;background:rgba(15,30,28,.45);display:flex;align-items:center;justify-content:center;padding:16px}"
      +".eyg-par{background:#fff;border-radius:14px;max-width:520px;width:100%;max-height:88vh;overflow:auto;padding:18px 18px 14px;box-shadow:0 18px 50px rgba(0,0,0,.25);font-family:inherit;color:#173C39}"
      +".eyg-par h3{margin:0 0 6px;font-size:17px;color:#8A2E2B}.eyg-par p{margin:0 0 12px;font-size:13.5px;line-height:1.45}"
      +".eyg-par-it{border:1px solid #DCE4DE;border-radius:10px;padding:10px 12px;margin-bottom:8px}.eyg-par-it .n{font-weight:800;font-size:14px}"
      +".eyg-par-it .m{font-size:12.5px;color:#5b6b68;margin-top:2px}.eyg-par-it .c{margin-top:6px;display:flex;flex-wrap:wrap;gap:5px}"
      +".eyg-par-it .c span{background:#FBE4E3;color:#8A2E2B;border-radius:20px;padding:1px 8px;font-size:11px;font-weight:700}.eyg-par-it .t{background:#EEF1F0;color:#5b6b68;border-radius:20px;padding:1px 7px;font-size:10.5px;font-weight:700}"
      +".eyg-par-it .h{font-size:12px;color:#9a6a0b;margin-top:6px}.eyg-par-it button{margin-top:8px;border:0;border-radius:8px;padding:7px 12px;background:#E2F1EF;color:#047a75;font-weight:800;cursor:pointer;font-family:inherit}"
      +".eyg-par-pie{display:flex;gap:8px;margin-top:12px}.eyg-par-pie button{flex:1;border:0;border-radius:9px;padding:11px 10px;font-weight:800;cursor:pointer;font-family:inherit;background:#EEF1F0;color:#5b6b68}"
      +".eyg-par-pie button.otro{background:#FBE4E3;color:#B0322F}";
    document.head.appendChild(s); }
  /* Muestra lo que encontró parecidos() y espera la decisión. Devuelve true sólo si la
     persona confirma que es OTRO negocio; con "Abrir esta ficha" o "Cancelar", false.
     o = { abrir(id), puedeAbrir(x) → bool, miUid } */
  function avisoParecidos(lista, o){
    o=o||{};
    return new Promise(res=>{
      _parStyles();
      const fuerte=lista.some(x=>x.motivos.includes("mismo CUIT o DNI"));
      const item=x=>{ const abre=!!o.abrir&&(!o.puedeAbrir||o.puedeAbrir(x)), ajena=!abre&&o.miUid&&x.user_id&&x.user_id[0]!==o.miUid;
        return '<div class="eyg-par-it"><div class="n">'+esc(x.name)+(x.active?'':' <span class="t">archivada</span>')+'</div>'
          +'<div class="m">'+esc([x.city,x.street].filter(Boolean).join(" · ")||"sin dirección")+' · '+(x.user_id?'de '+esc(x.user_id[1]):'sin comercial')+' · '+(x.sale_order_count?'<b>compró</b> ('+x.sale_order_count+' pedido'+(x.sale_order_count>1?'s':'')+')':'nunca compró')+'</div>'
          +'<div class="c">'+x.motivos.map(m=>'<span>'+esc(m)+'</span>').join("")+'</div>'
          +(abre?'<button type="button" data-abrir="'+x.id+'">Abrir esta ficha</button>':ajena?'<div class="h">Es de otra cartera: pedí que te la pasen, no la cargues de nuevo.</div>':'')
          +'</div>'; };
      const w=document.createElement("div"); w.className="eyg-par-scrim";
      w.innerHTML='<div class="eyg-par" role="dialog" aria-modal="true"><h3>⚠ Puede estar ya cargado</h3>'
        +'<p>Encontré '+lista.length+(lista.length>1?' fichas parecidas':' ficha parecida')+'. Si es el mismo cliente, <b>no lo crees de nuevo</b>: con dos fichas se parten las compras, la deuda, el acceso al portal y el WhatsApp.</p>'
        +lista.map(item).join("")
        +'<div class="eyg-par-pie"><button type="button" data-r="0">Cancelar</button><button type="button" data-r="1" class="otro">'+(fuerte?'Es otro local (mismo CUIT): crear igual':'Es otro negocio: crear igual')+'</button></div></div>';
      const fin=v=>{ w.remove(); res(v); };
      w.addEventListener("click",e=>{ const b=e.target.closest("button");
        if(!b){ if(e.target===w) fin(false); return; }
        if(b.dataset.abrir){ fin(false); try{ o.abrir(Number(b.dataset.abrir)); }catch(_){} return; }
        fin(b.dataset.r==="1"); });
      document.body.appendChild(w);
    });
  }
  /* Constancia en la ficha nueva cuando se creó igual, para poder revisarlo después. */
  async function parecidosNota(id, lista, quien){
    if(!id||!(lista||[]).length) return;
    try{ await rpc("res.partner","message_post",[[id]],{message_type:"comment",subtype_xmlid:"mail.mt_note",
      body:"⚠ Se creó aunque se parecía a "+lista.map(x=>"["+x.id+"] "+x.name+" ("+x.motivos.join(", ")+")").join("; ")+". Confirmó que es otro negocio: "+(quien||"—")}); }catch(_){}
  }
  function fantStyles(){ if(typeof document==="undefined"||document.getElementById("eyg-fant-css")) return; const s=document.createElement("style"); s.id="eyg-fant-css"; s.textContent=".eyg-fant{display:inline-block;margin-left:6px;padding:1px 8px;border-radius:20px;background:#E2F1EF;color:#048782;font-size:11px;font-weight:700;vertical-align:middle;white-space:nowrap;max-width:230px;overflow:hidden;text-overflow:ellipsis}"; document.head.appendChild(s); }
  function chipFant(c, nombreMostrado){
    const v = typeof c==="string" ? c : fantasia(c);
    if(!v) return "";
    /* Si el nombre que ya está en pantalla contiene el cartel, el chip repetiría
       la misma palabra en la misma línea. Pasa con todo contacto con el formato
       nuevo "Titular (Fcia. X)". */
    const n = (nombreMostrado!=null) ? nombreMostrado : ((c && typeof c==="object" && c.name) || "");
    if(n && _normNom(n).includes(_normNom(v))) return "";
    fantStyles();
    return '<span class="eyg-fant" title="Nombre de fantasía">'+esc(v)+'</span>';
  }

  const RUBRO_FIELD = "x_studio_selection_field_6ui_1j42g6fu9";
  const RUBROS = [
    {v:"FARMACIAS",      l:"Farmacias",      ab:"Farmacia",      ico:"💊", c:"#048782", bg:"#E2F1EF",
     desc:"Farmacias de mostrador."},
    {v:"INSTITUCIONES",  l:"Instituciones",  ab:"Institución",   ico:"🏥", c:"#1E5FA8", bg:"#E7F0FB",
     desc:"Sanatorios, clínicas, centros médicos, geriátricos, emergencias, obras sociales y mutuales: todo lo institucional privado."},
    {v:"SAMCO",          l:"SAMCO",          ab:"SAMCO",         ico:"🏛️", c:"#B0561F", bg:"#FBE8DC",
     desc:"SAMCO, comunas, municipios y hospitales públicos."},
    {v:"DISTRIBUIDORAS", l:"Distribuidoras", ab:"Distribuidora", ico:"📦", c:"#7A4DB8", bg:"#EEE7F8",
     desc:"Distribuidoras que nos compran para revender."},
    {v:"VETERINARIAS",   l:"Veterinarias",   ab:"Veterinaria",   ico:"🐾", c:"#1E7D46", bg:"#E4F5E9",
     desc:"Veterinarias y pet shops."},
    {v:"DROGUERIAS",     l:"Droguerías",     ab:"Droguería",     ico:"⚗️", c:"#B7791F", bg:"#FBF0DA",
     desc:"Otras droguerías: nos compran para revender a farmacias."},
    {v:"PERSONAL",       l:"Personal de la casa", ab:"Personal", ico:"👤", c:"#5F716E", bg:"#EEF1F0",
     desc:"Empleados de EyG y consumos internos. No es un rubro comercial."},
  ];
  const RUBROS_VIEJOS = [];   // ya no hay valores a retirar: los traduce RUBRO_ALIAS
  /* Valores de la etapa de nueve rubros → el rubro que les corresponde ahora. */
  const RUBRO_ALIAS = {
    "EMPRESAS DE SALUD":"INSTITUCIONES", "SANATORIOS Y CLINICAS":"INSTITUCIONES",
    "CENTROS DE SALUD":"INSTITUCIONES",  "OBRAS SOCIALES Y MUTUALES":"INSTITUCIONES",
    "SECTOR PUBLICO":"SAMCO",
  };
  const RUBRO_META = {}; RUBROS.forEach(r=>RUBRO_META[r.v]=r);
  /* Etiqueta vieja → rubro. Incluye ids de etiquetas que ya no existen en Odoo
     pero que pueden seguir colgadas de fichas viejas. */
  const TAG_RUBRO = {
    28:"FARMACIAS", 29:"FARMACIAS", 30:"FARMACIAS",
    8:"VETERINARIAS", 35:"VETERINARIAS",
    7:"DISTRIBUIDORAS", 34:"DISTRIBUIDORAS",
    62:"SAMCO",
    20:"INSTITUCIONES", 32:"INSTITUCIONES", 37:"INSTITUCIONES",
    31:"INSTITUCIONES", 33:"INSTITUCIONES", 36:"INSTITUCIONES",
  };
  const rubroNorm = v => (v ? (RUBRO_ALIAS[v] || v) : "");
  /* Rubro efectivo de una ficha: manda el campo; si está vacío, la etiqueta. */
  function rubroDe(p){
    if(!p) return "";
    if(p[RUBRO_FIELD]) return rubroNorm(p[RUBRO_FIELD]);
    for(const t of (p.category_id||[])) if(TAG_RUBRO[t]) return TAG_RUBRO[t];
    return "";
  }
  /* <option>s del desplegable, con el valor actual siempre seleccionado. */
  function rubroOpts(sel, ph){
    sel = rubroNorm(sel||"");
    return `<option value="">${esc(ph||"— elegir rubro —")}</option>`+
      RUBROS.map(r=>`<option value="${esc(r.v)}"${sel===r.v?" selected":""}>${esc(r.l)}</option>`).join("");
  }
  function rubroStyles(){ if(typeof document==="undefined"||document.getElementById("eyg-rubro-css")) return;
    const s=document.createElement("style"); s.id="eyg-rubro-css";
    s.textContent=".eyg-rub{display:inline-flex;align-items:center;gap:4px;font-size:10.5px;font-weight:800;padding:2px 9px;border-radius:20px;white-space:nowrap}";
    document.head.appendChild(s); }
  function rubroBadge(r){
    rubroStyles();
    const m=RUBRO_META[rubroNorm(r)];
    if(!m) return '<span class="eyg-rub" style="background:#F3F5F4;color:#8A9A97" title="Todavía no se le puso rubro a este cliente.">Sin rubro</span>';
    return `<span class="eyg-rub" style="background:${m.bg};color:${m.c}" title="${esc(m.desc||m.l)}">${m.ico} ${esc(m.ab)}</span>`;
  }

  /* ===== CONTACTOS A CONQUISTAR (bolsillo del comercial) =====
     El líder asigna establecimientos del padrón oficial (módulo Contactos) a la carpeta de un
     comercial para que los trabaje y los convierta en clientes nuevos. Se guardan los DATOS del
     ítem (no el idx del padrón, que no existe fuera de Contactos) en ir.config_parameter
     `eyg.conquistar`: [{id, com(comercial_ref), nombre, tipo(0 farmacia/1 institución), loc, prov,
     dom, por(asignó), ts, partnerId(null hasta que el comercial lo crea)}]. El estado se DERIVA:
     sin partnerId=pendiente; con partnerId=creado; convertido cuando la ficha llega a 90% + mensaje
     inicial (lo evalúa el panel con los datos vivos del contacto). */
  const CONQ_KEY="eyg.conquistar";
  async function conquistarLeer(){ try{ return JSON.parse(await rpc("ir.config_parameter","get_param",[CONQ_KEY])||"[]")||[]; }catch(e){ return []; } }
  async function conquistarGuardar(arr){ return rpc("ir.config_parameter","set_param",[CONQ_KEY, JSON.stringify(arr||[])]); }
  const _cqKey=it=>((it.nombre||"")+"|"+(it.loc||"")).toLowerCase().replace(/\s+/g," ").trim();
  /* Asigna ítems a la carpeta de un comercial (por su nombre/ref). Evita duplicar el mismo
     establecimiento (nombre+localidad) en la misma carpeta si sigue pendiente. Devuelve cuántos entraron. */
  async function conquistarAsignar(items, comRef, por){
    const arr=await conquistarLeer();
    const yaKeys=new Set(arr.filter(x=>x&&x.com===comRef&&!x.partnerId).map(_cqKey));
    let n=0;
    (items||[]).forEach(it=>{ if(!it||!it.nombre) return; const k=_cqKey(it); if(yaKeys.has(k)) return; yaKeys.add(k);
      arr.push({ id:"cq_"+Date.now().toString(36)+"_"+Math.random().toString(36).slice(2,7), com:comRef, nombre:it.nombre, tipo:it.tipo||0, loc:it.loc||"", prov:it.prov||"", dom:it.dom||"", por:por||"", ts:new Date().toISOString(), partnerId:null }); n++; });
    if(n) await conquistarGuardar(arr); return n;
  }
  function conquistarDeComercial(arr, comRef){ return (arr||[]).filter(x=>x && x.com===comRef); }
  async function conquistarSetPartner(id, partnerId){ const arr=await conquistarLeer(); const it=arr.find(x=>x&&x.id===id); if(it){ it.partnerId=partnerId; await conquistarGuardar(arr); } return arr; }
  async function conquistarQuitar(id){ const arr=(await conquistarLeer()).filter(x=>x&&x.id!==id); await conquistarGuardar(arr); return arr; }
  /* Aplica campos a un item (ej. {descartado:{motivo,por,ts}} o {archivado:true}). RMW. */
  async function conquistarPatch(id, patch){ const arr=await conquistarLeer(); const it=arr.find(x=>x&&x.id===id); if(it){ Object.assign(it, patch||{}); await conquistarGuardar(arr); } return arr; }

  /* ===== PADRÓN OFICIAL DE SALUD (universo) — herramientas COMPARTIDAS =====
     El padrón (REFAR farmacias + REFES establecimientos, Ministerio de Salud) vive en
     `direccion/universo-salud.json`: {locs:[[localidad,provincia,lat,lon,…]],
     est:[[nombre, idxLocalidad, tipo(0 farmacia/1 institución), domicilio, lat, lon]]}.
     Trae ubicación exacta en 4.422 de 10.877; el resto se apoya en el centro de su localidad.
     Estas funciones estaban dentro del módulo Contactos; se subieron acá para que el mapa del
     comercial cruce EXACTAMENTE igual (si el criterio cambia, cambia en un solo lugar). */
  const PAD_SIGLAS=new Set(["SA","SRL","SAS","SH","SCS","SAMCO","OSPE","PAMI","IAPOS","IPS","ART","OSDE","CIC","CAPS","SIES","ACA","EPE","CEMAR","AMR","APROSS","IOMA","SAU","SACIF","SAIC","II","III","IV","VI","VII","VIII","IX"]);
  const PAD_ENLACES=new Set(["DE","DEL","LA","LAS","LOS","EL","Y","E","EN","A","AL","POR","PARA","CON"]);
  const PAD_TILDES={ANALISIS:"Análisis",CLINICO:"Clínico",CLINICA:"Clínica",CLINICOS:"Clínicos",CLINICAS:"Clínicas",MEDICO:"Médico",MEDICA:"Médica",MEDICOS:"Médicos",MEDICAS:"Médicas",ATENCION:"Atención",DIAGNOSTICO:"Diagnóstico",IMAGENES:"Imágenes",FARMACEUTICO:"Farmacéutico",FARMACEUTICA:"Farmacéutica",ASOCIACION:"Asociación",FUNDACION:"Fundación",FEDERACION:"Federación",PROTECCION:"Protección",ADMINISTRACION:"Administración",REHABILITACION:"Rehabilitación",INTERNACION:"Internación",NUTRICION:"Nutrición",CIRUGIA:"Cirugía",DIALISIS:"Diálisis",ONCOLOGIA:"Oncología",CARDIOLOGIA:"Cardiología",TRAUMATOLOGIA:"Traumatología",OFTALMOLOGIA:"Oftalmología",RADIOLOGIA:"Radiología",ODONTOLOGIA:"Odontología",PSICOLOGIA:"Psicología",GINECOLOGIA:"Ginecología",NEUROLOGIA:"Neurología",NEFROLOGIA:"Nefrología",UROLOGIA:"Urología",KINESIOLOGIA:"Kinesiología",PUBLICO:"Público",PUBLICA:"Pública",JOSE:"José",MARIA:"María",NICOLAS:"Nicolás",ANDRES:"Andrés",TOMAS:"Tomás",MARTIN:"Martín",RAMON:"Ramón",JULIAN:"Julián",ADRIAN:"Adrián",HECTOR:"Héctor",VICTOR:"Víctor",ANGEL:"Ángel",INES:"Inés",JESUS:"Jesús",BELEN:"Belén",GERMAN:"Germán",JOAQUIN:"Joaquín",SIMON:"Simón",CONCEPCION:"Concepción"};
  const padNorm = s => (s||"").toString().trim().toUpperCase().normalize("NFD").replace(/[̀-ͯ]/g,"").replace(/\s+/g," ");
  function padTitulo(s){ let t=(s||"").toString().replace(/\s+/g," ").trim(); if(!t) return "";
    return t.split(" ").map((w,i)=>{ const u=w.toUpperCase().replace(/[^A-ZÁÉÍÓÚÑ0-9]/g,"");
      if(PAD_SIGLAS.has(u)) return w.toUpperCase(); if(PAD_TILDES[u]) return PAD_TILDES[u];
      if(/^\d/.test(w)) return w; if(w.length<=1) return w.toUpperCase();
      const low=w.toLowerCase(); if(i>0&&PAD_ENLACES.has(u)) return low;
      return low.charAt(0).toUpperCase()+low.slice(1); }).join(" "); }
  const PAD_LOC_ALIAS={"ROSARIO SUD":"ROSARIO","ROSARIO NORTE":"ROSARIO","ROSARIOS":"ROSARIO","RSOARIO":"ROSARIO","BARRIO FISHERTON":"ROSARIO","BARRIO PARQUE":"ROSARIO","ROSARIO SANTA FE":"ROSARIO","V GOBERNADOR GALVEZ":"VILLA GOBERNADOR GALVEZ","CABA":"CIUDAD AUTONOMA DE BUENOS AIRES","CIUDAD DE BUENOS AIRES":"CIUDAD AUTONOMA DE BUENOS AIRES","BARRIO NUEVA CORDOBA":"CORDOBA","EMPALME":"EMPALME VILLA CONSTITUCION","SAN JERONIMO":"SAN JERONIMO SUD","VILLA CONSTITUC":"VILLA CONSTITUCION"};
  function padLocKey(city){ let loc=padNorm(city).replace(/\./g," ").split(",")[0].replace(/\s+/g," ").trim(); return PAD_LOC_ALIAS[loc]||loc; }
  const PAD_RUIDO=/\b(FARMACIA|FARMACIAS|FCIA|SRL|S R L|SA|S A|SAS|S A S|SH|S H|DE|DEL|LA|EL|LOS|LAS|Y|E|HIJOS|HNOS|HERMANOS|SOCIEDAD|ANONIMA|LTDA|LIMITADA|CIA)\b/g;
  const PAD_GENERICO=new Set(["PARQUE","CENTRO","NORTE","SUR","ESTE","OESTE","NUEVA","NUEVO","SAN","SANTA","CENTRAL","MODELO","ESPANOL","ESPANOLA","ITALIANO","ITALIANA","MUNICIPAL","PROVINCIAL","REGIONAL","GENERAL","MEDICA","MEDICO","SALUD","VIDA","CRUZ","PLAZA","MITRE","BELGRANO","SARMIENTO","MORENO","URQUIZA","ALBERDI","RIVADAVIA"]);
  const padClave = s => padNorm(s).replace(/[^A-Z0-9 ]/g," ").replace(PAD_RUIDO," ").replace(/\s+/g," ").trim();
  const padTk = s => s.split(" ").filter(x=>x.length>2);
  /* Mismo núcleo de nombre. Una sola palabra exige ≥4 letras y que no sea genérica: dentro de
     la MISMA localidad, un apellido corto igual (Amat, Vega, Azar…) sí es el mismo lugar. */
  function padCoincide(a,b){
    if(!a||!b) return false;
    const ta=padTk(a), tb=padTk(b); if(!ta.length||!tb.length) return false;
    if(a===b){ if(ta.length===1) return ta[0].length>=4 && !PAD_GENERICO.has(ta[0]); return true; }
    if(ta.length>=2 && tb.length>=2){ const A=new Set(ta),B=new Set(tb); let i=0; for(const x of A) if(B.has(x)) i++; if(i/(A.size+B.size-i)>=0.67) return true; }
    const corto=a.length<=b.length?a:b, largo=a.length<=b.length?b:a;
    if(corto.length>=8 && padTk(corto).length>=2 && largo.includes(corto)) return true;
    return false;
  }
  /* Dirección normalizada (número de puerta + palabras de la calle): reconoce el MISMO lugar
     aunque el padrón lo nombre distinto ("Farmacia Porta" vs "Farmacia Alejandra Porta"). */
  function padClaveDir(s){ if(!s) return null; const num=((""+s).match(/\d{2,}/)||[])[0]; if(!num) return null;
    const calle=padNorm(s).replace(/[^A-Z0-9 ]/g," ").split(" ").filter(w=>w.length>=4 && !/^\d+$/.test(w) && !["CALLE","AVDA","AVENIDA","BULEVAR","BOULEVARD"].includes(w));
    return {num, calle}; }
  function padCoincideDir(a,b){ if(!a||!b) return false; if(a.num!==b.num) return false; if(!a.calle.length||!b.calle.length) return false; return a.calle.some(t=>b.calle.includes(t)); }

  let _UNI=null, _uniProm=null;
  /* Trae el padrón una sola vez por sesión (≈1 MB) y lo deja cacheado en memoria. */
  function padCargar(){
    if(_UNI) return Promise.resolve(_UNI);
    if(!_uniProm) _uniProm=fetch(BASE+"direccion/universo-salud.json").then(r=>{ if(!r.ok) throw new Error("HTTP "+r.status); return r.json(); })
      .then(j=>{ _UNI=j; return j; }).catch(e=>{ _uniProm=null; throw e; });
    return _uniProm;
  }
  /* Cruza el padrón contra una lista de contactos nuestros. `get` dice de dónde sacar cada dato
     (para no atar esto a la forma de un módulo). Escribe el id del contacto en est[6] (0 = nadie)
     y devuelve {porEst:{idxEst:idContacto}, porContacto:{idContacto:idxEst}}. */
  function padCruzar(uni, contactos, get){
    if(!uni) return {porEst:{}, porContacto:{}};
    const g=Object.assign({nombre:c=>c.nombre, ciudad:c=>c.ciudad, prov:c=>c.prov, calle:c=>c.calle, id:c=>c.id}, get||{});
    const pos=new Map(); uni.locs.forEach((l,i)=>pos.set(padNorm(l[1])+"|"+padNorm(l[0]), i));
    const mios=new Map();
    (contactos||[]).forEach(c=>{ const loc=padLocKey(g.ciudad(c)); if(!loc) return;
      const i=pos.get(padNorm(g.prov(c))+"|"+loc); if(i===undefined) return;
      if(!mios.has(i)) mios.set(i,[]);
      mios.get(i).push({c, k:padClave(g.nombre(c)), dir:padClaveDir(g.calle(c))}); });
    const porEst={}, porContacto={};
    uni.est.forEach(e=>{ e[6]=0; });
    for(let idx=0; idx<uni.est.length; idx++){
      const e=uni.est[idx], cands=mios.get(e[1]); if(!cands) continue;
      const ke=padClave(e[0]), edir=padClaveDir(e[3]); if(!ke && !edir) continue;
      for(const cd of cands){
        if((ke&&padCoincide(cd.k,ke)) || padCoincideDir(cd.dir,edir)){
          const id=g.id(cd.c); e[6]=id; porEst[idx]=id; if(porContacto[id]===undefined) porContacto[id]=idx; break;
        }
      }
    }
    return {porEst, porContacto};
  }
  /* Punto en el mapa de un establecimiento: exacto si el padrón lo trae; si no, el centro de su
     localidad con un corrimiento chico y SIEMPRE IGUAL (para que no queden todos apilados). */
  function padPunto(uni, idx){
    const e=uni&&uni.est[idx]; if(!e) return null;
    if(e[4]&&e[5]) return {lat:e[4], lon:e[5], aprox:false};
    const L=uni.locs[e[1]]; if(!L||!L[2]) return null;
    const a=(idx*2654435761)%1000/1000, b=(idx*40503)%1000/1000;
    return {lat:L[2]+(a-0.5)*0.018, lon:L[3]+(b-0.5)*0.022, aprox:true};
  }

  /* ===== BASE DEL MAPA (los "tiles", el dibujo de las calles) =====
     OJO: CARTO (basemaps.cartocdn.com) dejó de ser gratis — desde 2026 devuelve los tiles con un
     cartel "API KEY REQUIRED" estampado encima. Se cambió por dos bases libres y sin clave:
       · "calles"  = OpenStreetMap. Trae TODOS los nombres de calle → es la que sirve para salir
                     a la calle y armar recorridos.
       · "oscuro"  = lienzo gris oscuro de Esri (+ una capa aparte con los nombres), para las
                     pantallas oscuras como el Tablero de dirección.
     Si alguna vez hay que cambiar de proveedor, se cambia SOLO acá. */
  function mapaBase(map, modo){
    if(modo==="oscuro"){
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Base/MapServer/tile/{z}/{y}/{x}",
        {attribution:'Esri · © OpenStreetMap', maxZoom:20, maxNativeZoom:16}).addTo(map);
      L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/Canvas/World_Dark_Gray_Reference/MapServer/tile/{z}/{y}/{x}",
        {maxZoom:20, maxNativeZoom:16, opacity:.9}).addTo(map);
      return map;
    }
    L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png",
      {attribution:'© OpenStreetMap', maxZoom:19, maxNativeZoom:19}).addTo(map);
    return map;
  }

  /* ===== PUNTOS EN EL MAPA (miles, sin que se trabe) =====
     Dibujar 3.000 puntitos uno por uno traba cualquier navegador. Dos trucos:
     (1) DE LEJOS no se dibuja punto por punto: una burbuja por localidad con la cantidad adentro
         (además de rápido se lee mejor — "Casilda 34" dice más que 34 puntos pisados).
         Al tocarla, el mapa se acerca a esa localidad y ahí sí aparecen uno por uno.
     (2) DE CERCA se dibujan SOLO los que entran en pantalla, y se redibuja al soltar el mapa.
     `items` = [{lat, lon, loc, color, borde, peso, radio, opacidad, popup, ancho}]. */
  function mapaStyles(){
    if(document.getElementById("eyg-mapa-css")) return;
    const s=document.createElement("style"); s.id="eyg-mapa-css";
    s.textContent=`.eyg-mapnum{background:none!important;border:0!important;box-shadow:none!important;color:#fff;font-family:Archivo,sans-serif;font-weight:800;font-size:11px;text-shadow:0 1px 2px rgba(0,0,0,.45)}
      .eyg-mapnum::before{display:none!important}
      .leaflet-container{cursor:grab} .leaflet-dragging .leaflet-container{cursor:grabbing}`;
    document.head.appendChild(s);
  }
  function mapaPuntos(map, capa, items, opts){
    mapaStyles();
    const o=Object.assign({tope:600, celda:52, onPintado:null}, opts||{});
    map._eygPuntos={capa, items:items||[], o};
    if(!map._eygLigado){
      map._eygLigado=true; let t=null;
      // `resize` es clave: si el mapa se dibujó cuando el contenedor todavía no tenía alto,
      // no entraba ningún punto en pantalla. Al aparecer, se vuelve a dibujar.
      map.on("moveend zoomend resize", ()=>{ clearTimeout(t); t=setTimeout(()=>{
        const p=map._eygPuntos; if(p) _mapaRedibujar(map, p.capa, p.items, p.o); }, 110); });
    }
    return _mapaRedibujar(map, capa, items||[], o);
  }
  function _mapaRedibujar(map, capa, items, o){
    capa.clearLayers();
    // el contenedor todavía no tiene tamaño (la vista recién se está abriendo): se dibuja
    // cuando llegue el `resize`, si no quedaría un mapa vacío para siempre.
    const sz=map.getSize(); if(!sz.x || !sz.y) return {modo:"esperando", dibujados:0, total:items.length};
    const b=map.getBounds().pad(.3), z=map.getZoom();
    const vis=[]; for(const it of items){ if(b.contains([it.lat,it.lon])) vis.push(it); }
    // Lo que entra en pantalla es poco → uno por uno, como corresponde para poder tocarlos.
    if(vis.length<=o.tope){
      vis.forEach(it=>{
        const m=L.circleMarker([it.lat,it.lon],{radius:it.radio||6, color:it.borde||"#fff",
          weight:it.peso||1.4, fillColor:it.color, fillOpacity:it.opacidad==null?.9:it.opacidad});
        if(it.popup) m.bindPopup(it.popup,{maxWidth:it.ancho||300});
        m.addTo(capa);
      });
      const info={modo:"detalle", dibujados:vis.length, fuera:items.length-vis.length, total:items.length};
      if(o.onPintado) o.onPintado(info);
      return info;
    }
    /* Hay demasiados encima: se juntan por celdas de la PANTALLA (no por localidad, porque
       Rosario sola son ~1.800 y quedaría una burbuja inútil). Cada burbuja lleva la cantidad y
       el nombre de la localidad que más aporta. Al acercarte, las celdas se parten solas hasta
       que vuelven a verse uno por uno: no hay que tocar ningún interruptor. */
    const cel=o.celda||52, g=new Map();
    vis.forEach(it=>{
      const p=map.latLngToContainerPoint([it.lat,it.lon]);
      const k=Math.floor(p.x/cel)+"_"+Math.floor(p.y/cel);
      let a=g.get(k); if(!a){ a={n:0,lat:0,lon:0,col:{},loc:{},items:[]}; g.set(k,a); }
      a.n++; a.lat+=it.lat; a.lon+=it.lon; if(a.items.length<3) a.items.push(it);
      a.col[it.color]=(a.col[it.color]||0)+1;
      if(it.loc) a.loc[it.loc]=(a.loc[it.loc]||0)+1;
    });
    let sueltos=0;
    g.forEach(a=>{
      // una celda con uno o dos adentro no se agrupa: se dibujan tal cual y se pueden tocar
      if(a.n<=2){
        a.items.forEach(it=>{ sueltos++;
          const m=L.circleMarker([it.lat,it.lon],{radius:it.radio||6, color:it.borde||"#fff",
            weight:it.peso||1.4, fillColor:it.color, fillOpacity:it.opacidad==null?.9:it.opacidad});
          if(it.popup) m.bindPopup(it.popup,{maxWidth:it.ancho||300});
          m.addTo(capa); });
        return;
      }
      const lat=a.lat/a.n, lon=a.lon/a.n;
      const col=Object.keys(a.col).sort((x,y)=>a.col[y]-a.col[x])[0];
      const loc=Object.keys(a.loc).sort((x,y)=>a.loc[y]-a.loc[x])[0]||"";
      const r=Math.max(11, Math.min(24, 8+Math.sqrt(a.n)*1.9));
      L.circleMarker([lat,lon],{radius:r,color:"#fff",weight:1.6,fillColor:col,fillOpacity:.85})
        .bindTooltip(String(a.n),{permanent:true,direction:"center",className:"eyg-mapnum"})
        .bindPopup(`<b>${esc(loc||"Esta zona")}</b><br>${a.n} juntos acá<br><span style="font-size:11.5px;color:#5F716E">Acercate para verlos uno por uno</span>`)
        .on("click",()=>map.flyTo([lat,lon], Math.min(18, z+3), {duration:.6}))
        .addTo(capa);
    });
    const info={modo:"grupos", grupos:g.size, sueltos, dibujados:g.size, enVista:vis.length, total:items.length};
    if(o.onPintado) o.onPintado(info);
    return info;
  }

  /* ===== RESERVAS Y ZONAS DE POTENCIALES =====
     Los comerciales se autogestionan: ven en el mapa todo el padrón y van "tomando" potenciales.
     Al tomar uno queda RESERVADO para esa persona por RESERVA_DIAS; para el resto se ve en gris
     ("lo tiene Fulano") — en gris y no invisible a propósito: así nadie llama dos veces al mismo
     lugar y se ve que hay movimiento. Si en ese plazo no lo contactó ni lo convirtió en cliente,
     la reserva VENCE sola y vuelve al mapa de todos (no hace falta ningún proceso: el vencimiento
     se calcula al leer). Registrar un contacto renueva el plazo. El tope de reservas abiertas
     evita que alguien acapare el mapa el primer día.
     ZONAS: localidad SIN dueño = libre para todos (así queda Rosario, donde están todos).
     Localidad CON dueño = solo la trabaja ese comercial (el interior, donde el viaje cuesta).
     Los líderes pueden todo y son los que asignan las zonas. */
  const RESERVA_DIAS=15, RESERVA_AVISO=5, TOPE_RESERVAS=20;
  const ZONAS_KEY="eyg.contactos.zonas";
  const _diasEntre=(a,b)=>Math.round((new Date(String(b).slice(0,10)+"T00:00:00")-new Date(String(a).slice(0,10)+"T00:00:00"))/86400000);
  const _sumarDias=(ymd,n)=>{ const d=new Date(String(ymd).slice(0,10)+"T00:00:00"); d.setDate(d.getDate()+n); return d.toISOString().slice(0,10); };
  /* Estado de un ítem, derivado (nunca guardado): descartado · convertido (ya es cliente) ·
     asignado (se lo dio el líder: no vence) · reservado · vencido (volvió al pool). */
  function conqEstado(it, hoy){
    if(!it) return "libre";
    if(it.descartado) return "descartado";
    if(it.partnerId) return "convertido";
    if(it.modo!=="reserva") return "asignado";
    const v=it.vence||_sumarDias((it.ts||"").slice(0,10)||hoy, RESERVA_DIAS);
    return _diasEntre(hoy, v)>=0 ? "reservado" : "vencido";
  }
  const conqOcupado = (it,hoy)=>["convertido","asignado","reservado"].includes(conqEstado(it,hoy));
  /* "Fuera de juego" = no se le vuelve a ofrecer a nadie: lo tiene alguien, ya es cliente, o un
     comercial lo DESCARTÓ (cerró / no aplica). El descartado sigue tapado hasta que un líder lo
     elimine de la carpeta — si no, volvería a aparecerle a todo el equipo cada vez. */
  const conqFuera = (it,hoy)=> conqOcupado(it,hoy) || conqEstado(it,hoy)==="descartado";
  function conqDiasRestantes(it, hoy){
    if(!it||it.modo!=="reserva") return null;
    return _diasEntre(hoy, it.vence||_sumarDias((it.ts||"").slice(0,10)||hoy, RESERVA_DIAS));
  }
  /* Índice por establecimiento (nombre|localidad) → el ítem que hoy lo saca de circulación. */
  function conqIndice(arr, hoy){
    const ix={};
    (arr||[]).forEach(it=>{ if(!it||!it.nombre) return; if(!conqFuera(it,hoy)) return;
      const k=_cqKey(it); const prev=ix[k];
      if(!prev || (it.ts||"")>(prev.ts||"")) ix[k]=it; });
    return ix;
  }
  const conqReservasDe = (arr, comRef, hoy) => (arr||[]).filter(it=>it && it.com===comRef && conqEstado(it,hoy)==="reservado");
  async function zonasLeer(){ try{ return JSON.parse(await rpc("ir.config_parameter","get_param",[ZONAS_KEY])||"{}")||{}; }catch(e){ return {}; } }
  async function zonasGuardar(map){ return rpc("ir.config_parameter","set_param",[ZONAS_KEY, JSON.stringify(map||{})]); }
  const zonaDe = (zonas, loc) => (zonas||{})[padLocKey(loc)] || "";
  /* ¿Puede este comercial trabajar esta localidad? Sin dueño = sí (libre). Con dueño = solo él.
     Los líderes (esLider=true) pueden siempre. */
  function zonaPermite(zonas, loc, comRef, esLider){ if(esLider) return true; const d=zonaDe(zonas,loc); return !d || d===comRef; }

  /* Tomar un potencial. Hace leer-modificar-escribir y DESPUÉS relee para confirmar que quedó a
     nombre de quien lo pidió: si dos personas tocan el mismo botón al mismo tiempo, el segundo se
     entera en vez de creer que lo tiene. Devuelve {ok, motivo, de, item}. */
  async function conquistarTomar(item, comRef, por, opts){
    const o=opts||{}, hoy=argToday();
    if(!item||!item.nombre) return {ok:false, motivo:"datos"};
    const arr=await conquistarLeer();
    const ix=conqIndice(arr, hoy), k=_cqKey(item), ya=ix[k];
    if(ya && ya.com!==comRef) return {ok:false, motivo:"ocupado", de:ya.com, item:ya};
    if(ya && ya.com===comRef){   // ya es tuyo: se renueva el plazo
      ya.vence=_sumarDias(hoy, o.dias||RESERVA_DIAS); await conquistarGuardar(arr);
      return {ok:true, motivo:"renovado", item:ya};
    }
    if(!o.sinTope && conqReservasDe(arr, comRef, hoy).length>=(o.tope||TOPE_RESERVAS))
      return {ok:false, motivo:"tope", tope:(o.tope||TOPE_RESERVAS)};
    const nuevo={ id:"cq_"+Date.now().toString(36)+"_"+Math.random().toString(36).slice(2,7), com:comRef,
      nombre:item.nombre, tipo:item.tipo||0, loc:item.loc||"", prov:item.prov||"", dom:item.dom||"",
      por:por||comRef, ts:new Date().toISOString(), partnerId:null, modo:"reserva", vence:_sumarDias(hoy, o.dias||RESERVA_DIAS) };
    arr.push(nuevo); await conquistarGuardar(arr);
    const fresh=conqIndice(await conquistarLeer(), hoy)[k];
    if(fresh && fresh.com!==comRef) return {ok:false, motivo:"ocupado", de:fresh.com, item:fresh};
    return {ok:true, motivo:"tomado", item:nuevo};
  }
  /* Soltar una reserva (el propio comercial o un líder): el potencial vuelve al mapa de todos. */
  async function conquistarLiberar(id){ return conquistarQuitar(id); }
  /* Registrar que lo contactó: renueva el plazo (es la señal de que lo está trabajando). */
  async function conquistarContacto(id, via){
    const hoy=argToday(), arr=await conquistarLeer(), it=arr.find(x=>x&&x.id===id);
    if(!it) return null;
    it.contacto=new Date().toISOString(); it.via=via||""; if(it.modo==="reserva") it.vence=_sumarDias(hoy, RESERVA_DIAS);
    await conquistarGuardar(arr); return it;
  }

  /* ===== LEGAJOS DE CLIENTES (documentación de alta) =====
     Administración (Vanesa/Bárbara) carga la documentación de alta de cada cliente. Los
     archivos van como ADJUNTO del contacto en Odoo (ir.attachment sobre res.partner), así
     quedan pegados al cliente y visibles también desde Odoo. La metadata (tipo de documento,
     vencimiento, quién/cuándo lo cargó) viaja en el campo `description` del adjunto como un
     marcador JSON `[LEGAJO]{...}` — parseable acá y legible en Odoo. El módulo es
     finanzas/legajos.html; este motor se comparte para mostrar el semáforo del legajo en
     otros módulos (CRM, Cobranzas), igual que la alerta de crédito. */
  const LEGAJO_TAG="[LEGAJO]";
  /* Checklist de documentación de alta. `vence:true` = el documento se renueva (lleva fecha
     de vencimiento). Para sumar/quitar documentos, editar SOLO esta lista. */
  const LEGAJO_DOCS=[
    {k:"habilitacion", lbl:"Habilitación sanitaria", vence:true},
    {k:"cuit",         lbl:"Constancia de CUIT",     vence:false},
  ];
  function legajoParse(desc){
    if(!desc) return null; const i=desc.indexOf(LEGAJO_TAG); if(i<0) return null;
    try{ const j=JSON.parse(desc.slice(i+LEGAJO_TAG.length).trim()); return (j&&j.t)?j:null; }catch(e){ return null; }
  }
  function legajoMarker(meta){ return LEGAJO_TAG+JSON.stringify(meta||{}); }
  const _legDiasHasta=ymd=>{ if(!ymd) return null; const h=new Date(argToday()+"T00:00:00"); const v=new Date(String(ymd).slice(0,10)+"T00:00:00"); return Math.round((v-h)/86400000); };
  /* estado de un legajo ya armado {docs:{tipo:{...}}} → agrega estado/falta/vencidos/porVencer.
     estado: verde (completo y vigente) · amarillo (algo por vencer o sin fecha) · rojo (falta
     un obligatorio o algo vencido) · vacio (nada cargado). */
  function evaluarLegajo(e, alerta){
    alerta=alerta||30; e.falta=[]; e.vencidos=[]; e.porVencer=[];
    LEGAJO_DOCS.forEach(d=>{
      const doc=e.docs[d.k];
      if(!doc){ e.falta.push(d); return; }
      if(d.vence){ const n=_legDiasHasta(doc.vence);
        if(n===null) e.porVencer.push({doc:d,dias:null});          // cargado pero sin fecha de vencimiento
        else if(n<0) e.vencidos.push({doc:d,dias:n});
        else if(n<=alerta) e.porVencer.push({doc:d,dias:n});
      }
    });
    if(!Object.keys(e.docs).length) e.estado="vacio";
    else if(e.falta.length || e.vencidos.length) e.estado="rojo";
    else if(e.porVencer.length) e.estado="amarillo";
    else e.estado="verde";
    return e;
  }
  /* Estado del legajo de una lista de partners (o de todos los que tengan algo cargado si no
     se pasan ids). UNA sola query a ir.attachment. Devuelve {byId:{partnerId:{docs,estado,...}}}. */
  async function legajoEstado(ids, opts){
    opts=opts||{}; const alerta=opts.dias||30;
    const dom=[["res_model","=","res.partner"],["description","=like",LEGAJO_TAG+"%"]];
    if(ids&&ids.length) dom.push(["res_id","in",ids]);
    let rows=[];
    try{ rows=await rpc("ir.attachment","search_read",[dom],{fields:["id","res_id","name","description","mimetype","create_date"],limit:0}); }catch(e){ rows=[]; }
    const byId={};
    for(const r of rows){ const m=legajoParse(r.description); if(!m||!r.res_id) continue;
      const pid=Array.isArray(r.res_id)?r.res_id[0]:r.res_id;
      const e=byId[pid]||(byId[pid]={docs:{},estado:"vacio",falta:[],vencidos:[],porVencer:[]});
      const prev=e.docs[m.t];
      if(!prev || (r.create_date||"")>(prev.create_date||"")) e.docs[m.t]={attId:r.id,tipo:m.t,vence:m.v||null,fisico:!!m.f,por:m.p||"",email:m.u||"",ts:m.ts||r.create_date,name:r.name,mimetype:r.mimetype,create_date:r.create_date};
    }
    Object.keys(byId).forEach(pid=>evaluarLegajo(byId[pid],alerta));
    return {byId, dias:alerta};
  }
  function legajoStyles(){ if(typeof document==="undefined"||document.getElementById("eyg-leg-css")) return; const s=document.createElement("style"); s.id="eyg-leg-css"; s.textContent=".eyg-leg{display:inline-flex;align-items:center;gap:5px;font-size:10.5px;font-weight:800;padding:2px 9px;border-radius:20px;white-space:nowrap}.eyg-leg .pt{width:7px;height:7px;border-radius:50%;background:currentColor}.eyg-leg.g{background:#E4F5E9;color:#1E7D46}.eyg-leg.y{background:#FBF0DA;color:#9A6B12}.eyg-leg.r{background:#FBE4E3;color:#B0322F}.eyg-leg.n{background:#eef1f1;color:#8A9A97}"; document.head.appendChild(s); }
  const LEGAJO_ESTADO_META={verde:{c:"g",t:"Legajo al día"},amarillo:{c:"y",t:"Por vencer / incompleto"},rojo:{c:"r",t:"Falta / vencido"},vacio:{c:"n",t:"Sin legajo"}};
  function badgeLegajo(estado){ legajoStyles(); const m=LEGAJO_ESTADO_META[estado]||LEGAJO_ESTADO_META.vacio; return `<span class="eyg-leg ${m.c}" title="${esc(m.t)}"><span class="pt"></span>${esc(m.t)}</span>`; }

  /* ===== CONFIG DE COMISIONES (una sola fuente, editable por Dirección) =====
     Vive en ir.config_parameter `eyg.comisiones` (JSON). La usan el panel del comercial
     y el del líder para calcular la META de facturación (y las tasas), así los dos coinciden.
       metaMeses        = cuántos meses cerrados se promedian (default 3).
       metaMetodo       = "promedio" | "mediana" (mediana no la distorsiona una licitación puntual).
       metaCrecimiento  = cuánto se le suma por encima de la mediana (0.25 = +25%).
       metaCuentaVacios = si un mes flojo/sin facturar cuenta como $0 (true) o se saltea (false).
       rates            = tasas de la escalera por perfil (base = hasta la meta, high = por encima).
       perfilTicket     = ticket promedio que separa Instituciones de Farmacias.
       externoCorte     = corte fijo del externo (Samanta), en $.
       minimoSemanal    = la OBLIGACIÓN por rubro y por semana. Va aparte de la comisión.
       rubros           = el rubro de cada comercial, fijado por Dirección (uid → rubro).
       nivelSoloTramoBase = el nivel multiplica sólo el tramo base, para no pasar el 3%.
       paqueteDesde     = desde qué mes rigen las reglas nuevas (antes, las viejas). */
  const COMI_KEY="eyg.comisiones";
  const COMI_DEF={ metaMeses:3, metaMetodo:"mediana", metaCrecimiento:0.25, metaCuentaVacios:true,
    rates:{ inst:{base:.020,high:.030}, farm:{base:.023,high:.028}, externo:{base:.030,high:.040} },
    /* EPOCAS DE TASAS. Cada cambio abre una, con el mes desde el que rige, y cada mes se calcula
       con la que regia entonces. Sin esto, cambiar una tasa movia el numero de cualquier mes que
       todavia no estuviera liquidado. `rates` de arriba es un espejo de la ultima epoca, para lo
       que lee la tasa de hoy sin mirar un mes en particular. */
    ratesHist:[],
    perfilTicket:300000, externoCorte:50000000,
    /* ===== PAQUETE DEL 1/10/2026 =====
       Todo lo que sigue rige desde paqueteDesde. Los meses anteriores se calculan con las reglas
       viejas: un cambio de hoy no puede mover un mes que las comerciales ya vieron en vivo. */
    paqueteDesde:"2026-10",
    /* LO QUE REGÍA ANTES. Las tasas y el % de la meta también tienen que quedar atados al mes: si
       no, guardar la config nueva recalcula los meses viejos y a una comercial le cambia un número
       que ya vio. Un mes LIQUIDADO está congelado y es inmune, pero uno abierto no. */
    reglasPrevias:{ metaMetodo:"mediana", metaCrecimiento:0.20, metaMeses:3, metaCuentaVacios:true,
      rates:{ inst:{base:.020,high:.030}, farm:{base:.025,high:.035}, externo:{base:.030,high:.040} } },
    /* EL FRENO DEL 3%. Regla de Dirección: la casa apunta a no pagar más del 3% de lo facturado.
       No es un recorte al final —eso sería castigar a quien vendió mucho—, es la forma de pagar: el
       NIVEL multiplica sólo el tramo base (2%), no el tramo alto (3%). El premio por nivel se paga
       sobre su venta base; lo que pasa la meta ya se paga al máximo de la casa.
       Con esto la tasa efectiva se acerca al 3% desde abajo y nunca lo alcanza: al doble de la meta
       con Diamante da 2,70% donde antes daba 3,00%, y al triple 2,80% donde daba 3,20%. */
    nivelSoloTramoBase:true,
    /* RUBRO FIJO (uid → "inst" | "farm" | "externo"). Antes se adivinaba por el ticket promedio y
       dejó de servir cuando Dirección empezó a asignar sectores. Maricruz quedó definida en
       FARMACIAS el 30/9/2026. Sin cargar, se cae al criterio viejo del ticket. */
    rubros:{ "18":"inst", "498":"inst", "8":"farm", "215":"farm", "28":"farm" },
    /* BAJAS del esquema de comisiones: uid → mes desde el que deja de entrar al reparto. Los meses
       anteriores se siguen pudiendo mirar y liquidar tal como fueron; de ahí en adelante no aparece.
       Lucía Oviedo (524) dejó de trabajar el 30/9/2026. */
    bajas:{ "524":"2026-10" },
    /* MÍNIMO DE VENTA — la OBLIGACIÓN. La fija Dirección por rubro y por SEMANA. El mínimo del mes
       es la suma de los mínimos de sus semanas, así la vara semanal y la mensual son el mismo
       número visto de cerca y de lejos. NO es un tramo de comisión: no toca la tasa ni la meta.
         · no llegar al mínimo de una SEMANA  → pega en el NIVEL (conducta, el ritmo del trabajo)
         · no llegar al mínimo del MES        → pega en la SALUD (resultado acumulado)
       En octubre 2026: 21 hábiles (22 − el feriado del 12) → 52,5 M farm / 105 M inst. */
    minimoSemanal:{ inst:25000000, farm:12500000, externo:0 },
    semanaBase:"habiles", feriados:["2026-10-12"],
    /* MORA — reemplaza al "% de vencido", que dejaba pasar el peor caso: al 30/9 Natividad tenía
       sólo el 10% vencido y no penalizaba nada, pero $7,3 M de eso estaba vencido hace más de 180
       días (el peor, 375). Ahora cada peso vencido se pondera por lo viejo que es, y el índice sube
       por los dos motivos a la vez: porque hay más vencido y porque es más viejo.
         índice = suma de (saldo vencido × peso del tramo) ÷ total por cobrar
       Franquicia 0,10: un atraso chico y fresco no penaliza, es normal en el rubro.
       Tope 1,00: se pierden los 0,60 completos con toda la cartera vencida a 30 días, o con un 12%
       vencido hace más de medio año. */
    moraPesos:{ d30:1, d60:2, d90:3, d180:5, mas:8 },
    moraFranquicia:0.10, moraTope:1.00,
    /* PESOS DE LA SALUD. Reparten UN punto de tasa exacto (60+30+10=100): así se llega al máximo
       sólo fallando en todo. Antes sumaban 115 y el tope se alcanzaba antes de tiempo. */
    saludPesos:{ mora:60, minimo:30, fichas:10 },
    saludUmbrales:{ minimoRango:0.50, fichasMin:0.40 },
    /* PESOS DEL NIVEL (los siete ítems suman 100). Para hacerle lugar al ítem del mínimo semanal se
       le sacaron 10 puntos al cobro y a la actividad: inst 38/12 → 30/10, farm 25/25 → 20/20. */
    nivelPesos:{ inst:{valor:30,activ:10}, farm:{valor:20,activ:20}, semanal:10 },
    /* LA VARA DE LA ACTIVIDAD. Hasta septiembre se comparaba contra el promedio de 6 meses y las
       cinco sacaban el 100%: el negocio creció y ese promedio ya no medía nada (Ruth hizo 117
       pedidos contra un promedio de 56). Pasa a ser el MEJOR de los 3 meses previos — igualar su
       propio récord reciente. Con los números de septiembre eso da 87% a 100% en lugar de 100% a
       todas. No se le agrega un % arriba a propósito: superar el récord todos los meses no es
       sostenible y en medio año la vara sería imposible.
         "mejor3" = el mejor de los 3 meses previos · "prom3" · "prom" = el promedio viejo */
    actividadVara:"mejor3",
    /* METAS DEL NIVEL. Contactos por día pasó de 10 a 15. Los clientes nuevos pasaron de una meta
       única de 3 a una por rubro, y "nuevo" dejó de ser una ficha dada de alta: cuenta el que
       COMPRÓ. En septiembre se cargaron 62 fichas y compraron 14 — con el criterio viejo alcanzaba
       con dar de alta para llevarse los 20 puntos. */
    contactosDia:15,
    nuevosMeta:{ inst:5, farm:10, externo:10 },
    nuevosCuentan:"compraron" };
  let _comiCfg=null;
  async function comisionesConfig(force){ if(_comiCfg && !force) return _comiCfg; let o={}; try{ o=JSON.parse(await rpc("ir.config_parameter","get_param",[COMI_KEY])||"{}")||{}; }catch(e){}
    _comiCfg=Object.assign({}, COMI_DEF, o); _comiCfg.rates=Object.assign({}, COMI_DEF.rates, (o&&o.rates)||{}); return _comiCfg; }
  async function comisionesGuardar(cfg){ const c=Object.assign({}, COMI_DEF, cfg||{}); c.rates=Object.assign({}, COMI_DEF.rates, (cfg&&cfg.rates)||{}); _comiCfg=c; await rpc("ir.config_parameter","set_param",[COMI_KEY, JSON.stringify(c)]); return c; }
  /* Las N claves "YYYY-MM" de los meses ANTERIORES a curM (curM = mes en curso, se excluye). */
  function _mesesPrevios(curM, n){ let [y,m]=String(curM).split("-").map(Number); const out=[]; for(let i=0;i<n;i++){ m--; if(m<1){m=12;y--;} out.unshift(y+"-"+String(m).padStart(2,"0")); } return out; }
  /* META pura: recibe fbk={"YYYY-MM":neto} (facturado neto por mes), el mes en curso y la config.
     Devuelve el baseline (promedio o mediana de los meses de la ventana) y la meta = baseline×(1+crecimiento).
     `meses` lista los N meses de la ventana con su neto (null si el mes no tiene datos) para mostrarlos. */
  /* Semanas laborales de un mes "YYYY-MM": días hábiles (lun-vie) menos los feriados que cargue
     Dirección, divididos por 5. Con semanaBase "fijas4" son siempre 4, sin importar el calendario. */
  /* Las SEMANAS del mes, una por una: de lunes a viernes, con sus días hábiles (descontando los
     feriados que carga Dirección). La primera y la última suelen estar cortadas por el mes, así que
     el mínimo de esa semana va prorrateado por sus hábiles — si no, se le exigiría una semana
     entera por dos días. La suma de los mínimos semanales da exactamente el mínimo del mes. */
  function semanasDetalle(curM, cfg){
    cfg=cfg||_comiCfg||COMI_DEF;
    const [y,m]=String(curM).split("-").map(Number);
    const ult=new Date(y,m,0).getDate();
    const fer=new Set(cfg.feriados||[]);
    const f2=n=>String(n).padStart(2,"0");
    const out=[]; let cur=null;
    for(let i=1;i<=ult;i++){
      const w=new Date(y,m-1,i).getDay();
      if(w===0||w===6){ cur=null; continue; }            // el fin de semana corta la semana
      const f=y+"-"+f2(m)+"-"+f2(i);
      if(!cur){ cur={desde:f, hasta:f, habiles:0, feriados:0}; out.push(cur); }
      cur.hasta=f;
      if(fer.has(f)) cur.feriados++; else cur.habiles++;
    }
    return out;
  }
  function semanasDelMes(curM, cfg){
    cfg=cfg||_comiCfg||COMI_DEF;
    if(cfg.semanaBase==="fijas4") return 4;
    return semanasDetalle(curM, cfg).reduce((s,w)=>s+w.habiles,0)/5;
  }
  /* ¿rige ya el paquete nuevo para este mes? */
  function paqueteRige(curM, cfg){
    cfg=cfg||_comiCfg||COMI_DEF;
    return !cfg.paqueteDesde || String(curM)>=String(cfg.paqueteDesde);
  }
  /* MÍNIMO DE VENTA del mes: semana por semana, con su mínimo prorrateado por días hábiles, y el
     total del mes como suma de esas semanas. Devuelve null si el mes no entra en el paquete nuevo o
     si el rubro no tiene mínimo cargado (el externo, por ejemplo). */
  function minimoDeVenta(curM, cfg, perfil){
    cfg=cfg||_comiCfg||COMI_DEF;
    if(!paqueteRige(curM, cfg)) return null;
    const sem=(cfg.minimoSemanal||{})[perfil];
    if(!(sem>0)) return null;
    const semanas=semanasDetalle(curM, cfg).map(w=>Object.assign({}, w, { minimo:sem*w.habiles/5 }));
    const habiles=semanas.reduce((s,w)=>s+w.habiles,0);
    return { semanal:sem, mensual:sem*habiles/5, semanas, habiles, perfil };
  }
  /* El RUBRO de una comercial: lo que fijó Dirección, y si no está cargado, el criterio viejo del
     ticket. Una sola copia — estaba repetido en cuatro pantallas y ya se había desincronizado. */
  function perfilDe(uid, ticket, cfg, nombre){
    cfg=cfg||_comiCfg||COMI_DEF;
    const fijo=(cfg.rubros||{})[String(uid)];
    if(fijo) return fijo;
    return ((+ticket||0) >= (cfg.perfilTicket||300000)) ? "inst" : "farm";
  }
  /* ÍNDICE DE MORA. tramos = {d30,d60,d90,d180,mas} con el saldo vencido de cada antigüedad. */
  function moraIndice(tramos, porCobrar, cfg){
    cfg=cfg||_comiCfg||COMI_DEF;
    const W=cfg.moraPesos||{d30:1,d60:2,d90:3,d180:5,mas:8}, t=tramos||{};
    if(!(porCobrar>0)) return 0;
    let p=0; for(const k of ["d30","d60","d90","d180","mas"]) p+=(+t[k]||0)*(+W[k]||0);
    return p/porCobrar;
  }
  /* Los puntos de salud que se pierden por la mora, sobre el peso que tenga el ítem. */
  function moraResta(indice, cfg, peso){
    cfg=cfg||_comiCfg||COMI_DEF;
    const F=(cfg.moraFranquicia!=null)?cfg.moraFranquicia:0.10, T=cfg.moraTope||1.00;
    const w=(peso!=null)?peso:((cfg.saludPesos||{}).mora||60);
    if(T<=F) return 0;
    return Math.max(0, Math.min(((+indice||0)-F)/(T-F), 1))*w;
  }

  /* LAS REGLAS DE UN MES: las del paquete si el mes ya entra, las de antes si no. Una sola puerta,
     para que las tasas y la meta no se calculen distinto en cada pantalla. */
  /* La tasa que regia un mes: la ultima epoca que empezo en o antes de ese mes. Si no hay
     ninguna cargada, las de hoy, que es como se comportaba antes. */
  function tasasDe(curM, cfg){
    cfg=cfg||_comiCfg||COMI_DEF;
    const h=(cfg.ratesHist||[]).filter(e=>e&&e.rates&&String(e.desde)<=String(curM))
      .sort((a,b)=>String(a.desde)<String(b.desde)?-1:1);
    return h.length ? h[h.length-1].rates : cfg.rates;
  }
  function reglasDe(curM, cfg){
    cfg=cfg||_comiCfg||COMI_DEF;
    if(paqueteRige(curM, cfg)) return { metaMetodo:cfg.metaMetodo, metaCrecimiento:cfg.metaCrecimiento,
      metaMeses:cfg.metaMeses, metaCuentaVacios:cfg.metaCuentaVacios, rates:tasasDe(curM, cfg) };
    const p=cfg.reglasPrevias||COMI_DEF.reglasPrevias||{};
    const _o=(k,d)=>(p[k]!=null?p[k]:cfg[k]);
    return { metaMetodo:_o("metaMetodo"), metaCrecimiento:_o("metaCrecimiento"),
      metaMeses:_o("metaMeses"), metaCuentaVacios:_o("metaCuentaVacios"), rates:p.rates||cfg.rates };
  }
  function metaDesde(fbk, curM, cfg, perfil){
    cfg=cfg||_comiCfg||COMI_DEF; fbk=fbk||{};
    const _rg=reglasDe(curM, cfg);
    const n=Math.max(1, _rg.metaMeses||cfg.metaMeses||3);
    const keys=_mesesPrevios(curM, n);
    const meses=keys.map(k=>({key:k, net:(k in fbk)?fbk[k]:null}));
    const cuenta = (_rg.metaCuentaVacios!=null?_rg.metaCuentaVacios:cfg.metaCuentaVacios)!==false;
    const nums = cuenta ? meses.map(v=>v.net||0) : meses.filter(v=>v.net!=null).map(v=>v.net);
    let baseline=0;
    if(nums.length){
      if(_rg.metaMetodo==="mediana"){ const s=[...nums].sort((a,b)=>a-b), mid=Math.floor(s.length/2); baseline = s.length%2 ? s[mid] : (s[mid-1]+s[mid])/2; }
      else baseline = nums.reduce((a,b)=>a+b,0)/nums.length;
    }
    // una meta negativa (historial con más NC que ventas) haría que TODO el facturado cayera en el
    // tramo alto y la tasa efectiva se pasara del 3%. El piso es cero.
    const meta = Math.max(0, baseline*(1+(_rg.metaCrecimiento||0)));
    /* La META es la mediana de los 3 meses previos + 25%: mide crecimiento contra el propio ritmo
       de cada una y es lo ÚNICO que mueve la tasa. El MÍNIMO DE VENTA que fija Dirección es otra
       cosa y viaja aparte, sin entrar en este cálculo. */
    const minimo = perfil ? minimoDeVenta(curM, cfg, perfil) : null;
    return { baseline, meta, meses, nUsados:nums.length, modo:"historico", minimo };
  }

  /* ===== COSTO EFECTIVO — la MISMA regla que el motor (acción 1213) =====
     Cambio del 17/9/2026 (Dirección): lo que decide si el IVA de compra se suma al costo es
     CÓMO SE VENDE el producto, no una tilde por categoría:
       · se vende EXENTO  → ese IVA no vuelve nunca → costo = neto + el IVA de esa compra
       · se vende GRAVADO → el IVA se recupera      → costo neto
     Y si el costo se cargó A MANO ya es FINAL: el motor le deja x_iva_compra en 0, así que la
     cuenta sale sola. Ya no hay tilde por categoría ni excepción por producto.
     POR QUÉ VIVE ACÁ: la fórmula estaba copiada en cuatro módulos (Precios, Motor de precios,
     Oportunidades y Stock) y se desincronizaron — el 18/9 el Core mostraba un costo distinto del
     que usaba el motor. Una sola copia: si la regla cambia, se cambia en un solo lugar. */
  let _tasasVentaCache=null;
  async function tasasVenta(){
    if(_tasasVentaCache) return _tasasVentaCache;
    try{
      const rows=await rpc("account.tax","search_read",[[["type_tax_use","=","sale"]],["id","amount","amount_type"]],{limit:300});
      const m={}; rows.forEach(t=>{ m[t.id] = (t.amount_type==="percent" ? (t.amount||0) : 0); });
      _tasasVentaCache=m;
    }catch(e){ return {}; }   // si falla, NO se cachea: un error pasajero no puede dejar toda la sesión con la regla mal
    return _tasasVentaCache;
  }
  // tasa 0 (exento / no gravado / 0%) = exento. Cualquier tasa > 0 = gravado.
  function vendeExento(taxesIds, tasas){
    const t=taxesIds||[], m=tasas||_tasasVentaCache||{};
    for(let i=0;i<t.length;i++){ if((m[t[i]]||0)>0) return false; }
    return true;
  }
  // el costo con el que hay que medir margen y piso: el mismo número que usa el motor
  function costoEfectivo(costoMotor, ivaCompra, taxesIds, tasas){
    const c=+costoMotor||0;
    return vendeExento(taxesIds, tasas) ? c*(1+(+ivaCompra||0)) : c;
  }
  // de dónde salió el costo. Sirve para explicar en pantalla por qué el IVA de compra dice 0:
  // no es que se compre sin IVA, es que ese número se cargó a mano y ya viene con el IVA adentro.
  function costoEsManual(costoManual, costoMotor){
    const m=+costoManual||0, c=+costoMotor||0;
    return m>0 && Math.abs(m-c)<0.01;
  }

  return { supa, rpc, rpcExacto, rpcHead, rpcReintentable, recalcularPreciosTodo, gate, VENTA_REAL, CAT_OCULTAS, SIN_OCULTAS, TRI_PARTNERS, TRI_CUENTA, TRI_DOM_FACT, TRI_DOM_PED, TRI_COLOR, tasasVenta, vendeExento, costoEfectivo, costoEsManual, BASE, abs, r2, money, r4, pct, pctDe, pctIn, totalesOdoo, esc, hace, argToday, argParts, argNowFrac, huella, esSuper, session, perfil, login, logout, requireAuth, guard, showLogin, showChangePwd, markPwdChanged, gateMsg, topbar, DEPTS, MODULOS, puedeVer, enMenu, T, sidebar, layout, homeMain, rail, railActiveKey, cardOfertasSemana, ofStockMap, ofAgotada, ofPids, debounce, repintar, buscador, BUSCA_MS, presenciaPing, startPresencia, cacheOdoo, cacheOlvidar,
    COMI_KEY, COMI_DEF, comisionesConfig, comisionesGuardar, metaDesde, minimoDeVenta, semanasDelMes, semanasDetalle, perfilDe, paqueteRige, reglasDe, tasasDe, moraIndice, moraResta,
    LEGAJO_DOCS, LEGAJO_TAG, LEGAJO_ESTADO_META, legajoParse, legajoMarker, evaluarLegajo, legajoEstado, legajoStyles, badgeLegajo,
    riesgoCartera, riesgoNivel, riesgoMotivo, badgeRiesgo, marcarRiesgo, sacarRiesgo, riesgoBCRA, RIESGO_TAG,
    bcraFull, bcraClasificar, bcraResumen, bcraCacheLeer, bcraCacheMerge, badgeBCRA, bcraStyles,
    creditoConfig, evalCredito, badgeCredito, credStyles, credLeyendaHTML, CRED_NIV,
    FANT, fantasia, buscaTxt, buscaOk, domBusca, chipFant, fantStyles,
    telCel, telFijo, telVer, telCampos, telPrev, telLeer,
    parecidos, avisoParecidos, parecidosNota,
    CARTEL_PREF, cartelPrefijo, cartelEjemplo, cartelNorm,
    RUBRO_FIELD, RUBROS, RUBROS_VIEJOS, RUBRO_META, RUBRO_ALIAS, TAG_RUBRO, rubroNorm, rubroDe, rubroOpts, rubroBadge,
    conquistarLeer, conquistarGuardar, conquistarAsignar, conquistarDeComercial, conquistarSetPartner, conquistarQuitar, conquistarPatch, notificarRoles,
    padNorm, padTitulo, padLocKey, padClave, padCoincide, padClaveDir, padCoincideDir, padCargar, padCruzar, padPunto, padTk, PAD_GENERICO,
    mapaBase, mapaPuntos, mapaStyles,
    RESERVA_DIAS, RESERVA_AVISO, TOPE_RESERVAS, conqEstado, conqOcupado, conqFuera, conqDiasRestantes, conqIndice, conqReservasDe,
    zonasLeer, zonasGuardar, zonaDe, zonaPermite, conquistarTomar, conquistarLiberar, conquistarContacto,
    orgCargar, orgDescendientes, orgAncestros, notificarLideresDe,
    gerencia, esGerencia, fuerzaVentas, lideresDe, aCargoDe, jefesConEquipoPropio, domVendedor, VENDEDOR_GENERICO, nombreOrg,
    COM_KEY, COM_DEPTS, comDeptDeRol, comsLeer, comsLeerArchivo, comsGuardar, rosterCore, comsParaMi, comLeida, comMarcarLeido,
    wasParaComercial, comVistoWA, comMarcarVistoWA, waMarker,
    bellComunicaciones, comToggleBell, comMarcarYRepintar, comMarcarTodas, comVerWA,
    comArchivada, comSetArchivo, comAbrirNota, comAbrirGestor, comCerrarOverlay,
    comLeidoDesde, comArchivarDesde, comMarcarTodasGestor, _ovBg, _gsTab, _gsToggle };
})();
