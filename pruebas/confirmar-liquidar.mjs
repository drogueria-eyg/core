/* ¿El botón Liquidar muestra algo y avanza?
   Esta prueba EJECUTA la confirmación de la pantalla de Dirección con un navegador de juguete.
   Existe porque el confirm() del navegador se puede silenciar ("no permitir más diálogos a esta
   página"): desde entonces se responde NO solo y el botón parece no hacer nada, sin ningún aviso.
   Fede vio exactamente eso en octubre. No usa red: no toca Odoo. */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let fallas = 0;
const ok  = m => console.log("  ✓ " + m);
const mal = m => { console.log("  ✗ " + m); fallas++; };
const probar = (cond, m) => cond ? ok(m) : mal(m);

/* ── navegador de juguete ── */
const elementos = {};
const nodo = (id) => ({
  id: id || "", innerHTML: "", outerHTML: "", textContent: "", value: "", checked: false,
  style: {}, dataset: {}, classList: { add(){}, remove(){}, toggle(){}, contains:()=>false },
  appendChild(c) { if (c && c.id) elementos[c.id] = c; return c; },
  addEventListener(){}, removeEventListener(){}, setAttribute(){}, removeAttribute(){},
  remove() { if (this.id) delete elementos[this.id]; }, focus(){}, click(){},
  querySelector: () => null, querySelectorAll: () => [],
});
globalThis.window = globalThis;
try { Object.defineProperty(globalThis, "navigator", { value: { userAgent: "node" }, configurable: true }); } catch {}
globalThis.location = { search: "", href: "", pathname: "/", origin: "https://www.drogueriaeyg.com.ar" };
globalThis.localStorage = { getItem: () => null, setItem(){}, removeItem(){} };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.document = {
  getElementById: id => elementos[id] || null,
  createElement: () => nodo(), body: nodo("body"), head: nodo("head"),
  querySelector: () => null, querySelectorAll: () => [], addEventListener(){}, createTextNode: () => nodo(),
};
globalThis.supabase = { createClient: () => ({ from: () => ({ select: () => ({}) }), auth: {} }) };
globalThis.alert = () => {};
/* si alguien vuelve a poner un confirm() en el camino de liquidar, que la prueba lo note */
let confirmLlamado = 0;
globalThis.confirm = () => { confirmLlamado++; return false; };

/* ── core.js arma EYG (sin red) ── */
new Function(fs.readFileSync(path.join(RAIZ, "assets/core.js"), "utf8"))();
if (!globalThis.EYG) { console.log("✗ core.js no expuso EYG"); process.exit(1); }
EYG.rpc = async () => { throw new Error("esta prueba no usa la red"); };
EYG.argToday = () => "2026-11-30";
/* el arranque de la pantalla pide sesión: se le da una de juguete para que no abra el login */
EYG.requireAuth = async () => ({ nombre: "Prueba", email: "prueba@eyg", rol: "direccion" });
if (EYG.guard) EYG.guard = async () => true;
/* el arranque sin navegador real deja ruido suelto; lo que importa es lo que la prueba afirma */
process.on("uncaughtException", e => console.log("  (ruido del arranque: " + e.message + ")"));
process.on("unhandledRejection", e => console.log("  (ruido del arranque: " + (e && e.message) + ")"));

/* ── las funciones de la pantalla, sin ejecutar su arranque ── */
const html = fs.readFileSync(path.join(RAIZ, "comercial/comerciales.html"), "utf8");
const script = [...html.matchAll(/<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]).join("\n;\n");
/* Ojo: las async function declaradas dentro de un try NO se ven desde afuera del bloque
   (sólo las function comunes se izan). Hay que juntarlas adentro, al final del try. */
