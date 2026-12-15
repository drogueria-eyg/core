/* ===== IPAM Salud - Medycin · encabezado común del módulo =====
   Lo usan la gestión de afiliados y los crónicos del Anexo II C (y lo que se sume
   a la sección), para que todas se vean y se naveguen igual. Necesita
   assets/core.js (EYG) y medycin.css.

   MEDYCIN.encabezado(perfil, activa) → HTML del encabezado.
     activa: "afiliados" | "cronicos" | "portal".
   MEDYCIN.antesDeSalir: función opcional de la pantalla; si devuelve false, no
     se sale (por ejemplo, cuando hay cambios sin guardar).

   Quién ve qué en el menú: el equipo de Medycin (rol "medycin") sólo tiene la
   gestión de afiliados, así que no ve menú. Administración y Dirección ven las
   tres pantallas y un enlace para volver al panel del Core. */
window.MEDYCIN = (function(){
  const PANTALLAS = [
    {k: "afiliados", t: "Afiliados", href: "afiliados.html", roles: ["admin", "direccion", "medycin"]},
    {k: "cronicos", t: "Crónicos · Anexo II C", href: "index.html", roles: ["admin", "direccion"]},
    {k: "portal", t: "Portal del afiliado", href: "portal.html", roles: ["admin", "direccion"]},
  ];
  const esc = s => String(s == null ? "" : s).replace(/[&<>"']/g, c => ({"&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"}[c]));
  const staff = p => !!p && (p.rol === "admin" || p.rol === "direccion");

  function encabezado(perfil, activa){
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

  async function salir(){
    if (typeof MEDYCIN.antesDeSalir === "function" && MEDYCIN.antesDeSalir() === false) return;
    try { await EYG.supa().auth.signOut(); } catch (e) {}
    location.replace("ingreso.html");
  }

  return {encabezado, salir, antesDeSalir: null};
})();
