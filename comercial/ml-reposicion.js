/* ===== Mercado Libre · «Reposición» (30/12/2026) ===========================================
   Diego: «trabajar con la previsión de stock y reposición de los productos publicados en ML, para abastecer a tiempo de
   acuerdo al ritmo de venta». Qué comprar, qué pasar de la droguería a Vit y para cuántos días alcanza cada producto.

   LA CUENTA (los datos los junta ml-vendra › vit_reposicion; acá sólo se calcula):
   - Vende por día = unidades vendidas en ML en 28 días ÷ días CON stock publicado. Un día agotado no cuenta: si contara,
     lo que más falta parecería que se vende poco. Con menos de 5 días con stock no se calcula («muy nuevo»).
   - Alcanza = (Vit + en camino) ÷ vende por día.
   - Cuando alcanza para 7 días o menos se pide, hasta completar 15 (reglas de Diego del 30/12: entregan en 1 a 2 días).
     Se cambian para todos o por producto. Se redondea para arriba al pack más chico publicado, o a «de a cuántos».
   - Primero se usa lo que hay en la droguería, dejándole lo que ELLA vende en ese mismo plazo (y al menos 1 unidad).
   No crea órdenes de compra. Pasar a Vit usa el mismo traslado de siempre (vit_traspaso) y actualiza las publicaciones.
   Usa del módulo: D, ST, fn, esc, money, ventana, cerrarVentana, alertaVit, pintar. */
