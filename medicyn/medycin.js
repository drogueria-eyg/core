/* ===== IPAM Salud - Medycin · encabezado común del módulo =====
   Lo usan la gestión de afiliados y los crónicos del Anexo II C (y lo que se sume
   a la sección), para que todas se vean y se naveguen igual. Necesita
   assets/core.js (EYG) y medycin.css.

   MEDYCIN.encabezado(perfil, activa) → HTML del encabezado.
     activa: "tablero" | "afiliados" | "medy" | "cronicos" | "entregas" | "compras" | "portal".
     También empieza a registrar el uso (medicyn_actividad_registrar): un "ingreso"
     cuando alguien vuelve después de 30 minutos sin usar el módulo, la pantalla
     que abre y, cada minuto mientras la tiene a la vista, que sigue conectado.
   MEDYCIN.ficha(nro): la pantalla avisa qué ficha está mirando (null al salir de ella).
   MEDYCIN.antesDeSalir: función opcional de la pantalla; si devuelve false, no
     se sale (por ejemplo, cuando hay cambios sin guardar).

   Quién ve qué en el menú: el equipo de Medycin (rol "medycin") ve el tablero y
   la gestión de afiliados. Administración y Dirección ven todas las pantallas y
   un enlace para volver al panel del Core. */
window.MEDYCIN = (function(){
  const PANTALLAS = [
    {k: "tablero", t: "Tablero", href: "tablero.html", roles: ["admin", "direccion", "medycin"]},
    {k: "afiliados", t: "Afiliados", href: "afiliados.html", roles: ["admin", "direccion", "medycin"]},
    {k: "medy", t: "Asistente Medy", href: "medy.html", roles: ["admin", "direccion", "medycin"]},
    {k: "cronicos", t: "Crónicos · Anexo II C", href: "index.html", roles: ["admin", "direccion"]},
    {k: "entregas", t: "Entregas", href: "entregas.html", roles: ["admin", "direccion"]},
    {k: "compras", t: "Compras", href: "compras.html", roles: ["admin", "direccion"]},
    {k: "portal", t: "Portal del afiliado", href: "portal.html", roles: ["admin", "direccion"]},

  ];
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
  const staff = p => !!p && (p.rol === "admin" || p.rol === "direccion");

  function encabezado(perfil, activa){
    if (perfil) setTimeout(() => empezar(activa), 0);
    const vis = perfil ? PANTALLAS.filter(x => x.roles.includes(perfil.rol) || staff(perfil)) : [];
    const nav = vis.length > 1
      ? `<nav class="mx-nav">${vis.map(x => `<a href="${x.href}" class="${x.k === activa ? "on" : ""}">${esc(x.t)}</a>`).join("")}</nav>` : "";
    const der = perfil ? `<div class="mx-der">
        <div class="mx-u">${esc(perfil.nombre || perfil.email)}<small>${staff(perfil) ? "Administración" : "IPAM Salud - Medycin"}</small></div>
        ${staff(perfil) ? `<a class="mx-bt" href="../">Volver al panel</a>` : ""}
        <button class="mx-bt" type="button" onclick="MEDYCIN.salir()">Salir</button></div>` : "";
    return `<header class="mx-top"><div class="mx-in">
      <a class="mx-marca" href="${vis.length ? vis[0].href : "afiliados.html"}"><img src="img/isotipo.png" alt="">
        <div><div class="t">IPAM Salud - Medycin</div><div class="n">Gestión de afiliados</div></div></a>
      ${nav}${der}</div></header>`;
  }

  /* ---------- registro de uso ---------- */
  const ACT = {pantalla: null, nro: null, iniciado: false, cola: Promise.resolve()};
  function registrar(tipo){
    try { localStorage.setItem("mx-ult", String(Date.now())); } catch (e) {}
    const args = {p_tipo: tipo, p_pantalla: ACT.pantalla, p_nro: ACT.nro};
    // De a uno y en orden; si falla, no molesta a la pantalla.
    ACT.cola = ACT.cola.then(() => EYG.supa().rpc("medicyn_actividad_registrar", args)).then(() => {}, () => {});
  }
  function empezar(pantalla){
    if (ACT.iniciado) return;
    ACT.iniciado = true; ACT.pantalla = pantalla;
    const ult = +localStorage.getItem("mx-ult") || 0;
    if (Date.now() - ult > 30 * 60e3) registrar("ingreso");
    registrar("pantalla");
    setInterval(() => { if (document.visibilityState === "visible") registrar("latido"); }, 60e3);
    document.addEventListener("visibilitychange", () => { if (document.visibilityState === "visible") registrar("latido"); });
  }
  function ficha(nro){
    nro = nro ? String(nro) : null;
    if (nro === ACT.nro) return;
    ACT.nro = nro;
    if (ACT.iniciado) registrar(nro ? "ficha" : "latido");
  }

  async function salir(){
    if (typeof MEDYCIN.antesDeSalir === "function" && MEDYCIN.antesDeSalir() === false) return;
    try { await EYG.supa().auth.signOut(); } catch (e) {}
    location.replace("ingreso.html");
  }

  /* Stock disponible (físico menos lo vendido sin entregar) y en camino, en vivo desde Odoo, por variante de
     producto = id del catálogo. Lo usan Compras y Entregas. → {stk: {id: {fis, comp, disp}}, camino: {id: [{n, prov, oc, llega}]}} */
  const DIAS_COMPROMISO = 10;
  async function stock(ids){
    const stk = {}, camino = {};
    if (!ids.length) return {stk, camino};
    const odoo = async (model, method, args, kw) => { const r = await EYG.rpc(model, method, args, kw || {}); return (r && r.result) || r || []; };
    const corte = new Date(Date.now() - DIAS_COMPROMISO * 864e5).toISOString().slice(0, 10);
    const [prods, ventas, compras] = await Promise.all([
      odoo("product.product", "read", [ids, ["qty_available"]]),
      odoo("sale.order.line", "read_group", [[["product_id", "in", ids], ["order_id.state", "=", "sale"], ["order_id.delivery_status", "in", ["pending", "partial"]], ["order_id.date_order", ">=", corte]],
        ["product_uom_qty:sum", "qty_delivered:sum"], ["product_id"]], {lazy: false}),
      // En camino: sólo órdenes de los últimos 60 días (una vieja sin recibir es una orden abandonada, no mercadería que viene).
      odoo("purchase.order.line", "search_read", [[["product_id", "in", ids], ["order_id.state", "in", ["purchase", "done"]], ["order_id.date_order", ">=", new Date(Date.now() - 60 * 864e5).toISOString().slice(0, 10)]]],
        {fields: ["product_id", "product_qty", "qty_received", "partner_id", "order_id", "date_planned"], limit: 5000})]);
    ids.forEach(id => { stk[id] = {fis: 0, comp: 0, disp: 0}; camino[id] = []; });
    (prods || []).forEach(p => { if (stk[p.id]) stk[p.id].fis = +p.qty_available || 0; });
    (ventas || []).forEach(r => { const id = r.product_id && r.product_id[0]; const c = (r.product_uom_qty || 0) - (r.qty_delivered || 0); if (stk[id] && c > 0) stk[id].comp += c; });
    ids.forEach(id => { const s = stk[id]; s.disp = Math.round((s.fis - s.comp) * 100) / 100; });
    (compras || []).forEach(l => { const id = l.product_id && l.product_id[0], f = (l.product_qty || 0) - (l.qty_received || 0);
      if (camino[id] && f > 0) camino[id].push({n: f, prov: l.partner_id ? l.partner_id[1] : "", oc: l.order_id ? l.order_id[1] : "", llega: l.date_planned}); });
    return {stk, camino};
  }

  return {encabezado, salir, stock, ficha, antesDeSalir: null};
})();
