/* El motor NO puede guardar un cierre vacío.
   El 27/11/2026 octubre quedó congelado con cero comerciales y $0: la pantalla todavía no había
   cargado la facturación, así que las cinco quedaron "excluidas por no facturar", el motor
   devolvió una lista vacía y `cierreGuardar` la guardó como si fuera un cierre legítimo.
   Un mes congelado en falso se ve igual que uno liquidado bien, y nadie se entera.
   Esta prueba cierra esa puerta en el motor, donde protege a cualquier pantalla.
   No usa red: el candado actúa antes de hablar con Odoo. */
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const RAIZ = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
let fallas = 0;
const probar = (cond, m) => cond ? console.log("  ✓ " + m) : (console.log("  ✗ " + m), fallas++);

/* navegador mínimo, lo justo para que carguen core.js y liquidacion.js */
const nodo = () => ({ style:{}, dataset:{}, innerHTML:"", value:"", checked:false, textContent:"",
  classList:{ add(){}, remove(){}, toggle(){} }, appendChild(){}, addEventListener(){},
  setAttribute(){}, removeAttribute(){}, remove(){}, focus(){},
  querySelector:()=>null, querySelectorAll:()=>[] });
globalThis.window = globalThis;
try { Object.defineProperty(globalThis, "navigator", { value:{ userAgent:"node" }, configurable:true }); } catch {}
globalThis.location = { search:"", href:"", pathname:"/", origin:"https://www.drogueriaeyg.com.ar" };
globalThis.localStorage = { getItem:()=>null, setItem(){}, removeItem(){} };
globalThis.sessionStorage = globalThis.localStorage;
globalThis.document = { getElementById:()=>null, createElement:nodo, body:nodo(), head:nodo(),
  querySelector:()=>null, querySelectorAll:()=>[], addEventListener(){}, createTextNode:()=>nodo() };
globalThis.supabase = { createClient: () => ({ from:()=>({ select:()=>({}) }), auth:{} }) };

new Function(fs.readFileSync(path.join(RAIZ, "assets/core.js"), "utf8"))();
if (!globalThis.EYG) { console.log("✗ core.js no expuso EYG"); process.exit(1); }
/* si el candado fallara, esto avisa: significa que llegó a querer escribir en Odoo */
let tocoLaRed = 0;
EYG.rpc = async () => { tocoLaRed++; throw new Error("LLEGÓ A LA RED"); };
new Function(fs.readFileSync(path.join(RAIZ, "assets/liquidacion.js"), "utf8"))();
if (!globalThis.EYGLIQ) { console.log("✗ liquidacion.js no expuso EYGLIQ"); process.exit(1); }

const porQue = async (data, que) => {
  const antes = tocoLaRed;
  try { await EYGLIQ.cierreGuardar("2026-10", data); return { guardo:true, red:tocoLaRed>antes }; }
  catch (e) { return { guardo:false, msg:e.message, red:tocoLaRed>antes }; }
};

console.log("\nUN CIERRE VACÍO NO SE GUARDA (sin red)\n");

/* 1 · cero comerciales: el caso exacto del 27/11 */
let r = await porQue({ mes:"2026-10", comerciales:[] });
probar(!r.guardo, "con cero comerciales se niega a guardar");
probar(!r.red, "y se niega ANTES de escribir en Odoo");
probar(/ninguna comercial/i.test(r.msg || ""), "explica que el cálculo no devolvió ninguna comercial");
probar(/cargar|recarg/i.test(r.msg || ""), "y dice qué hacer: esperar o recargar la pantalla");

/* 2 · sin la lista siquiera */
r = await porQue({ mes:"2026-10" });
probar(!r.guardo, "sin lista de comerciales tampoco guarda");

/* 3 · comerciales cargadas pero todas en cero */
r = await porQue({ mes:"2026-10", comerciales:[{ nombre:"X", comiFinal:0 }, { nombre:"Y", comiFinal:0 }] });
probar(!r.guardo, "con todas las comisiones en $0 tampoco guarda");
probar(/\$0/.test(r.msg || ""), "explica que el total daría $0");

/* 4 · un cierre legítimo SÍ pasa el candado y sigue su camino hacia Odoo */
r = await porQue({ mes:"2026-10", comerciales:[{ nombre:"Natividad", comiFinal:2136157.08 }] });
probar(r.red, "un cierre con comisiones reales pasa el candado y llega a Odoo");
probar(!/ninguna comercial|\$0/.test(r.msg || ""), "y no lo frena por vacío");

console.log("\n" + (fallas ? "⚠ " + fallas + " falla(s)" : "✓ el motor ya no puede congelar un mes vacío"));
process.exit(fallas ? 1 : 0);