let arranque = null;
const traer = new Function("EYGLIQ",
  "var __o={err:null}; try{" + script + "\n" +
  " __o.lqConfirmar=lqConfirmar; __o.lqLiquidar=lqLiquidar; __o.lqPagado=lqPagado;" +
  " __o.lqReabrir=lqReabrir; __o.lqCerrarWin=lqCerrarWin; __o.COMI=COMI;" +
  "}catch(e){ __o.err=e; } return __o;");
const F = traer({ calcularMes: async () => { throw new Error("CENTINELA"); } });
arranque = F.err;

console.log("\nLA CONFIRMACIÓN DE LIQUIDAR (sin red)\n");
probar(typeof F.lqConfirmar === "function", "lqConfirmar existe");
probar(typeof F.lqLiquidar === "function", "lqLiquidar existe");
if (typeof F.lqConfirmar !== "function") { console.log("\n⚠ no puedo seguir"); process.exit(1); }

const cuerpo = () => (elementos.lqHost && elementos.lqHost.innerHTML) || "";

/* 1 · la ventana se dibuja y trae los dos botones */
let p = F.lqConfirmar("Título", "<p>texto</p>", "Dale", false);
probar(cuerpo().includes("Título"), "muestra el título");
probar(cuerpo().includes("<p>texto</p>"), "muestra el cuerpo");
probar(cuerpo().includes('onclick="_lqResp(true)"'), "dibuja el botón que confirma");
probar(cuerpo().includes('onclick="_lqResp(false)"'), "dibuja el botón que cancela");
probar(cuerpo().includes("Dale"), "el botón dice lo que le pasaron");
probar(typeof window._lqResp === "function", "_lqResp quedó al alcance del botón");

/* 2 · apretar el botón resuelve que sí */
window._lqResp(true);
probar(await p === true, "apretar Confirmar devuelve sí");

/* 3 · cancelar devuelve no y cierra */
p = F.lqConfirmar("T", "", "Dale", false);
window._lqResp(false);
probar(await p === false, "apretar Cancelar devuelve no");
probar(!elementos.lqHost, "cancelar cierra la ventana");

/* 4 · cerrar con la ✕ también vale como cancelar (y no se cuelga) */
p = F.lqConfirmar("T", "", "Dale", false);
F.lqCerrarWin();
probar(await p === false, "cerrar la ventana vale como cancelar");

/* 5 · no se resuelve dos veces */
p = F.lqConfirmar("T", "", "Dale", false);
const r = window._lqResp;
r(true); r(false);
probar(await p === true, "la primera respuesta es la que vale");

/* 6 · el camino completo: Liquidar octubre llega al cálculo */
if (F.COMI) {
  F.COMI.curM = "2026-11";
  F.COMI.sellers = [{ uid: 18, name: "Natividad Sanchez" }];
  F.COMI.monthly = { 18: { "2026-10": 116504966.9, "2026-11": 90000000 } };
  F.COMI.ticket = { 18: 300000 };
  F.COMI.cierres = {};
  F.COMI.cerrados = [];
}
const tarea = F.lqLiquidar("2026-10");
await new Promise(r => setTimeout(r, 0));
probar(cuerpo().includes("Liquidar · octubre 26") || cuerpo().includes("Liquidar ·"),
  "Liquidar octubre PREGUNTA en pantalla (no en un diálogo del navegador)");
probar(confirmLlamado === 0, "no usa el confirm() del navegador, que se puede silenciar");
if (typeof window._lqResp === "function") window._lqResp(true);
await tarea;
probar(!cuerpo().includes("_lqResp"), "después de confirmar, la ventana deja de preguntar y trabaja");

/* 7 · un mes en curso avisa, y un domingo también */
EYG.argToday = () => "2026-11-29"; /* domingo */
if (F.COMI) F.COMI.curM = "2026-11";
const t2 = F.lqLiquidar("2026-11");
await new Promise(r => setTimeout(r, 0));
probar(cuerpo().includes("mes en curso"), "avisa cuando el mes todavía está abierto");
probar(cuerpo().includes("domingo"), "avisa cuando se liquida un fin de semana");
if (typeof window._lqResp === "function") window._lqResp(false);
await t2;

