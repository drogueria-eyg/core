/* Comprobante de entrega que recibe el afiliado (Diego, 29/12/26). Marca IPAM Salud solamente: no lleva datos
   de la droguería, ni precios, ni diagnóstico. No es factura ni remito. Lo emite entregas.html. */
"use strict";
window.COMPROBANTE = (() => {
  const esc = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;"}[c]));
  const fecha = d => d ? d.slice(0, 10).split("-").reverse().join("/") : "";
  const numero = id => String(id).padStart(6, "0");
  const titulo = s => String(s || "").toLowerCase().replace(/(^|[\s'-])(\p{L})/gu, (m, a, b) => a + b.toUpperCase());
  // "amlodipina+losartán,potásico · 5/50 mg · comprimido" → "Amlodipina + losartán, potásico" y "5/50 mg · comprimido"
  function pedido(pres){
    const [d, ...r] = String(pres || "").split(" · "), t = d.replace(/,(?=\S)/g, ", ").replace(/\s*\+\s*/g, " + ");
    return {droga: t.charAt(0).toUpperCase() + t.slice(1), forma: r.join(" · ")};
  }
  // El nombre de Odoo sin lo interno: "(Precio x caja · …)", "T/A", "(PH)", "TROQUEL ANULADO".
  function producto(nombre){
    const p = String(nombre || "").replace(/\s*\((precio|caja|blister|pack)\b[^)]*\)/gi, "").replace(/\(PH\)|\bT\/A\b|\bDUP\b|TROQUEL ANULADO/g, "")
      .replace(/\bx\s+x\s+/gi, "x ").split(" - ").map(x => x.replace(/\s+/g, " ").trim()).filter(Boolean);
    const lab = p.length > 1 ? titulo(p.pop().replace(/\s+(ARG|ARGENTINA)$/i, "")) : "";
    return {marca: p.shift() || "", detalle: p.join(" · "), lab};
  }
  const CSS = `
    @page{size:A4;margin:0} *{box-sizing:border-box}
    body{margin:0;font-family:"Segoe UI",Arial,Helvetica,sans-serif;color:#1d2b36;font-size:10.5pt;-webkit-print-color-adjust:exact;print-color-adjust:exact}
    .hoja{width:210mm;min-height:296mm;padding:14mm 15mm 12mm;display:flex;flex-direction:column;page-break-after:always;background:#fff} .hoja:last-child{page-break-after:auto}
    header{display:flex;align-items:center;gap:7mm;border-bottom:.7mm solid #1b6a9c;padding-bottom:6mm}
    header img{width:27mm;height:27mm;border-radius:2.5mm;display:block}
    h1{font-size:19pt;font-weight:600;color:#124d73;margin:0;line-height:1.15} header p{margin:1mm 0 0;color:#5b6b78}
    .num{margin-left:auto;text-align:right;white-space:nowrap} .num b{display:block;font-size:14pt;color:#124d73;font-variant-numeric:tabular-nums} .num span{color:#5b6b78;font-size:9.5pt}
    dl{display:grid;grid-template-columns:1.5fr 1fr;gap:4mm 8mm;margin:6mm 0 7mm} dt{font-size:8.5pt;color:#5b6b78} dd{margin:.4mm 0 0;font-size:11.5pt;font-weight:600}
    table{width:100%;border-collapse:collapse} thead{display:table-header-group} tr{page-break-inside:avoid}
    th{background:#1b6a9c;color:#fff;font-weight:600;font-size:9pt;text-align:left;padding:2.2mm 2.6mm} td{padding:2.4mm 2.6mm;border-bottom:.25mm solid #d3dfe8;vertical-align:top}
    td small{display:block;color:#5b6b78;font-size:9pt;margin-top:.3mm} .c{text-align:center;white-space:nowrap} td.c{font-size:12pt;font-weight:600} td.cob{font-size:10.5pt}
    tfoot td{border-bottom:0;font-weight:600;color:#124d73}
    .nota{color:#44545f;font-size:9.5pt;margin:4mm 0 0;line-height:1.45}
    .firma{margin-top:auto;padding-top:9mm} .firma h2{font-size:12pt;color:#124d73;margin:0 0 1mm;font-weight:600} .firma>p{margin:0;color:#44545f;font-size:9.5pt}
    .ren{display:grid;grid-template-columns:1.3fr 1.3fr 1fr;gap:13mm 8mm;margin-top:14mm} .ren div{border-top:.3mm solid #1d2b36;padding-top:1.2mm;font-size:9pt;color:#44545f}
    footer{margin-top:9mm;border-top:.25mm solid #d3dfe8;padding-top:3mm;display:flex;justify-content:space-between;gap:8mm;font-size:8.8pt;color:#5b6b78}
    .prueba{position:absolute;left:0;right:0;top:118mm;text-align:center;font-size:58pt;font-weight:700;color:rgba(27,106,156,.09);transform:rotate(-24deg);letter-spacing:3mm;pointer-events:none}
    .hoja.muchos{padding:10mm 15mm 8mm} .muchos dl{margin:4mm 0;gap:2.5mm 8mm} .muchos td{padding:1.15mm 2.6mm;font-size:9.8pt} .muchos td small{font-size:8.3pt;margin:0} .muchos td.c{font-size:10.5pt} .muchos .nota{margin-top:2.5mm} .muchos .firma{padding-top:4mm} .muchos .ren{gap:9mm 8mm;margin-top:10mm} .muchos footer{margin-top:5mm} .muchos header{padding-bottom:4mm} .muchos header img{width:22mm;height:22mm}
    @media screen{body{background:#e6ecf1;padding:14px} .hoja{zoom:var(--z,1);margin:0 auto 14px;box-shadow:0 1px 6px rgba(20,50,80,.25);position:relative} }
    @media print{.hoja{position:relative}}`;
  // c: {id, fecha, nro_afiliado, afiliado, direccion, horario, items}. Sin id sale como vista previa.
  function hoja(c, copia, base){
    const total = c.items.reduce((a, i) => a + i.cajas, 0), todo100 = c.items.every(i => +i.cobertura === 100);
    return `<section class="hoja${c.items.length > 6 ? " muchos" : ""}">${c.id ? "" : '<div class="prueba">VISTA PREVIA</div>'}
      <header><img src="${base}img/ipam-salud.png" alt="IPAM Salud"><div><h1>Comprobante de entrega</h1><p>Programa de medicamentos para tratamientos crónicos</p></div>
        <div class="num"><b>${c.id ? "N.º " + numero(c.id) : "Sin emitir"}</b><span>${copia}</span></div></header>
      <dl><div><dt>Afiliado</dt><dd>${esc(titulo(c.afiliado))}</dd></div><div><dt>N.º de afiliado</dt><dd>${esc(c.nro_afiliado)}</dd></div>
        <div><dt>Domicilio de entrega</dt><dd>${esc(c.direccion) || "—"}</dd></div><div><dt>Fecha de entrega</dt><dd>${fecha(c.fecha)}${c.horario ? ` <span style="font-weight:400;font-size:9.5pt">(${esc(c.horario)})</span>` : ""}</dd></div></dl>
      <table><thead><tr><th style="width:37%">Medicamento autorizado</th><th>Producto que se entrega</th><th class="c">Cajas</th><th class="c">Cobertura</th></tr></thead>
        <tbody>${c.items.map(i => { const a = pedido(i.pres), p = producto(i.prod); return `<tr><td><b>${esc(a.droga)}</b><small>${esc(a.forma)}</small></td><td>${esc(p.marca)}<small>${esc([p.detalle, p.lab && "Laboratorio " + p.lab].filter(Boolean).join(" · "))}</small></td><td class="c">${i.cajas}</td><td class="c cob">${i.cobertura ? +i.cobertura + " %" : "—"}</td></tr>`; }).join("")}</tbody>
        <tfoot><tr><td colspan="2">Total de cajas</td><td class="c">${total}</td><td></td></tr></tfoot></table>
      <p class="nota">${todo100 ? "Medicamentos con cobertura del 100 %: se entregan sin cargo. " : ""}La marca y la cantidad por caja pueden ser distintas a las de la autorización: es siempre la misma droga, en la misma concentración y forma farmacéutica.</p>
      <div class="firma"><h2>Recibí conforme</h2><p>Controlá que las cajas y las cantidades coincidan con el detalle antes de firmar.</p>
        <div class="ren"><div>Firma</div><div>Aclaración</div><div>DNI</div><div>Vínculo con el afiliado</div><div>Fecha y hora</div></div></div>
      <footer><span>IPAM Salud · Sarmiento 3125, Rosario · ipam.com.ar<br>Consultas por WhatsApp: 341 503-3943</span><span style="text-align:right">Documento no válido como factura</span></footer></section>`;
  }
  const html = (c, base) => `<!DOCTYPE html><html lang="es"><head><meta charset="utf-8"><title>Comprobante de entrega ${c.id ? numero(c.id) : "(vista previa)"}</title><style>${CSS}</style></head><body>${
    (c.id ? ["Para el afiliado", "Copia firmada"] : ["Para el afiliado"]).map(x => hoja(c, x, base)).join("")}</body></html>`;
  return {html, numero, producto, pedido};
})();