const RP = { d:null, err:null, leyendo:null, filtro:"todos", cant:{}, minDias:5 };
const RP_EST = { comprar:["Comprar","bad"], pasar:["Pasar a Vit","warn"], espera:["Llega a tiempo","neu"], bien:["Bien","ok"], sobra:["Sobra","neu"], nuevo:["Muy nuevo","neu"], quieto:["Sin ventas","neu"], parada:["Parada","neu"], no:["No se repone","neu"] };
const rpN = n => (+n||0).toLocaleString("es-AR",{maximumFractionDigits:0});
const rpR = n => n==null ? "—" : n>=10 ? rpN(Math.round(n)) : (+n).toLocaleString("es-AR",{maximumFractionDigits:1});
const rpDias = n => n==null ? "—" : n>=60 ? "más de 2 meses" : n<1 ? (n<=0 ? "nada" : "menos de 1 día") : rpN(Math.floor(n))+(Math.floor(n)===1?" día":" días");
const rpNom = p => String(p.nombre||"").replace(/\s*\(Precio x.*$/i,"").replace(/\s+-\s*(EUROMIX|ALGABO|BIOSINTEX|LABORATOR\w*).*$/i,"").replace(/\s+/g," ").trim();
const rpFecha = d => d ? String(d).slice(8,10)+"/"+String(d).slice(5,7) : "—";

function rpRegla(p, reglas){
  const g = (reglas||[]).find(r=>+r.product_id===0) || {}, r = (reglas||[]).find(r=>+r.product_id===+p.product_id) || {};
  return { pedir:r.dias_pedir||g.dias_pedir||7, hasta:r.dias_hasta||g.dias_hasta||15, mult:r.multiplo||p.fmin||1, multPropio:r.multiplo||null, no:!!r.no_reponer, propia:!!(r.dias_pedir||r.dias_hasta||r.multiplo||r.no_reponer), nota:r.nota||"", r, g };
}
/* Cuenta de un producto. Función pura: misma entrada, misma salida (ahora = Date de la lectura). */
function rpCalc(p, reglas, ahora){
  const R = rpRegla(p, reglas), hoy = new Date(ahora.getTime()-3*3600e3).toISOString().slice(0,10);
  const frac = Math.max(0.05, (ahora.getTime()-Date.parse(hoy+"T03:00:00Z"))/864e5);   // hoy vale sólo las horas que pasaron
  const dias = (p.dias||[]).map(([d,u,s,n])=>({ d, u:+u||0, s:(+s||0)*(d===hoy?Math.min(1,frac):1), n:+n||0 }));
  const lim14 = new Date(Date.parse(hoy+"T12:00:00Z")-13*864e5).toISOString().slice(0,10);
  const sum = (L,f)=>L.reduce((a,x)=>a+f(x),0), D14 = dias.filter(x=>x.d>=lim14);
  const v28=sum(dias,x=>x.u), a28=sum(dias,x=>x.s), v14=sum(D14,x=>x.u), a14=sum(D14,x=>x.s);
  const alta = dias.length ? dias[0].d : null, sin = sum(dias,x=>1) - (dias.length && dias[dias.length-1].d===hoy ? 1-Math.min(1,frac) : 0) - a28;
  const top = dias.reduce((m,x)=>x.u>m.u?x:m,{u:0});
  const ritmo = a28>=RP.minDias ? v28/a28 : null, ritmo14 = a14>=RP.minDias ? v14/a14 : null;
  const camino = sum(p.camino||[],x=>x.q), hay = (+p.vit||0), disp = hay+camino;
  const alcanza = ritmo>0 ? disp/ritmo : null, alcanzaVit = ritmo>0 ? hay/ritmo : null;
  const redondo = (q,arriba) => (arriba?Math.ceil(q/R.mult-1e-9):Math.floor(q/R.mult+1e-9))*R.mult;
  let falta=0, pasar=0, comprar=0;
  if(ritmo>0 && alcanza<=R.pedir) falta = Math.max(0, redondo(R.hasta*ritmo-disp, true));
  const reserva = Math.max(1, Math.ceil((+p.drog_vende||0)/28*R.hasta)), libre = Math.max(0,(+p.drog||0)-reserva);
  if(falta>0){ pasar = Math.min(falta, redondo(libre,false)); if(pasar<falta && pasar<ritmo) pasar=0; comprar = falta-pasar; }   // no mover por menos de un día de venta
  // agotada hace más de 7 días: la publicación está frenada; se muestra aparte para decidir, no se pide sola
  const parada = hay<=0 && camino<=0 && (!p.visto || ahora.getTime()-Date.parse(p.visto) > 7*864e5);
  let est;
  if(R.no) est="no"; else if(parada) est="parada"; else if(ritmo==null) est="nuevo"; else if(v28<=0) est="quieto";
  else if(falta>0) est = comprar>0 ? "comprar" : "pasar";
  else if(alcanzaVit<=R.pedir) est="espera"; else est = alcanza>60 ? "sobra" : "bien";
  if(["no","parada"].includes(est)){ falta=pasar=comprar=0; }
  return { p, R, dias, v28, a28, v14, a14, sin:Math.max(0,sin), top, desparejo:v28>0 && top.u>=v28*0.4 && dias.filter(x=>x.u>0).length>1, ritmo, ritmo14, camino, hay, disp, alcanza, alcanzaVit, falta, pasar, comprar, reserva, libre, est, alta, costo:+p.costo||0, hoy };
}
const rpTodos = () => RP.d ? RP.d.productos.map(p=>rpCalc(p, RP.d.reglas, new Date(RP.d.ts))) : [];
const rpCant = x => RP.cant[x.p.product_id]!=null ? RP.cant[x.p.product_id] : x.comprar;

/* Una sola lectura a la vez: quien llega mientras tanto espera la misma (si volviera enseguida, pintar() daría vueltas sin fin). */
function leerRepo(){
  return RP.leyendo ||= (async()=>{
    try{ RP.d = await fn("vit_reposicion"); RP.err=null; }catch(e){ RP.err = String(e.message||e); }
    RP.leyendo = null; avisoRepo();
  })();
}
/* Número en la pestaña: cuántos productos hay que comprar o pasar. Se ve sin entrar. */
function rpTituloTab(){ const n = rpTodos().filter(x=>x.est==="comprar"||x.est==="pasar").length; return "Reposición" + (n?` <span class="rpNum">${n}</span>`:""); }
function avisoRepo(){ const b = document.querySelector('.tab[data-tab="repo"]'); if(b) b.innerHTML = rpTituloTab(); }

function rpBarra(x){   // para cuántos días alcanza, contra las dos marcas de la regla
  if(x.alcanza==null) return "";
  const tope = x.R.hasta*1.5, w = v=>Math.min(100, v/tope*100), c = x.alcanza<=x.R.pedir?"bad":x.alcanza<=x.R.pedir*1.5?"warn":"ok";
  return `<div class="rpB" title="Marcas: pedir a los ${x.R.pedir} días, completar hasta ${x.R.hasta}"><i class="${c}" style="width:${w(x.alcanza)}%"></i><s style="left:${w(x.R.pedir)}%"></s><s style="left:${w(x.R.hasta)}%"></s></div>`;
}
function rpTend(x){
  if(x.ritmo14==null || !(x.ritmo>0)) return "";
  const r = x.ritmo14/x.ritmo;
  return r>=1.2 ? `<br><small class="pos" title="Últimos 14 días: ${rpR(x.ritmo14)} por día">↗ subiendo</small>` : r<=0.8 ? `<br><small style="color:var(--warn)" title="Últimos 14 días: ${rpR(x.ritmo14)} por día">↘ bajando</small>` : "";
}
const rpProd = x => `<td class="tit"><b>${esc(rpNom(x.p))}</b><small>${esc(x.p.codigo||"")}${x.p.proveedor?" · "+esc(rpProv(x)):""}${x.R.propia?" · regla propia":""}</small></td>`;
const rpProv = x => x.p.proveedor && +x.p.proveedor.id!==2634 ? String(x.p.proveedor.nombre).replace(/\s+S\.? ?(R\. ?L|A)\.?.*$/i,"") : "Proveedor habitual";
const rpRitmoTd = x => `<td class="n"><b>${rpR(x.ritmo)}</b>${rpTend(x)}${x.desparejo?`<br><small style="color:var(--warn)" title="Un solo día (${rpFecha(x.top.d)}) fue el ${Math.round(x.top.u/x.v28*100)} % de lo vendido">venta despareja</small>`:""}</td>`;
const rpAlcTd = x => `<td class="rpAl"><b>${rpDias(x.alcanza)}</b>${rpBarra(x)}</td>`;

function pintarRepo(cu){
  if(!RP.d && !RP.err){ cu.innerHTML = `<div class="spin"></div><p class="cargando">Mirando ventas, stock y compras…</p>`; leerRepo().then(()=>{ if(ST.tab==="repo") pintar(); }); return; }
  if(RP.err && !RP.d){ cu.innerHTML = `<div class="card pad">No se pudo leer la reposición: ${esc(RP.err)} <button class="btn" id="rpRe">Reintentar</button></div>`; document.getElementById("rpRe").onclick=()=>{ RP.err=null; pintar(); }; return; }
  const L = rpTodos().sort((a,b)=>(a.alcanza??1e9)-(b.alcanza??1e9) || String(a.p.nombre).localeCompare(String(b.p.nombre)));
  const C = L.filter(x=>x.comprar>0).sort((a,b)=>b.comprar*b.costo-a.comprar*a.costo), T = L.filter(x=>x.pasar>0), g = rpRegla({}, RP.d.reglas);
  const plata = C.reduce((a,x)=>a+rpCant(x)*x.costo,0);
  const agot = L.filter(x=>["comprar","pasar","espera","bien"].includes(x.est) && x.sin>=1).sort((a,b)=>b.sin-a.sin);
  const sobra = L.filter(x=>["sobra","quieto"].includes(x.est) && x.hay>0), plataS = sobra.reduce((a,x)=>a+x.hay*x.costo,0);
  const FIL = [["todos","Todos",()=>true],["atencion","Hay que actuar",x=>["comprar","pasar","espera"].includes(x.est)],["bien","Bien",x=>x.est==="bien"],["sobra","Sobra o sin ventas",x=>["sobra","quieto"].includes(x.est)],["otros","Nuevos y parados",x=>["nuevo","parada","no"].includes(x.est)]];
  const F = L.filter((FIL.find(f=>f[0]===RP.filtro)||FIL[0])[2]);
  cu.innerHTML = `
    <div class="tbHead"><span>Se pide cuando quedan <b>${g.pedir} días</b> y se completa hasta <b>${g.hasta}</b>. Datos de las ${esc(new Date(RP.d.ts).toLocaleTimeString("es-AR",{hour:"2-digit",minute:"2-digit",hour12:false}))}.</span><span class="sp"></span>
      <button class="btn" id="rpReg">Cambiar la regla</button><button class="btn" id="rpAct">↻ Actualizar</button></div>
    <div class="kpis" style="margin-bottom:14px">
      <div class="kpi tbk ${C.length?"alarma":""}" data-ir="rpC"><div class="lb">Hay que comprar</div><div class="vl">${C.length}</div><div class="sub">${C.length?money(plata)+" al último costo":"nada por ahora"}</div></div>
      <div class="kpi tbk ${T.length?"aviso":""}" data-ir="rpT"><div class="lb">Pasar de la droguería</div><div class="vl">${T.length}</div><div class="sub">${T.length?"ya está comprado, falta moverlo":"nada por ahora"}</div></div>
      <div class="kpi tbk" id="rpKs"><div class="lb">Días sin stock, últimos 28</div><div class="vl">${agot.length?rpN(Math.round(agot[0].sin)):0}</div><div class="sub">${agot.length?"el peor: "+esc(rpCorto(agot[0])):"nada se agotó"}</div></div>
      <div class="kpi tbk" id="rpKq"><div class="lb">Sobra en Vit</div><div class="vl">${sobra.length}</div><div class="sub">${money(plataS)} en productos que casi no salen</div></div>
    </div>
    <div class="card tbc" id="rpC" style="margin-bottom:14px"><div class="tbcH"><h3>Comprar ahora</h3>${C.length?`<button class="btn pri" id="rpCop">Preparar el pedido</button>`:""}</div>
      ${C.length?`<div class="tw"><table class="t"><thead><tr><th>Producto</th><th class="n" title="Unidades por día con stock publicado, últimos 28 días">Vende por día</th><th class="n">En Vit</th><th class="n">En camino</th><th>Alcanza para</th><th class="n">Comprar</th><th class="n">Costo</th></tr></thead><tbody>
      ${C.map(x=>`<tr class="fila" data-rp="${x.p.product_id}">${rpProd(x)}${rpRitmoTd(x)}<td class="n">${rpN(x.hay)}</td><td class="n">${x.camino?rpN(x.camino):"—"}</td>${rpAlcTd(x)}<td class="n"><input class="rpQ" type="number" min="0" step="${x.R.mult}" value="${rpCant(x)}" data-q="${x.p.product_id}" aria-label="Unidades a comprar"></td><td class="n" data-c="${x.p.product_id}">${money(rpCant(x)*x.costo)}<br><small style="color:var(--gris2)">${money(x.costo)} c/u</small></td></tr>`).join("")}
      </tbody><tfoot><tr><td colspan="6">Total al último costo</td><td class="n" id="rpTot">${money(plata)}</td></tr></tfoot></table></div>`:`<p class="tbcS">Lo que se vende tiene stock para más de ${g.pedir} días.</p>`}</div>
    ${T.length?`<div class="card tbc" id="rpT" style="margin-bottom:14px"><div class="tbcH"><h3>Pasar de la droguería a Vit</h3></div>
      <div class="tw"><table class="t"><thead><tr><th>Producto</th><th class="n">Vende por día</th><th class="n">En Vit</th><th>Alcanza para</th><th class="n">Libre en la droguería</th><th class="n">Pasar</th><th></th></tr></thead><tbody>
      ${T.map(x=>`<tr class="fila" data-rp="${x.p.product_id}">${rpProd(x)}${rpRitmoTd(x)}<td class="n">${rpN(x.hay)}</td>${rpAlcTd(x)}<td class="n">${rpN(x.p.drog)}<br><small style="color:var(--gris2)">le quedan ${rpN(x.p.drog-x.pasar)}</small></td><td class="n"><b>${rpN(x.pasar)}</b></td><td class="n"><button class="btn" data-pasar="${x.p.product_id}">Pasar…</button></td></tr>`).join("")}
      </tbody></table></div></div>`:""}
    <div class="card tbc"><div class="tbcH"><h3>Todos los productos</h3><div class="chips">${FIL.map(([k,t,f])=>`<button class="chip ${RP.filtro===k?"on":""}" data-f="${k}">${t} · ${L.filter(f).length}</button>`).join("")}</div></div>
      <div class="tw"><table class="t"><thead><tr><th>Producto</th><th>Estado</th><th class="n">Vendidas 28 días</th><th class="n">Vende por día</th><th class="n">En Vit</th><th class="n">En camino</th><th class="n">En la droguería</th><th>Alcanza para</th></tr></thead><tbody>
      ${F.map(x=>`<tr class="fila" data-rp="${x.p.product_id}">${rpProd(x)}<td><span class="pill ${RP_EST[x.est][1]}">${RP_EST[x.est][0]}</span></td><td class="n">${rpN(x.v28)}</td>${rpRitmoTd(x)}<td class="n">${rpN(x.hay)}</td><td class="n">${x.camino?rpN(x.camino):"—"}</td><td class="n">${rpN(x.p.drog)}</td>${rpAlcTd(x)}</tr>`).join("")||`<tr><td colspan="8" class="vacio">Ninguno.</td></tr>`}
      </tbody></table></div><p class="tbcS">Tocá un producto para ver sus ventas día por día y cómo sale la cuenta.</p></div>`;
  const de = id => L.find(x=>+x.p.product_id===+id);
  document.getElementById("rpAct").onclick = async e=>{ e.target.disabled=true; e.target.textContent="Actualizando…"; await leerRepo(); if(ST.tab==="repo") pintar(); };
  document.getElementById("rpReg").onclick = ()=>rpReglaVentana(null);
  cu.querySelectorAll("[data-ir]").forEach(k=>k.onclick=()=>{ const o=document.getElementById(k.dataset.ir); if(o) o.scrollIntoView({behavior:"smooth",block:"start"}); });
  document.getElementById("rpKs").onclick = ()=>rpListaVentana("Días sin stock en los últimos 28", "Días en que la publicación estuvo agotada. Son ventas que se perdieron.", agot, "Días sin stock", x=>rpR(x.sin));
  document.getElementById("rpKq").onclick = ()=>rpListaVentana("Lo que sobra en Vit", "Al ritmo de hoy alcanza para más de 2 meses, o no se vendió ninguna en 28 días. No hace falta reponer.", sobra.sort((a,b)=>b.hay*b.costo-a.hay*a.costo), "Valor en Vit", x=>money(x.hay*x.costo));
  cu.querySelectorAll("[data-f]").forEach(b=>b.onclick=()=>{ RP.filtro=b.dataset.f; const y=window.scrollY; pintar(); window.scrollTo(0,y); });
  cu.querySelectorAll("tr[data-rp]").forEach(t=>t.onclick=e=>{ if(e.target.closest("input,button")) return; rpDetalle(de(t.dataset.rp)); });
  cu.querySelectorAll("[data-pasar]").forEach(b=>b.onclick=()=>rpPasarVentana(de(b.dataset.pasar)));
  cu.querySelectorAll("[data-q]").forEach(i=>i.oninput=()=>{ const x=de(i.dataset.q); RP.cant[i.dataset.q]=Math.max(0,Math.trunc(+i.value||0));
    cu.querySelector(`[data-c="${i.dataset.q}"]`).innerHTML = `${money(rpCant(x)*x.costo)}<br><small style="color:var(--gris2)">${money(x.costo)} c/u</small>`; document.getElementById("rpTot").textContent = money(C.reduce((a,y)=>a+rpCant(y)*y.costo,0)); });
  const cp = document.getElementById("rpCop"); if(cp) cp.onclick = ()=>rpPedidoVentana(C.filter(x=>rpCant(x)>0));
}
const rpCorto = x => { const s=rpNom(x.p); return s.length>30 ? s.slice(0,29).trim()+"…" : s; };
function rpListaVentana(tit, txt, L, col, f){
  ventana(tit, `<p class="tbcS">${esc(txt)}</p>${L.length?`<div class="tw" style="max-height:56vh;overflow:auto"><table class="t"><thead><tr><th>Producto</th><th class="n">En Vit</th><th class="n">${esc(col)}</th></tr></thead><tbody>${L.map(x=>`<tr>${rpProd(x)}<td class="n">${rpN(x.hay)}</td><td class="n"><b>${f(x)}</b></td></tr>`).join("")}</tbody></table></div>`:`<p class="vacio">Ninguno.</p>`}`, 720);
}
/* Mensaje corto para WhatsApp, uno por proveedor (Diego: «los pedidos los hago por WhatsApp, pasame siempre algo más simple»). */
function rpPedidoVentana(L){
  if(!L.length){ ventana("Preparar el pedido","<p>No quedó ninguna cantidad cargada.</p>"); return; }
  const G = {}; for(const x of L) (G[rpProv(x)] ||= []).push(x);
  const txt = P => "Hola! Necesito precio y entrega de:\n" + P.map((x,i)=>`${i+1}. ${rpNom(x.p)}: ${rpN(rpCant(x))} unidades`).join("\n");
  const K = Object.keys(G);
  ventana("Preparar el pedido", `<p class="tbcS">Agrupado por el último proveedor de cada producto. Podés corregir el texto antes de copiarlo. No crea la orden en Odoo.</p>
    ${K.map((k,i)=>`<h4 class="ovH">${esc(k)} · ${money(G[k].reduce((a,x)=>a+rpCant(x)*x.costo,0))}</h4><textarea class="rpTx" id="rpTx${i}" rows="${G[k].length+2}">${esc(txt(G[k]))}</textarea><div style="text-align:right"><button class="btn pri" data-cop="${i}">Copiar</button></div>`).join("")}`, 640);
  document.querySelectorAll("[data-cop]").forEach(b=>b.onclick=async()=>{ const t=document.getElementById("rpTx"+b.dataset.cop); try{ await navigator.clipboard.writeText(t.value); }catch(e){ t.select(); document.execCommand("copy"); } b.textContent="Copiado ✓"; });
}
function rpGraf(x){
  const max = Math.max(1,...x.dias.map(d=>d.u));
  return `<div class="tbBars" style="height:130px">${x.dias.map(d=>`<div class="col${d.d===x.hoy?" hoy":""}${d.s<=0.05&&d.d!==x.hoy?" rpSin":""}" title="${rpFecha(d.d)}: ${rpN(d.u)} vendidas${d.d===x.hoy?"":d.s>=0.95?"":d.s<=0.05?" · sin stock":" · con stock el "+Math.round(d.s*100)+" % del día"}"><div class="b" style="height:${d.u/max*100}%"></div></div>`).join("")}</div>
    <div class="grafx"><span>${rpFecha(x.dias[0]&&x.dias[0].d)}</span><span>máximo ${rpN(max)} en un día</span><span>hoy</span></div><p class="ley2" style="margin:6px 0 0"><i class="h"></i> vendidas <i style="background:var(--badbg);border:1px solid var(--bad)"></i> día sin stock</p>`;
}
function rpDetalle(x){
  const p=x.p, f=(k,v,c)=>`<div${c?` class="${c}"`:""}>${k}</div><div class="m${c?" "+c:""}">${v}</div>`;
  const viejo=(p.camino_viejo||[]);
  const res = { comprar:`Comprar ${rpN(x.comprar)}${x.pasar?` y pasar ${rpN(x.pasar)} de la droguería`:""}.`, pasar:`Pasar ${rpN(x.pasar)} de la droguería a Vit.`, espera:"En Vit queda poco, pero lo que viene en camino alcanza.", bien:"Hay stock suficiente.", sobra:"Alcanza para más de 2 meses: no hace falta reponer.", nuevo:`Estuvo menos de ${RP.minDias} días con stock publicado: todavía no se puede calcular el ritmo.`, quieto:"No se vendió ninguna en los últimos 28 días.", parada:"Agotado hace más de una semana. Decidí si se vuelve a traer.", no:"Marcado como «no se repone»." }[x.est];
  ventana(rpNom(p), `<p style="margin:0 0 12px"><span class="pill ${RP_EST[x.est][1]}">${RP_EST[x.est][0]}</span> ${res}</p>
    ${x.dias.length?rpGraf(x):""}
    <h4 class="ovH">Cómo sale la cuenta</h4>
    <div class="desg">${f("Vendidas en 28 días",rpN(x.v28))}${f("Días con stock publicado",rpR(x.a28))}${f("Vende por día",x.ritmo==null?"todavía no se calcula":rpR(x.ritmo),"tot")}${x.ritmo14!=null?f("En los últimos 14 días",rpR(x.ritmo14)+" por día"):""}
      ${f("En Vit",rpN(x.hay))}${f("En camino"+((p.camino||[]).length?` <small>(${p.camino.map(c=>esc(c.orden)).join(", ")})</small>`:""),rpN(x.camino))}${x.ritmo>0?f("Alcanza para",rpDias(x.alcanza),"tot"):""}
      ${x.falta?f(`Para llegar a ${x.R.hasta} días faltan`,rpN(x.falta))+f(`De la droguería <small>(hay ${rpN(p.drog)}, se le dejan ${rpN(x.reserva)})</small>`,rpN(x.pasar))+f("A comprar",rpN(x.comprar),"tot"):""}</div>
    ${viejo.length?`<div class="nota aviso" style="margin:14px 0 0">No se cuenta${viejo.length>1?"n":""} como «en camino»: ${viejo.map(c=>`${rpN(c.q)} de ${esc(c.orden)} (${rpFecha(c.fecha)})`).join(", ")}. La orden tiene más de ${RP.d.dias_camino} días sin recibirse.</div>`:""}
    ${x.R.nota?`<p class="tbcS">Nota: ${esc(x.R.nota)}</p>`:""}
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px"><button class="btn" id="rpEd">Cambiar la regla de este producto</button></div>`, 680);
  document.getElementById("rpEd").onclick = ()=>rpReglaVentana(x);
}
function rpReglaVentana(x){
  const g = rpRegla({}, RP.d.reglas), r = x ? x.R.r : g.g, v = n=>n==null?"":n;
  ventana(x?"Regla de "+rpCorto(x):"Regla para todos", `${x?`<p class="tbcS">Lo que dejes vacío usa la regla general.</p>`:`<p class="tbcS">Vale para todos los productos que no tengan una regla propia.</p>`}
    <div class="rpF"><label>Pedir cuando quedan<span><input type="number" id="rpA" min="1" max="90" value="${v(r.dias_pedir)}" placeholder="${g.pedir}"> días</span></label>
      <label>Completar hasta<span><input type="number" id="rpH" min="1" max="180" value="${v(r.dias_hasta)}" placeholder="${g.hasta}"> días</span></label>
      ${x?`<label>Comprar de a<span><input type="number" id="rpM" min="1" value="${v(r.multiplo)}" placeholder="${x.p.fmin}"> unidades</span></label>
      <label class="rpCk"><input type="checkbox" id="rpNo" ${x.R.no?"checked":""}> No se repone más</label>
      <label>Nota<input type="text" id="rpNt" maxlength="200" value="${esc(x.R.nota)}"></label>`:""}</div>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px"><button class="btn" id="rpCa">Cancelar</button><button class="btn pri" id="rpGu">Guardar</button></div>`, 460);
  const val = i=>{ const o=document.getElementById(i); return o ? o.value : null; };
  document.getElementById("rpCa").onclick = cerrarVentana;
  document.getElementById("rpGu").onclick = async e=>{ e.target.disabled=true; e.target.textContent="Guardando…";
    try{ const z = await fn("vit_reposicion_regla",{ product_id:x?x.p.product_id:0, dias_pedir:val("rpA"), dias_hasta:val("rpH"), multiplo:val("rpM"), no_reponer:x?document.getElementById("rpNo").checked:false, nota:x?val("rpNt"):g.g.nota });
      RP.d.reglas = RP.d.reglas.filter(q=>+q.product_id!==+z.regla.product_id).concat([z.regla]); RP.cant={}; cerrarVentana(); pintar(); avisoRepo();
    }catch(er){ e.target.disabled=false; e.target.textContent="Guardar"; alertaVit(String(er.message||er)); } };
}
/* Traslado droguería → Vit: el lote que vence primero. Antes descuenta las ventas pendientes y después actualiza las publicaciones. */
function rpLotes(p, q){
  const L = (p.lotes||[]).slice().sort((a,b)=>String(a.vence||"9999").localeCompare(String(b.vence||"9999"))), out=[]; let f=q;
  for(const l of L){ if(f<=0) break; const t=Math.min(f,+l.libre); if(t>0){ out.push({...l, q:t}); f-=t; } }
  return { out, falta:f };
}
function rpPasarVentana(x){
  const p=x.p, max=Math.max(0,+p.drog||0), costo=+p.costo_drog||+p.costo||0;
  ventana("Pasar a Vit: "+rpCorto(x), `<div class="rpF"><label>Unidades<span><input type="number" id="rpU" min="1" max="${max}" step="${x.R.mult}" value="${x.pasar}"> de ${rpN(max)} libres</span></label></div><div id="rpLo"></div>
    <p class="tbcS">Hace el traslado en Odoo y actualiza el stock de las publicaciones. Alguien tiene que mover la mercadería al estante de Vit.</p>
    <div style="display:flex;gap:8px;justify-content:flex-end;margin-top:14px"><button class="btn" id="rpCa">Cancelar</button><button class="btn pri" id="rpOk">Pasar a Vit</button></div>`, 520);
  const u=document.getElementById("rpU"), lo=document.getElementById("rpLo"), ok=document.getElementById("rpOk");
  const ver = ()=>{ const q=+u.value, r=rpLotes(p,q), bien=Number.isInteger(q)&&q>0&&r.falta<=0&&costo>0; ok.disabled=!bien;
    lo.innerHTML = !(costo>0) ? `<p class="neg">Falta el costo de este producto.</p>` : !bien ? `<p class="neg">Poné un número entre 1 y ${rpN(max)}.</p>` : `<div class="desg" style="margin:10px 0">${r.out.map(l=>`<div>Lote ${esc(l.lote||"sin lote")}${l.vence?` <small>(vence ${l.vence.split("-").reverse().join("/")})</small>`:""}</div><div class="m">${rpN(l.q)}</div>`).join("")}<div class="tot">Alcanza para</div><div class="m tot">${rpDias((x.disp+q)/x.ritmo)}</div></div>`; };
  u.oninput=ver; ver();
  document.getElementById("rpCa").onclick = cerrarVentana;
  ok.onclick = async()=>{ const r=rpLotes(p,+u.value); ok.disabled=true; u.disabled=true; ok.textContent="Pasando…"; let ref=null;
    try{
      const d = await fn("vit_descontar"); if(d.ocupado) throw new Error("Se están descontando ventas en este momento. Probá de nuevo en un minuto.");
      ref = (await fn("vit_traspaso",{lineas:r.out.map(l=>({product_id:p.product_id, lot_id:l.lot_id, quant_id:l.quant_id, cantidad:l.q, costo_unit:costo}))})).odoo_ref;
      const s = await fn("vit_sincronizar",{product_ids:[p.product_id]});
      ventana("Listo", `<p>Pasaron <b>${rpN(+u.value)}</b> unidades a Vit (${esc(ref)}).</p><p>${(s.errores||[]).length?`<span class="neg">Alguna publicación no se pudo actualizar: ${esc(JSON.stringify(s.errores).slice(0,200))}</span>`:"Las publicaciones ya muestran el stock nuevo."}</p><p class="tbcS">Falta mover la mercadería al estante de Vit.</p>`);
      D.vit=null; await leerRepo(); if(ST.tab==="repo") pintar();
    }catch(er){ const m=String(er.message||er);
      if(ref){ ventana("El traslado se hizo, falta un paso", `<p>La mercadería ya figura en Vit (${esc(ref)}), pero no se pudo actualizar Mercado Libre: ${esc(m)}</p><p>No lo repitas: el stock de la publicación se corrige solo con la próxima venta de este producto.</p>`); D.vit=null; await leerRepo(); if(ST.tab==="repo") pintar(); }
      else { ok.disabled=false; u.disabled=false; ok.textContent="Pasar a Vit"; alertaVit(m); } } };
}