/* 8 · sin la LISTA de comerciales no pregunta ni calcula: avisa, y ni molesta a Odoo.
   Así se congeló octubre vacío el 27/11/2026, en $0 y con cero comerciales. */
EYG.argToday = () => "2026-11-30";
let viajes = 0;
EYG.rpc = async () => { viajes++; throw new Error("esta prueba no usa la red"); };
if (F.COMI) { F.COMI.sellers = []; F.COMI.monthly = {}; }
const t3 = F.lqLiquidar("2026-10");
await new Promise(r => setTimeout(r, 0));
probar(cuerpo().includes("lista de comerciales"), "sin comerciales en pantalla avisa en vez de congelar un mes vacío");
probar(!cuerpo().includes("_lqResp"), "y no pregunta: no hay nada que confirmar");
probar(viajes === 0, "y ni le pregunta a Odoo: no hay a quién liquidar");
await t3;

/* 9 · la pantalla sin el mes pero Odoo CON facturación: se la pide y sigue.
   Es la salida al paso ciego del 24/12/2026: el cartel decía "esperá a que cargue" y no había
   forma de liquidar noviembre aunque Odoo tuviera el mes entero facturado. */
if (F.COMI) { F.COMI.sellers = [{ uid: 18, name: "Natividad Sanchez" }]; F.COMI.monthly = {}; F.COMI.excl = []; }
viajes = 0;
EYG.rpc = async (model, method, args) => {   // facturas con datos, notas de crédito sin nada
  viajes++;
  const mt = ((args && args[0]) || []).find(d => Array.isArray(d) && d[0] === "move_id.move_type");
  return (mt && mt[2] === "out_refund") ? [{ __count: 0, price_subtotal: 0 }]
                                        : [{ __count: 123, price_subtotal: 96039953.49 }];
};
const t4 = F.lqLiquidar("2026-11");
await new Promise(r => setTimeout(r, 30));
probar(viajes > 0, "si la pantalla no tiene el mes, se lo pregunta a Odoo");
probar(((F.COMI.monthly[18] || {})["2026-11"]) === 96039953.49, "y guarda el facturado neto que vino de Odoo");
probar(cuerpo().includes("_lqResp"), "con los datos a la vista, PREGUNTA en vez de dejar sin salida");
if (typeof window._lqResp === "function") window._lqResp(false);
await t4;

/* 10 · la pantalla sin el mes y Odoo TAMPOCO: ahí sí se corta, diciendo la verdad */
if (F.COMI) F.COMI.monthly = {};
EYG.rpc = async () => [{ __count: 0, price_subtotal: 0 }];
const t5 = F.lqLiquidar("2026-11");
await new Promise(r => setTimeout(r, 30));
probar(cuerpo().includes("Odoo no tiene facturación"), "si Odoo tampoco tiene el mes, lo dice y no congela nada");
probar(!cuerpo().includes("_lqResp"), "y tampoco pregunta");
await t5;

/* 11 · si la consulta a Odoo falla, el cartel muestra el motivo (no "esperá a que cargue") */
if (F.COMI) F.COMI.monthly = {};
EYG.rpc = async () => { throw new Error("sesión vencida"); };
const t6 = F.lqLiquidar("2026-11");
await new Promise(r => setTimeout(r, 30));
probar(cuerpo().includes("sesión vencida"), "si la lectura falla, el aviso dice por qué");
probar(!cuerpo().includes("_lqResp"), "y no pregunta");
await t6;

if (arranque) console.log("\n  (el arranque de la pantalla cortó en: " + arranque.message + " — esperable sin navegador real)");
console.log("\n" + (fallas ? "⚠ " + fallas + " falla(s)" : "✓ la confirmación de Liquidar funciona sin depender del navegador"));
process.exit(fallas ? 1 : 0);
