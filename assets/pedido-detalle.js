/* ===== EyG Core · Detalle de pedido/compra DENTRO del Core (COMPARTIDO) =====
   Las comerciales NO entran a Odoo. Antes, tocar un pedido abría Odoo (link roto
   para ellas). Ahora abre esta ventana flotante con TODO el detalle de la compra,
   leído por el conector (EYG.rpc, cuenta de servicio) — no necesitan acceso a Odoo.

   Muestra: cliente, Nº, fecha, estado, total; y por producto: cantidad, precio
   unitario, descuento, IVA, subtotal. PLUS para vender mejor:
   - **A qué precio se lo vendiste la ÚLTIMA VEZ** a ESTE cliente (y cuándo), con
     flecha ▲/▼ si ahora está más caro/barato → que no lo regalen.
   - Ritmo: cuántas veces se lo compró y cada cuántos días (aprox).

   Autocontenido (modal + CSS propios, colores del Core que v2.js tematiza).
   Uso:  EYGPED.abrir(orderId)
   Depende de window.EYG (rpc, money, esc). */
window.EYGPED = (function(){
  const E = window.EYG;
  const ES = {lang:"es_AR"};
  const esc = E.esc, money = E.money;
  const nf = n => Math.round(n||0).toLocaleString("es-AR");
  const pct = n => (Math.round((n||0)*1000)/10).toString().replace(".",",")+"%";
  const dmy = s => { s=String(s||""); if(s.length<10) return ""; return s.slice(8,10)+"/"+s.slice(5,7)+"/"+s.slice(2,4); };
  const ESTADOS = {draft:"Presupuesto", sent:"Enviado", sale:"Confirmado", done:"Entregado", cancel:"Cancelado"};

  /* ---------------- host + estilo (propios) ---------------- */
  const CSS = `
  #eygped-host .ped-scrim{position:fixed;inset:0;background:rgba(14,31,29,.48);display:flex;
    align-items:center;justify-content:center;z-index:99998;padding:14px}
  #eygped-host .ped-card{background:#ffffff;border-radius:18px;width:100%;max-width:460px;max-height:88vh;
    display:flex;flex-direction:column;box-shadow:0 24px 70px rgba(0,0,0,.28);font-family:inherit;color:#0e1f1d;position:relative}
  #eygped-host .ped-x{position:absolute;top:12px;right:12px;background:none;border:none;color:#9aa8a5;
    font-size:21px;line-height:1;cursor:pointer;padding:5px;border-radius:9px;z-index:2}
  #eygped-host .ped-x:hover{background:#eef4f3;color:#5f716e}
  #eygped-host .ped-hd{padding:18px 18px 12px;border-bottom:1px solid #eef2f1}
  #eygped-host .ped-hr{display:flex;align-items:center;gap:11px}
  #eygped-host .ped-ic{width:42px;height:42px;border-radius:12px;background:#e1f5ee;display:flex;
    align-items:center;justify-content:center;color:#0f6e56;font-size:20px;flex:none}
  #eygped-host .ped-nm{font-size:16px;font-weight:700;line-height:1.15;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #eygped-host .ped-sub{font-size:12.5px;color:#5f716e;margin-top:1px}
  #eygped-host .ped-badge{display:inline-block;font-size:10.5px;font-weight:700;border-radius:20px;padding:2px 9px;background:#e1f5ee;color:#0f6e56;margin-top:4px}
  #eygped-host .ped-badge.ok{background:#e1f5ee;color:#0f6e56}
  #eygped-host .ped-badge.pend{background:#fbf0d6;color:#9a6a0b}
  #eygped-host .ped-badge.off{background:#fbe4e3;color:#8a2e2b}
  #eygped-host .ped-tot{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-top:11px}
  #eygped-host .ped-tot .v{font-size:22px;font-weight:800;color:#04635f}
  #eygped-host .ped-tot .l{font-size:12.5px;color:#5f716e}
  #eygped-host .ped-body{overflow-y:auto;-webkit-overflow-scrolling:touch;padding:12px 18px 6px;flex:1 1 auto;min-height:60px}
  #eygped-host .ped-line{padding:11px 0;border-bottom:1px solid #f0f4f3}
  #eygped-host .ped-line:last-child{border-bottom:none}
  #eygped-host .ped-pn{font-size:14px;font-weight:600;color:#0e1f1d;line-height:1.25}
  #eygped-host .ped-r1{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-top:3px}
  #eygped-host .ped-qp{font-size:13px;color:#5f716e}
  #eygped-host .ped-qp b{color:#0e1f1d;font-weight:700}
  #eygped-host .ped-desc{color:#9a6a0b;font-weight:700}
  #eygped-host .ped-sub2{font-size:14px;font-weight:800;color:#0e1f1d;white-space:nowrap}
  #eygped-host .ped-last{display:flex;align-items:center;gap:7px;flex-wrap:wrap;margin-top:6px;font-size:12px;
    background:#f3f8f7;border-radius:9px;padding:6px 9px;color:#5f716e}
  #eygped-host .ped-last .arr{font-weight:800}
  #eygped-host .ped-last .up{color:#0f6e56}
  #eygped-host .ped-last .dn{color:#c0392b}
  #eygped-host .ped-last .rit{color:#9aa8a5;margin-left:auto}
  #eygped-host .ped-first{margin-top:6px;font-size:12px;color:#9aa8a5}
  #eygped-host .ped-ft{border-top:1px solid #eef2f1;padding:12px 18px 16px;background:#fafcfb;border-radius:0 0 18px 18px}
  #eygped-host .ped-frow{display:flex;justify-content:space-between;font-size:13px;color:#5f716e;padding:2px 0}
  #eygped-host .ped-frow.big{font-size:16px;font-weight:800;color:#0e1f1d;border-top:1px solid #e3ebe9;margin-top:5px;padding-top:7px}
  #eygped-host .ped-spin{width:30px;height:30px;border:3px solid #d6e4e1;border-top-color:#048782;border-radius:50%;animation:pedSpin .8s linear infinite;margin:26px auto}
  @keyframes pedSpin{to{transform:rotate(360deg)}}
  #eygped-host .ped-err{background:#fbe4e3;border:1px solid #f3b5b2;color:#8a2e2b;border-radius:10px;padding:12px;font-size:13px;margin:16px}`;

  function host(){
    let h=document.getElementById("eygped-host");
    if(!h){ h=document.createElement("div"); h.id="eygped-host";
      const st=document.createElement("style"); st.id="eygped-css"; st.textContent=CSS;
      document.head.appendChild(st); document.body.appendChild(h); }
    return h;
  }
  function pintar(html){ host().innerHTML=`<div class="ped-scrim" onclick="if(event.target===this)EYGPED._cerrar()"><div class="ped-card">${html}</div></div>`; }
  function cerrar(){ const h=document.getElementById("eygped-host"); if(h) h.innerHTML=""; }
  const btnX = `<button class="ped-x" aria-label="Cerrar" onclick="EYGPED._cerrar()">✕</button>`;

  /* ---------------- datos ---------------- */
  async function leer(id){
    const [o]=await E.rpc("sale.order","read",[[id],
      ["name","partner_id","commercial_partner_id","date_order","state","amount_untaxed","amount_tax","amount_total"]],{context:ES});
    if(!o) throw new Error("No encontré el pedido.");
    const ls=await E.rpc("sale.order.line","search_read",[[["order_id","=",id]]],
      {fields:["product_id","name","product_uom_qty","price_unit","discount","price_subtotal","display_type"], order:"sequence,id", context:ES});
    const prod=(ls||[]).filter(l=>!l.display_type && l.product_id);
    const pids=[...new Set(prod.map(l=>l.product_id[0]))];
    // Historial de ESTE cliente para ESTOS productos (compras anteriores a este pedido)
    let hist=[];
    const cpid=(o.commercial_partner_id&&o.commercial_partner_id[0])||(o.partner_id&&o.partner_id[0]);
    if(pids.length && cpid){
      try{
        hist=await E.rpc("sale.order.line","search_read",
          [[["order_id.commercial_partner_id","=",cpid],["product_id","in",pids],
            ["order_id.state","in",["sale","done"]],["order_id.date_order","<",o.date_order],
            ["display_type","=",false]]],
          {fields:["product_id","price_unit","discount","create_date"], order:"create_date desc", limit:600, context:ES});
      }catch(e){ hist=[]; }
    }
    // por producto: última (más reciente) + conteo + ritmo
    const porProd={};
    (hist||[]).forEach(h=>{ const pid=h.product_id&&h.product_id[0]; if(!pid) return;
      (porProd[pid]=porProd[pid]||[]).push(h); });
    return {o, prod, porProd};
  }

  function lineaHTML(l, prev){
    const neto=l.price_unit*(l.discount?(1-l.discount/100):1);  // unitario con descuento aplicado
    let extra="";
    if(prev && prev.length){
      const u=prev[0];                      // la más reciente
      const uNeto=u.price_unit*(u.discount?(1-u.discount/100):1);
      const dif = uNeto>0 ? (neto-uNeto)/uNeto : 0;
      const arr = Math.abs(dif)<0.005 ? `<span class="arr">=</span>`
        : dif>0 ? `<span class="arr up">▲ +${pct(dif)}</span>` : `<span class="arr dn">▼ ${pct(dif)}</span>`;
      // ritmo
      let rit="";
      if(prev.length>=2){
        const d0=new Date(String(prev[prev.length-1].create_date).replace(" ","T"));
        const d1=new Date(String(prev[0].create_date).replace(" ","T"));
        const dias=Math.round((d1-d0)/86400000/(prev.length-1));
        if(dias>0) rit=`<span class="rit">${prev.length+1}ª compra · ~cada ${dias}d</span>`;
      }
      extra=`<div class="ped-last">🕘 Última vez: <b>${money(uNeto)}</b> · ${dmy(u.create_date)} ${arr}${rit}</div>`;
    } else {
      extra=`<div class="ped-first">🆕 Primera vez que le vendés este producto</div>`;
    }
    return `<div class="ped-line">
      <div class="ped-pn">${esc((l.name||(l.product_id&&l.product_id[1])||"").split("\n")[0])}</div>
      <div class="ped-r1">
        <div class="ped-qp"><b>${nf(l.product_uom_qty)}</b> × ${money(l.price_unit)}${l.discount>0?` <span class="ped-desc">−${pct(l.discount/100)}</span>`:""}</div>
        <div class="ped-sub2">${money(l.price_subtotal)}</div>
      </div>
      ${extra}
    </div>`;
  }

  async function abrir(id){
    if(!id) return;
    pintar(`${btnX}<div class="ped-hd"><div class="ped-hr"><div class="ped-ic">🧾</div><div><div class="ped-nm">Detalle del pedido</div><div class="ped-sub">Cargando…</div></div></div></div><div class="ped-spin"></div>`);
    try{
      const {o, prod, porProd}=await leer(id);
      const estadoLab=ESTADOS[o.state]||o.state||"";
      const estadoCls=(o.state==="sale"||o.state==="done")?"ok":(o.state==="cancel"?"off":"pend");
      const cli=(o.partner_id&&o.partner_id[1])||"";
      const body = prod.length
        ? prod.map(l=>lineaHTML(l, porProd[l.product_id[0]])).join("")
        : `<div style="text-align:center;color:#9aa8a5;padding:24px 0;font-size:13px">Este pedido no tiene productos cargados.</div>`;
      pintar(`${btnX}
        <div class="ped-hd">
          <div class="ped-hr">
            <div class="ped-ic">🧾</div>
            <div style="min-width:0">
              <div class="ped-nm">${esc(cli||"Pedido")}</div>
              <div class="ped-sub">Nº ${esc(o.name||"")}${o.date_order?" · "+dmy(o.date_order):""}</div>
              <span class="ped-badge ${estadoCls}">${esc(estadoLab)}</span>
            </div>
          </div>
          <div class="ped-tot"><span class="l">${prod.length} producto${prod.length===1?"":"s"}</span><span class="v">${money(o.amount_total)}</span></div>
        </div>
        <div class="ped-body">${body}</div>
        <div class="ped-ft">
          <div class="ped-frow"><span>Neto (sin IVA)</span><b>${money(o.amount_untaxed)}</b></div>
          <div class="ped-frow"><span>IVA</span><b>${o.amount_tax>0?money(o.amount_tax):"Exento"}</b></div>
          <div class="ped-frow big"><span>Total</span><span>${money(o.amount_total)}</span></div>
        </div>`);
    }catch(e){
      pintar(`${btnX}<div class="ped-hd"><div class="ped-hr"><div class="ped-ic">🧾</div><div class="ped-nm">Detalle del pedido</div></div></div><div class="ped-err">No pude cargar el detalle: ${esc(e&&e.message?e.message:String(e))}</div>`);
    }
  }

  return { abrir, _cerrar:cerrar };
})();
