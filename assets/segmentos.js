/* ===== EyG Core · Oportunidades y Ofertas · SEGMENTOS (29/12/2026, Dirección) =====
   Un segmento (ej. "Nutrición") es una REGLA PROPIA para una lista de productos éticos, independiente del
   laboratorio: un % sobre el PVP desde 1 unidad, con un margen mínimo propio. Si AlfaBeta cambia el PVP el precio
   se recalcula solo (no es un precio fijo: no se pausa ni queda viejo). Al sacar un producto, pausar o vencer el
   segmento, el producto vuelve a la regla de su laboratorio.

   Vive en su propio parámetro, eyg.segmentos, que lee el motor (acción 1213):
     {activo:1, segs:{id:{nombre, desc(0-1), piso(0-1), hasta, pausado, cartel, cinta(id product.ribbon), prods:[tmpl], creado, editado}}}
   NO va en eyg.sync_ofertas a propósito: esa lista la reescriben varias pantallas y tareas con campos fijos.
   ORDEN: superoferta de contado / oferta / escalera propia del producto  >  segmento  >  regla del laboratorio.
   La cuenta de calc() es la del motor: % entero sobre el PVP; si no llega al margen mínimo, baja el % hasta que llegue. */
window.EYGSeg = (function(){
  "use strict";
  const KEY="eyg.segmentos", LISTA=3, LANG={context:{lang:"es_AR"}}, MAX_SOLO=12;
  const rpc=(m,me,a,k)=>EYG.rpc(m,me,a,k||{});
  const esc=s=>EYG.esc(s==null?"":String(s));
  const c2=n=>"$"+Number(n||0).toLocaleString("es-AR",{minimumFractionDigits:2,maximumFractionDigits:2});
  const nf=n=>Math.round(n||0).toLocaleString("es-AR");
  const cent=x=>Math.floor(+(x*100).toFixed(6)+0.5)/100;
  const pct1=n=>Number(n||0).toLocaleString("es-AR",{maximumFractionDigits:1});
  let DOC={activo:1,segs:{}}, INFO={}, ERR="", LISTO=false, TASAS=null, D=null, OCUPADO=false;

  async function leer(){
    const r=await rpc("ir.config_parameter","get_param",[KEY]);
    if(r===false||r==null||r==="") return {activo:1,segs:{}};
    let d; try{ d=JSON.parse(r); }catch(e){ throw new Error("No se pudo leer eyg.segmentos (no se toca nada)"); }
    if(!d||typeof d!=="object") throw new Error("eyg.segmentos tiene un formato inesperado (no se toca nada)");
    if(!d.segs) d.segs={};
    return d;
  }
  // datos en vivo de los productos: PVP, costo (con el IVA de compra si se vende exento), stock, publicado y qué manda por encima
  async function traer(tmpls){
    tmpls=[...new Set(tmpls.map(Number))].filter(Boolean); if(!tmpls.length) return;
    if(!TASAS) TASAS=await EYG.tasasVenta();
    const [T,V,I,capa]=await Promise.all([
      rpc("product.template","read",[tmpls,["name","default_code","list_price","qty_available","categ_id","active"]],LANG),
      rpc("product.product","search_read",[[["product_tmpl_id","in",tmpls]]],{fields:["product_tmpl_id","x_costo_motor","x_iva_compra","taxes_id"]}),
      rpc("product.pricelist.item","search_read",[[["pricelist_id","=",LISTA],["applied_on","=","1_product"],["product_tmpl_id","in",tmpls]]],{fields:["product_tmpl_id","min_quantity","fixed_price"]}),
      window.EYGCapa?EYGCapa.leer(1).catch(()=>({lineas:[]})):{lineas:[]} ]);
    const hoy=EYG.argToday(), encima={};
    (capa.lineas||[]).forEach(e=>{ if(e.tmpl&&EYGCapa.vigente(e,hoy)) encima[e.tmpl]="una escalera o precio especial propio"; });
    try{ SYNC_OF.forEach(o=>{ if(o&&o.tipo==="p"&&!o.pausada&&(!o.hasta||o.hasta>=hoy)) encima[+o.target]=o.contado?"la superoferta de contado":"una oferta de Oportunidades"; }); }catch(e){}
    (T||[]).forEach(t=>{
      const v=(V||[]).find(x=>x.product_tmpl_id[0]===t.id)||{}, c=v.x_costo_motor||0, cat=(t.categ_id&&t.categ_id[1])||"";
      INFO[t.id]={ tmpl:t.id, nombre:t.name, sku:t.default_code||"", pvp:t.list_price||0, stock:t.qty_available||0, vid:v.id||0,
        costo:c*(1+(EYG.vendeExento(v.taxes_id||[],TASAS)?(v.x_iva_compra||0):0)), etico:/ETICOS/i.test(cat), lab:cat.split(" / ").slice(2).join(" / ")||"sin laboratorio",
        encima:encima[t.id]||"", pub:(I||[]).filter(i=>i.product_tmpl_id[0]===t.id).map(i=>[i.min_quantity,i.fixed_price]).sort((a,b)=>a[0]-b[0]) };
    });
  }
  function calc(p, s){
    if(!p) return {mal:"no se encontró"};
    if(!p.etico) return {mal:"no es ético: no tiene PVP"};
    if(!(p.pvp>1)) return {mal:"sin PVP de AlfaBeta"};
    if(!(p.costo>0)) return {precio:p.pvp, d:0, nota:"sin costo cargado: queda a PVP hasta que entre la compra"};
    const pide=Math.round((+s.desc||0)*100), piso=p.costo/(1-(+s.piso||0));
    let d=pide, precio=cent(p.pvp*(1-d/100));
    if(precio<piso-0.005){ d=Math.max(0,Math.floor((1-piso/p.pvp)*100+1e-9)); precio=cent(p.pvp*(1-d/100)); while(d>0&&precio<piso-0.005){ d--; precio=cent(p.pvp*(1-d/100)); } }
    return {precio, d, gan:(1-p.costo/precio)*100, nota:d<pide?`da ${d}%: con ${pide}% la ganancia bajaría de ${pct1((+s.piso||0)*100)}%`:""};
  }
  const vivo=s=>!s.pausado && !(s.hasta && s.hasta<EYG.argToday());
  // ¿lo que se vende hoy es lo que pide el segmento?
  function alDia(p,s){ const c=calc(p,s); return !!(p&&!c.mal&&(c.d===0&&!p.pub.length || (p.pub.length===1&&Math.abs(cent(p.pub[0][1])-c.precio)<0.006))); }

  async function cargar(){
    ERR="";
    try{ DOC=await leer(); await traer(Object.values(DOC.segs).flatMap(s=>s.prods||[])); LISTO=true; }
    catch(e){ ERR=e.message||String(e); }
  }
  const n=()=>Object.keys(DOC.segs).length;

  function tabla(s, editando){
    const ids=s.prods||[]; if(!ids.length) return `<div class="hint2" style="padding:10px">Todavía no tiene productos: buscalos arriba y agregalos.</div>`;
    const F=ids.map(id=>({id,p:INFO[id]})).sort((a,b)=>String(a.p&&a.p.nombre).localeCompare(String(b.p&&b.p.nombre)));
    return `<div style="overflow:auto"><table class="rend-tabla"><thead><tr><th>Producto</th><th class="num">Stock</th><th class="num">PVP</th><th class="num">Desc.</th><th class="num">Precio</th><th class="num">Ganancia</th>${editando?"<th></th>":"<th>Hoy</th>"}</tr></thead><tbody>${F.map(({id,p})=>{
      const c=calc(p,s);
      const est=!vivo(s)?`<span style="color:var(--gris2)">regla del laboratorio</span>`:p&&p.encima?`<span style="color:#a1560f">manda ${esc(p.encima)}</span>`:alDia(p,s)?`<span style="color:var(--teal-deep);font-weight:700">✓ publicado</span>`:`<span style="color:#a1560f">se aplica en la próxima corrida</span>`;
      return `<tr><td>${esc(p?p.nombre:"#"+id)}<div class="hint">${esc(p?p.sku+" · "+p.lab:"")}</div>${c.mal?`<div class="ofalerta costo">${esc(c.mal)}: el segmento no se le aplica</div>`:c.nota?`<div class="ofalerta piso">${esc(c.nota)}</div>`:""}</td>
      <td class="num">${p?nf(p.stock):"—"}</td><td class="num">${p&&p.pvp>1?c2(p.pvp):"—"}</td><td class="num">${c.mal?"—":"−"+c.d+"%"}</td><td class="num"><b>${c.mal?"—":c2(c.precio)}</b></td><td class="num">${c.gan==null?"—":pct1(c.gan)+"%"}</td>
      <td>${editando?`<button class="btn-mini del" onclick="EYGSeg.quitar(${id})">Quitar</button>`:est}</td></tr>`; }).join("")}</tbody></table></div>`;
  }
  function html(){
    if(ERR) return `<div class="ofalerta costo">${esc(ERR)}</div>`;
    if(!LISTO) return `<div class="hint2">Cargando…</div>`;
    const ks=Object.keys(DOC.segs);
    if(!ks.length) return `<div class="hint2">Un segmento es una regla propia para una línea de productos (ej. Nutrición), sin importar el laboratorio. Tocá “+ Nuevo segmento”.</div>`;
    return ks.map(k=>{ const s=DOC.segs[k], v=vivo(s);
      return `<div class="card" style="border:1px solid var(--line);border-left:4px solid ${v?"var(--teal)":"#c9d3d1"};border-radius:12px;padding:14px 16px;margin-bottom:12px;background:#fff">
        <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-bottom:8px"><b style="font-size:16px">${esc(s.nombre)}</b>
          <span class="chip c-teal">−${Math.round(s.desc*100)}% del PVP</span><span class="chip c-oro">ganancia mínima ${pct1(s.piso*100)}%</span>
          ${v?"":`<span class="chip" style="background:#eee;color:#666">${s.pausado?"⏸ pausado":"vencido"}</span>`}
          <span class="hint2">${(s.prods||[]).length} productos${s.cartel?` · cartel “${esc(s.cartel)}”`:""}${s.hasta?" · hasta el "+esc(s.hasta.split("-").reverse().join("/")):" · sin vencimiento"}</span>
          <span style="margin-left:auto;display:flex;gap:6px"><button class="btn sm" onclick="EYGSeg.editar('${esc(k)}')">✏️ Editar / agregar productos</button>
          <button class="btn ghost sm" onclick="EYGSeg.pausar('${esc(k)}')">${s.pausado?"▶ Reanudar":"⏸ Pausar"}</button></span></div>
        ${tabla(s,false)}</div>`; }).join("");
  }
  const pintar=()=>{ try{ if(!rgDraft) render(); }catch(e){} };

  /* ---------- ventana de edición ---------- */
  function editar(k){
    const s=k?DOC.segs[k]:null; if(k&&!s) return;
    D=s?{k, nombre:s.nombre, desc:s.desc, piso:s.piso, hasta:s.hasta||"", cartel:s.cartel||"", prods:(s.prods||[]).slice()}
       :{k:null, nombre:"", desc:0.40, piso:0.23, hasta:"", cartel:"", prods:[]};
    const f=(et,id,val,tipo,ay)=>`<div class="fld" style="flex:1;min-width:150px"><label>${et}</label><input id="seg-${id}" type="${tipo}" value="${esc(val)}" oninput="EYGSeg.campo('${id}',this.value)"><div class="hint">${ay}</div></div>`;
    document.getElementById("modal").innerHTML=`<div class="scrim"><div class="modal" style="max-width:940px">
      <div class="mh"><h3>🎯 ${s?"Editar segmento":"Nuevo segmento"}</h3><span style="margin-left:auto"><button class="btn ghost sm" onclick="cerrarModal()">Cerrar</button></span></div><div class="mb">
      <div style="display:flex;gap:12px;flex-wrap:wrap">${f("Nombre","nombre",D.nombre,"text","ej: Nutrición")}${f("Descuento sobre el PVP (%)","desc",Math.round(D.desc*100),"number","sigue solo a AlfaBeta")}${f("Ganancia mínima (%)","piso",+(D.piso*100).toFixed(2),"number","si no llega, da menos descuento")}${f("Cartel en el portal","cartel",D.cartel,"text","vacío = sin cartel")}${f("Vence (opcional)","hasta",D.hasta,"date","vacío = sin vencimiento")}</div>
      <div class="fld"><label>Agregar productos</label><input id="seg-q" placeholder="Nombre o código…" oninput="EYGSeg.buscar(this.value)"><div id="seg-res"></div></div>
      <div id="seg-tabla">${tabla(D,true)}</div>
      <div class="hint2">Precio único desde 1 unidad, para Farmacias. Si un producto tiene una oferta o escalera propia, manda ésa. Al quitarlo vuelve a la regla de su laboratorio.</div>
      </div><div class="mf"><button class="btn ghost" onclick="cerrarModal()">Cancelar</button><button class="btn" id="seg-ok" onclick="EYGSeg.guardar()">Guardar y aplicar</button></div></div></div>`;
  }
  const refrescar=()=>{ const t=document.getElementById("seg-tabla"); if(t&&D) t.innerHTML=tabla(D,true); };
  function campo(c,v){ if(!D) return; if(c==="desc") D.desc=(Math.round(+v)||0)/100; else if(c==="piso") D.piso=(+v||0)/100; else D[c]=String(v).trim(); if(c==="desc"||c==="piso") refrescar(); }
  let _t=null,_q=0;
  function buscar(q){ clearTimeout(_t); const yo=++_q; q=String(q||"").trim(); const R=document.getElementById("seg-res"); if(q.length<2){ if(R) R.innerHTML=""; return; }
    _t=setTimeout(async()=>{ try{
      const dom=[["categ_id","child_of",12]]; q.split(/\s+/).forEach(w=>dom.push("|",["name","ilike",w],["default_code","ilike",w]));
      const r=await rpc("product.template","search_read",[dom],Object.assign({fields:["name","default_code","qty_available"],limit:15,order:"name"},LANG));
      if(yo!==_q||!D) return; const E=document.getElementById("seg-res"); if(!E) return;
      E.innerHTML=r.length?`<div class="prodpick" style="margin-top:6px">${r.map(p=>{ const otro=Object.keys(DOC.segs).find(k=>k!==D.k&&(DOC.segs[k].prods||[]).includes(p.id)); const ya=D.prods.includes(p.id);
        return `<div style="display:flex;gap:10px;align-items:center;padding:5px 4px;border-bottom:1px solid #eef2f1;font-size:13px"><span style="flex:1">${esc(p.name)} <span class="hint">${esc(p.default_code||"")} · stock ${nf(p.qty_available)}</span></span>${ya?`<span class="hint">ya está</span>`:otro?`<span class="hint">está en ${esc(DOC.segs[otro].nombre)}</span>`:`<button class="btn-mini" onclick="EYGSeg.agregar(${p.id})">Agregar</button>`}</div>`; }).join("")}</div>`
        :`<div class="hint">Ningún producto ético con ese nombre. El segmento sigue al PVP, así que sólo admite éticos.</div>`;
    }catch(e){ const E=document.getElementById("seg-res"); if(E) E.innerHTML=`<div class="ofalerta costo">${esc(e.message||e)}</div>`; } },300);
  }
  async function agregar(id){ if(!D||D.prods.includes(id)) return; if(!INFO[id]) try{ await traer([id]); }catch(e){ toast("No se pudo leer el producto"); return; }
    if(!D||D.prods.includes(id)) return; const c=calc(INFO[id],D); if(c.mal){ toast("No se puede agregar: "+c.mal); return; }
    D.prods.push(id); refrescar(); const q=document.getElementById("seg-q"); if(q) buscar(q.value); }
  function quitar(id){ if(!D) return; D.prods=D.prods.filter(x=>x!==id); refrescar(); }

  // el cartel es una cinta de Odoo (product.ribbon) con clase eyg-seg: el motor la pone y la saca sola
  async function cinta(texto, id){
    if(!texto) return 0;
    if(id){ const r=await rpc("product.ribbon","search_read",[[["id","=",id]]],Object.assign({fields:["html"]},LANG)); if(r&&r[0]){ if(r[0].html!==texto) await rpc("product.ribbon","write",[[id],{html:texto}],LANG); return id; } }
    const x=await rpc("product.ribbon","create",[{html:texto,bg_color:"#064E4D",text_color:"#FFFFFF",html_class:"o_ribbon_left eyg-seg"}],LANG); return Array.isArray(x)?x[0]:x;
  }
  async function aplicar(tmpls, alAvanzar){
    tmpls=[...new Set(tmpls)]; if(!tmpls.length) return "listo";
    if(tmpls.length>MAX_SOLO){ await EYG.recalcularPreciosTodo(null,{esperar:false}); return "corrida"; }
    let i=0; for(const t of tmpls){ i++; if(alAvanzar) alAvanzar(i,tmpls.length); const v=INFO[t]&&INFO[t].vid; if(v) await rpc("ir.actions.server","run",[[1213]],{context:{lang:"es_AR",eyg_solo_producto:v}}); }
    return "listo";
  }
  async function guardar(){
    if(!D||OCUPADO) return;
    if(!D.nombre){ toast("Falta el nombre del segmento"); return; }
    if(!(D.desc>=0.01&&D.desc<=0.94)){ toast("El descuento va de 1 a 94%"); return; }
    if(!(D.piso>=0.01&&D.piso<=0.94)){ toast("Falta la ganancia mínima (de 1 a 94%)"); return; }
    const b=document.getElementById("seg-ok"); OCUPADO=true; if(b){ b.disabled=true; b.textContent="Guardando…"; }
    try{
      const doc=await leer();                                   // siempre lo último que hay en Odoo
      const k=D.k||("seg"+Date.now()), a=doc.segs[k]||null;
      if(D.k&&!a) throw new Error("ese segmento ya no existe; cerrá y volvé a entrar");
      const otro=D.prods.find(p=>Object.keys(doc.segs).some(x=>x!==k&&(doc.segs[x].prods||[]).includes(p)));
      if(otro) throw new Error((INFO[otro]?INFO[otro].nombre:"#"+otro)+" ya está en otro segmento");
      const cin=(D.cartel===((a&&a.cartel)||"")&&a)?(a.cinta||0):await cinta(D.cartel,(a&&a.cinta)||0);
      const s=Object.assign({},a||{creado:EYG.argToday(),pausado:false},{nombre:D.nombre,desc:Math.round(D.desc*100)/100,piso:D.piso,hasta:D.hasta||"",cartel:D.cartel,cinta:cin,prods:D.prods.slice(),editado:EYG.argToday()});
      const antes=(a&&a.prods)||[], cambioRegla=!a||["desc","piso","hasta","cinta"].some(x=>(a[x]||"")!==(s[x]||""));
      const toca=cambioRegla?antes.concat(s.prods):antes.filter(x=>!s.prods.includes(x)).concat(s.prods.filter(x=>!antes.includes(x)));
      doc.activo=1; doc.segs[k]=s; await rpc("ir.config_parameter","set_param",[KEY,JSON.stringify(doc)]); DOC=doc;
      const r=await aplicar(toca,(i,n)=>{ if(b) b.textContent=`El motor está aplicando… ${i}/${n}`; });
      await cargar(); cerrarModal(); D=null; pintar();
      const falta=r==="listo"&&vivo(s)?s.prods.filter(x=>INFO[x]&&!INFO[x].encima&&!alDia(INFO[x],s)).length:0;
      toast(r==="corrida"?"Segmento guardado ✓ El motor lo aplica en unos minutos":falta?`Guardado, pero ${falta} todavía no muestran el precio nuevo: revisalos en la lista`:"Segmento guardado y publicado ✓", true);
    }catch(e){ toast("No se pudo: "+(e.message||e)); if(b){ b.disabled=false; b.textContent="Guardar y aplicar"; } }
    finally{ OCUPADO=false; }
  }
  async function pausar(k){
    const s0=DOC.segs[k]; if(!s0||OCUPADO) return;
    if(!s0.pausado && !confirm(`¿Pausar “${s0.nombre}”?\n\nSus ${(s0.prods||[]).length} productos vuelven a la regla de su laboratorio, que puede dar otro descuento y otra ganancia mínima.`)) return;
    OCUPADO=true; toast(s0.pausado?"▶ Reanudando…":"⏸ Pausando…");
    try{ const doc=await leer(), s=doc.segs[k]; if(!s) throw new Error("ese segmento ya no existe"); s.pausado=!s0.pausado; s.editado=EYG.argToday();
      await rpc("ir.config_parameter","set_param",[KEY,JSON.stringify(doc)]); DOC=doc;
      const r=await aplicar(s.prods||[]); await cargar(); pintar(); toast((s.pausado?"Segmento pausado ✓":"Segmento reanudado ✓")+(r==="corrida"?" El motor lo aplica en unos minutos":""), true);
    }catch(e){ toast("No se pudo: "+(e.message||e)); } finally{ OCUPADO=false; }
  }
  // ¿algún segmento coincide con lo que se está buscando en la pantalla?
  const coincide=f=>Object.values(DOC.segs).some(s=>f(s.nombre,...(s.prods||[]).map(p=>INFO[p]?INFO[p].nombre+" "+INFO[p].sku:"")));
  const de=t=>{ const k=Object.keys(DOC.segs).find(x=>vivo(DOC.segs[x])&&(DOC.segs[x].prods||[]).includes(+t)); return k?DOC.segs[k]:null; };
  return { cargar, html, n, editar, campo, buscar, agregar, quitar, guardar, pausar, calc, coincide, de };
})();
