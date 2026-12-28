/* ===== Mercado Libre · «¿Conviene?» (28/12/2026) ===========================================
   Diego: «un módulo que nos permita elegir un producto, poner un precio de venta o que nos estime uno, teniendo en
   cuenta todo lo que nos está descontando ML; nosotros cargamos el costo y nos dice si conviene o no y qué margen,
   para estimar todo ANTES de traerlo». Sólo lectura: no publica, no cambia precios, no guarda nada en ML.

   DE DÓNDE SALE CADA DESCUENTO (probado contra 462 ventas ya liquidadas, 20/11 al 28/12/2026):
   - Cargo por vender y 3 cuotas: listing_prices de ML para la categoría (igual a lo cobrado, salvo promos donde cobra menos).
   - Costo por unidad (< $33.000): tabla oficial por PESO, mercadolibre.com.ar/ayuda/49926. listing_prices devuelve
     sólo el mínimo de cada tramo: por eso el estimador de ML da de menos.
   - Envío (≥ $33.000): shipping_options/free con peso y medidas. Tiene dos escalones según el precio AL QUE SE VENDE
     (corte en $50.000), y ML lo cobra por cada unidad vendida.
   - Impuestos que la cuenta no recupera: percepciones de la última factura cerrada + retenciones de las ventas liquidadas.
   - Adelanto del dinero: 2,98 % de lo que deposita ML (reporte «Dinero liberado», 18, 22 y 23/12/2026).
   Usa del módulo: D, fn, fnEyg, esc, pctN, paramsCuenta, costoItem. */
const CV = { q:"", res:null, busc:false, err:"", sel:null, cats:[], cat:"", modo:"estimar", tipo:"cl",
  costo:"", un:"1", peso:"", al:"", an:"", la:"", precio:"", mer:"", mer2:"", mer3:"", todas:false, busq:"", meta:"", pub:"", adel:true,
  tar:{}, env:{}, tasas:null, propia:null, pesoDe:"" };
const CV_ADELANTO = 2.98, CV_SUELTOS = 0.15;   // sueltos: lo que ML factura aparte y no es adelanto ni Full ($45.000 en diciembre)
const CV_FIJO = [[.3,1330,2740,3320],[.5,1370,2760,3340],[1,1390,2780,3360],[1.5,1410,2800,3380],[2,1430,2820,3400],[3,1450,2860,3470],[4,1470,2910,3520],[5,1500,3040,3670],[8,1520,3130,3760],[10,1560,3180,3910],[13,1590,3220,4020],[15,1620,3280,4060],[20,1640,3320,4100],[25,1660,3380,4170],[30,1680,3410,4210],[40,1700,3440,4250],[50,1720,3460,4300],[60,1740,3480,4320],[70,1760,3510,4350],[80,1780,3530,4370],[90,1800,3560,4400],[100,1820,3580,4420],[120,1840,3600,4450],[140,1860,3620,4470],[160,1880,3650,4500],[180,1900,3680,4520],[1e9,1920,3700,4550]];
const cvP = n => n==null || !isFinite(n) ? "—" : (n<0?"-":"") + "$" + Math.abs(Math.round(n)).toLocaleString("es-AR");
/* «12.000», «12.000,50», «12000.5» → número */
function cvN(t){ let s = String(t==null?"":t).replace(/[$\s]/g,""); if(!s) return null;
  if(s.includes(",")) s = s.replace(/\./g,"").replace(",","."); else if(/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g,"");
  const n = parseFloat(s); return isFinite(n) && n>=0 ? n : null; }
/* kilos, centímetros y porcentajes: el punto es decimal («1.250» kg = 1,25), no de miles */
function cvD(t){ const n = parseFloat(String(t==null?"":t).replace(",",".")); return isFinite(n) && n>=0 ? n : null; }
const cvInv = async rutas => ((await fnEyg("investigar",{ rutas })).res)||[];

/* ---------- la cuenta (única; la pantalla no calcula nada por su lado) ---------- */
function cvKg(o){ return Math.max(o.kg||0, (o.al&&o.an&&o.la) ? o.al*o.an*o.la/4000 : 0); }
function cvCuenta(p, tipo, o){
  const T = o.tasas, com = p*o.tar.cl/100, cuo = tipo==="pr" ? p*o.tar.cu/100 : 0;
  const fijo = p>=33000 ? 0 : CV_FIJO.find(r=>cvKg(o)<=r[0])[p>=24000?3:p>=15000?2:1];
  const env = p>=33000 ? (p<50000 ? o.env.bajo : o.env.alto) : 0;
  const ret = p*T.ret/100, iva = p*T.iva/100, iibb = p*T.iibb/100;
  const neto = p - com - cuo - fijo - env - ret;                       // lo que ML deposita
  const adel = o.adel ? Math.max(0,neto)*CV_ADELANTO/100 : 0, sueltos = p*CV_SUELTOS/100, pub = p*(o.pub||0)/100;
  const desc = com+cuo+fijo+env+ret+iva+iibb+adel+sueltos+pub;
  const queda = p - desc, gan = queda - o.costo;
  return { p, com, cuo, fijo, env, ret, iva, iibb, adel, sueltos, pub, desc, queda, gan, m: p ? gan/p*100 : null };
}
const cvPaso = p => p<50000 ? 10 : p<200000 ? 50 : 100;
/* el precio más bajo que deja ese margen (el margen no sube parejo: hay saltos en 15, 24, 33 y 50 mil) */
function cvPrecioPara(m, tipo, o){ const hasta = Math.max(400000, o.costo*6); for(let p=500; p<hasta; p+=cvPaso(p)) if(cvCuenta(p,tipo,o).m >= m) return p; return null; }
/* sin pasar del más barato del mercado, el precio que deja más plata */
function cvMejorHasta(tope, tipo, o){ return [tope,49990,32990,23990,14990].filter(p=>p<=tope).map(p=>cvCuenta(p,tipo,o)).reduce((a,b)=>b.gan>a.gan+1?b:a).p; }
function cvZona(p, tipo, o){ const g = cvCuenta(p,tipo,o).gan;
  for(const c of [50000,33000,24000,15000]) if(p>=c && p<c*1.3){ const b=cvCuenta(c-10,tipo,o); if(b.gan>g+1 && b.gan>0) return { p:c-10, gan:b.gan }; } return null; }
const cvCostoMax = (p, m, tipo, o) => cvCuenta(p,tipo,o).queda - p*m/100;
function cvDecidir(tipo, o){
  const pObj = cvPrecioPara(o.meta,tipo,o), pMin = cvPrecioPara(o.min,tipo,o);
  let p = o.modo==="mio" ? o.precio : o.mer ? cvMejorHasta(o.mer,tipo,o) : pObj;
  if(!p) return { pObj, pMin, c:null };
  const c = cvCuenta(p,tipo,o), caro = o.modo==="mio" && o.mer && p>o.mer;
  const v = c.gan<0 ? "pierde" : c.m<o.min-0.05 ? "no" : c.m<o.meta-0.05 ? "justo" : "si";
  return { pObj, pMin, c, v, caro, zona:cvZona(p,tipo,o), cMin:cvCostoMax(p,o.min,tipo,o), cObj:cvCostoMax(p,o.meta,tipo,o) };
}

/* ---------- datos ---------- */
async function cvTasas(){
  if(CV.tasas) return CV.tasas;
  const hoy = hoyAR(), from = sumaDias(hoy,-21);   // 21 días: las retenciones se estabilizaron el 5/12/2026 (antes eran mucho más bajas)
  try{
    const [g, v] = await Promise.all([ fn("ganancias",{from,to:hoy}), fn("ventas",{from,to:hoy}) ]);
    const x = g.data||{}, F = +x.facturacion||0, L = (v.filas||[]).filter(z=>+z.neto>0 && +z.precio>0);
    const vta = L.reduce((a,z)=>a+(+z.precio),0), ret = L.reduce((a,z)=>a+(+z.retencion||0),0), e = x.percepEstTasa;
    const iva = e ? +e.iva : F ? (+x.percepNoRecupIVA||0)/F*100 : 0, iibb = e ? +e.iibb : F ? ((+x.percepNoRecupIIBB||0)-(+x.retencionIIBB||0))/F*100 : 0;
    if(!(vta>0) || !(iva>0)) throw new Error("sin ventas liquidadas");
    CV.tasas = { iva, iibb, ret:ret/vta*100, n:L.length, pub:F ? (+x.publicidad||0)/F*100 : 0, medido:true };
  }catch(err){ CV.tasas = { iva:8.51, iibb:0.66, ret:2.86, n:0, pub:0, medido:false }; }   // medición del 28/12/2026
  return CV.tasas;
}
async function cvTarifa(cat){
  if(!cat) return null; if(CV.tar[cat]) return CV.tar[cat];
  const b = "/sites/MLA/listing_prices?price=40000&category_id="+cat+"&listing_type_id=";
  let r = []; try{ r = await cvInv([b+"gold_special", b+"gold_pro&tags=3x_campaign"]); }catch(e){}
  const d = x => { const y = x && x.status===200 ? (Array.isArray(x.body)?x.body[0]:x.body) : null; return y && y.sale_fee_details; }, a = d(r[0]), z = d(r[1]);
  if(a && +a.percentage_fee>0) return CV.tar[cat] = { cl:+a.percentage_fee, cu: z ? +z.financing_add_on_fee : 8.5, de:"tarifa de ML para la categoría" };
  const f = await EYG.supa().from("ml_competencia").select("cargos_hoy").eq("categoria",cat).not("cargos_hoy","is",null).order("ts",{ascending:false}).limit(1);
  const c = f.data && f.data[0] && f.data[0].cargos_hoy;
  return c ? (CV.tar[cat] = { cl:+c.pct-(+c.cuotas||0), cu:8.5, de:"lo que ML cobra en una publicación nuestra de esa categoría" }) : null;
}
async function cvEnvio(){
  const g = Math.ceil((cvD(CV.peso)||0)*1000), d = [CV.al,CV.an,CV.la].map(x=>Math.ceil(cvD(x)||0)); if(!g) return null;
  const md = d.every(x=>x>0) ? d.join("x") : "1x1x1", k = md+","+g; if(CV.env[k]) return CV.env[k];
  const u = p => `/users/388506830/shipping_options/free?dimensions=${k}&verbose=true&item_price=${p}&listing_type_id=gold_special&mode=me2&condition=new&logistic_type=xd_drop_off`;
  const r = await cvInv([u(40000),u(60000)]), c = x => x && x.body && x.body.coverage ? +x.body.coverage.all_country.list_cost : null;
  const e = { bajo:c(r[0]), alto:c(r[1]) }; if(e.bajo==null || e.alto==null) throw new Error("Mercado Libre no devolvió el costo de envío para esas medidas");
  return CV.env[k] = e;
}
/* ML ordena el catálogo a su manera (Pediasure 400 g de vainilla salía en el puesto 16): traemos hasta 150 fichas y las
   ordenamos nosotros por lo que se escribió. Los números (400, 850, 1.2) pesan más; «x», «de», «gr» no cuentan. */
const CV_NADA = new Set("x de del la el los las en con por para y g gr grs gramo gramos kg ml cc u un unidad unidades lata latas".split(" "));
const cvPal = t => String(t||"").normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/([a-z])(\d)/g,"$1 $2").replace(/(\d)([a-z])/g,"$1 $2").split(/[^a-z0-9]+/).filter(w=>w && !CV_NADA.has(w));
function cvOrden(q, L){
  const Q = [...new Set(cvPal(q))], pack = /pack|combo|caja|\bx\s*\d+\s*(u|un|latas?)\b/i.test(q);
  const esta = (w, S) => /^\d/.test(w) ? S.includes(w) : S.some(s=>s===w || (w.length>=4 && s.startsWith(w)) || (s.length>=4 && w.startsWith(s)));
  return L.map((p,i)=>{ const N = cvPal(p.name), A = N.concat((p.attributes||[]).flatMap(a=>cvPal(a.value_name))); let pt = 0, van = 0;
    for(const w of Q) if(esta(w,A)){ van++; pt += (/^\d/.test(w)?3:2) + (esta(w,N)?.3:0); }
    const u = parseInt(((p.attributes||[]).find(a=>a.id==="UNITS_PER_PACK")||{}).value_name)||1;
    if(!pack && (u>1 || /\bpack\b/i.test(p.name))) pt -= 1;
    return { p, i, justo:van===Q.length, pt:pt - .04*N.filter(n=>!Q.includes(n)).length };
  }).sort((a,b)=>(b.justo-a.justo) || (b.pt-a.pt) || (a.i-b.i));
}
/* todas las publicaciones de ML (con y sin catálogo), de menor a mayor precio: la API no las deja leer, así que se abren en ML */
const cvListado = () => "https://listado.mercadolibre.com.ar/"+String(CV.busq||(CV.sel&&CV.sel.name)||CV.q).normalize("NFD").replace(/[\u0300-\u036f]/g,"").toLowerCase().replace(/[^a-z0-9]+/g,"-").replace(/^-|-$/g,"")+"_OrderId_PRICE_NoIndex_True";
const cvMers = () => [CV.mer,CV.mer2,CV.mer3].map(cvN).filter(x=>x>0).sort((a,b)=>a-b);
async function cvBuscar(){
  const q = CV.q.trim(); if(!q) return; CV.busc = true; CV.err = ""; CV.res = null; CV.todas = false; CV.busq = ""; cvPintarRes();
  try{
    const cat = q.match(/\/p\/(MLA\d+)/i) || q.match(/^(MLA\d+)$/i); let L = [], justos = null;
    if(cat){ const r = await cvInv(["/products/"+cat[1].toUpperCase()]); if(r[0] && r[0].status===200) L = [r[0].body]; else CV.err = "Mercado Libre no reconoce esa ficha de catálogo."; }
    else if(/mercadolibre\.com|MLA-?\d{6,}/i.test(q)) CV.err = "Ese link es de una publicación suelta y Mercado Libre no deja leer las de otros vendedores. Buscá el producto por nombre o por código de barras.";
    else { const b = "/products/search?site_id=MLA&status=active&", ean = /^\d{8,14}$/.test(q), lim = cvPal(q).join(" ")||q; if(!ean) CV.busq = q;
      const r = await cvInv(ean ? [b+"limit=12&product_identifier="+q] : [b+"limit=50&q="+encodeURIComponent(lim), b+"limit=50&offset=50&q="+encodeURIComponent(lim), b+"limit=50&q="+encodeURIComponent(q)]);
      if(!r.some(x=>x && x.status===200)) throw new Error("Mercado Libre no respondió la búsqueda");
      const v = new Set(); L = r.flatMap(x=>(x.status===200 && x.body.results)||[]).filter(p=>!v.has(p.id) && v.add(p.id));
      if(!ean){ const O = cvOrden(q, L), J = O.filter(x=>x.justo); justos = J.length; L = (J.length ? J.concat(O.filter(x=>!x.justo).slice(0,12)) : O.slice(0,12)).map(x=>x.p); } }
    // cruce con lo nuestro: ¿ya lo publicamos?
    const ids = L.map(p=>p.id), nu = {};
    if(ids.length){ const f = await EYG.supa().from("ml_competencia").select("item_id,catalogo,tipo,categoria,categoria_nombre,precio_venta,ganador_item,ganador_precio,estado,ts").in("catalogo",ids).order("ts",{ascending:false}).limit(400);
      for(const x of (f.data||[])) if(!nu[x.catalogo] || (nu[x.catalogo].tipo!=="gold_special" && x.tipo==="gold_special" && x.ts===nu[x.catalogo].ts)) nu[x.catalogo] = x; }
    CV.res = L.map(p=>({ p, nu:nu[p.id]||null })); CV.justos = justos;
  }catch(e){ CV.err = String(e.message||e); }
  CV.busc = false; cvPintarRes();
}
async function cvElegir(p, nu){
  Object.assign(CV, { sel:p, propia:nu, res:null, cats:[], cat:"", peso:"", al:"", an:"", la:"", mer:"", mer2:"", mer3:"", pesoDe:"" }); cvPintar();
  const at = Object.fromEntries((p.attributes||[]).map(a=>[a.id,a.value_name])), g = t => { const m = String(t||"").replace(",",".").match(/([\d.]+)\s*(kg|g|ml|l|cc)\b/i); return m ? (+m[1])*(/^(kg|l)$/i.test(m[2])?1:.001) : null; };
  const uCat = parseInt(at.UNITS_PER_PACK)||1;
  const kg = g(at.WEIGHT) || (g(at.NET_WEIGHT)||g(at.UNIT_WEIGHT)||g(at.NET_VOLUME)||g(at.UNIT_VOLUME)||0)*uCat;
  if(kg){ CV.peso = String(Math.round(kg*1000)/1000).replace(".",","); CV.pesoDe = "ficha"; }
  try{
    const rutas = ["/sites/MLA/domain_discovery/search?limit=8&q="+encodeURIComponent(p.name||CV.q)]; if(nu) rutas.push("/items/"+nu.item_id);
    const r = await cvInv(rutas); if(CV.sel!==p) return;
    let C = (Array.isArray(r[0]&&r[0].body)?r[0].body:[]).map(x=>({ id:x.category_id, n:x.category_name, dom:x.domain_id }));
    C.sort((a,b)=>(b.dom===p.domain_id)-(a.dom===p.domain_id));
    if(nu && nu.categoria) C = [{ id:nu.categoria, n:nu.categoria_nombre||nu.categoria, dom:p.domain_id }, ...C.filter(c=>c.id!==nu.categoria)];
    CV.cats = C.filter((c,i)=>C.findIndex(z=>z.id===c.id)===i); CV.cat = CV.cats[0] ? CV.cats[0].id : "";
    CV.catFirme = !!nu || (CV.cats[0] && CV.cats[0].dom===p.domain_id);
    if(nu){
      if(nu.ganador_precio && nu.ganador_item!==nu.item_id) CV.mer = String(Math.round(+nu.ganador_precio));
      const b = r[1] && r[1].status===200 ? r[1].body : null, a = Object.fromEntries(((b&&b.attributes)||[]).map(x=>[x.id,parseFloat(x.value_name)]));
      if(a.SELLER_PACKAGE_WEIGHT){ CV.peso = String(a.SELLER_PACKAGE_WEIGHT/1000).replace(".",","); CV.al = String(a.SELLER_PACKAGE_HEIGHT||""); CV.an = String(a.SELLER_PACKAGE_WIDTH||""); CV.la = String(a.SELLER_PACKAGE_LENGTH||""); CV.pesoDe = "propia"; }
    }
  }catch(e){ CV.err = String(e.message||e); }
  cvPintar();
}

/* ---------- pantalla ---------- */
const cvCSS = `
.cvG{display:grid;grid-template-columns:minmax(320px,400px) minmax(0,1fr);gap:16px;align-items:start}
.cvF{display:grid;gap:14px}.cvF label{display:block;font-size:12px;font-weight:700;color:var(--gris);margin-bottom:5px}
.cvF input,.cvF select{font:inherit;font-size:14px;width:100%;box-sizing:border-box;padding:9px 11px;border:1px solid var(--line);border-radius:9px;background:var(--surface);color:var(--ink)}
.cvF .d2{display:grid;grid-template-columns:1fr 1fr;gap:10px}.cvF .d3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px}.cvF small a{color:var(--teal-deep);font-weight:700}.cvF .d4{display:grid;grid-template-columns:1.25fr 1fr 1fr 1fr;gap:8px}
.cvF small,.cvR small{color:var(--gris2);font-size:11.5px;line-height:1.45}.cvF small{display:block;margin-top:5px}
.cvF .chk{display:flex;gap:8px;align-items:center;font-size:13px;font-weight:600;color:var(--ink);margin:0}.cvF .chk input{width:auto}
.cvSeg{display:flex;border:1px solid var(--line);border-radius:9px;overflow:hidden}.cvSeg button{flex:1;font:inherit;font-size:13px;font-weight:700;padding:9px 6px;border:0;background:var(--surface);color:var(--gris);cursor:pointer}.cvSeg button.on{background:var(--teal);color:#fff}
.cvB{display:flex;gap:8px;margin-bottom:14px}.cvB input{flex:1;min-width:0;font:inherit;font-size:14px;padding:10px 13px;border:1px solid var(--line);border-radius:9px;background:var(--surface);color:var(--ink)}
.cvL{display:grid;grid-template-columns:repeat(auto-fill,minmax(270px,1fr));gap:10px;margin-bottom:16px}
.cvL button{display:flex;gap:11px;align-items:center;text-align:left;font:inherit;font-size:13px;line-height:1.35;padding:10px;border:1px solid var(--line);border-radius:11px;background:var(--surface);color:var(--ink);cursor:pointer}.cvL button:hover{border-color:var(--teal)}
.cvL img,.cvS img{width:52px;height:52px;object-fit:contain;background:#fff;border:1px solid var(--line);border-radius:9px;flex:none}
.cvS{display:flex;gap:12px;align-items:center;font-size:13.5px;line-height:1.4}.cvS a{color:var(--teal-deep);font-weight:700;font-size:12.5px}
.cvV{border-left:6px solid var(--gris2);padding:16px 20px;margin-bottom:14px}.cvV h3{margin:0 0 5px;font-size:21px}.cvV p{margin:0;font-size:13.5px;line-height:1.55;color:var(--gris)}.cvV p b{color:var(--ink)}
.cvV.si{border-left-color:var(--ok)}.cvV.si h3{color:var(--ok)}.cvV.justo{border-left-color:var(--warn)}.cvV.justo h3{color:var(--warn)}.cvV.no,.cvV.pierde{border-left-color:var(--bad)}.cvV.no h3,.cvV.pierde h3{color:var(--bad)}
.cvT{width:100%;border-collapse:collapse;font-size:13.5px;font-variant-numeric:tabular-nums}.cvT td,.cvT th{padding:7px 10px;border-bottom:1px solid var(--line);text-align:right;white-space:nowrap}.cvT td:first-child,.cvT th:first-child{text-align:left;white-space:normal}
.cvT th{font-size:12px;color:var(--gris);cursor:pointer}.cvT th.on{color:var(--teal-deep);border-bottom:3px solid var(--teal)}.cvT .pc{color:var(--gris2);font-size:12px;margin-left:7px}.cvT .g td{font-weight:900;border-top:2px solid var(--line)}.cvT .s td{font-weight:700;background:var(--agua)}
.cvK{display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px;margin:14px 0 0}.cvK div{border:1px solid var(--line);border-radius:11px;padding:11px 13px}.cvK span{display:block;font-size:11.5px;font-weight:700;color:var(--gris)}.cvK b{display:block;font-size:18px;margin:3px 0;font-variant-numeric:tabular-nums}
#cvTodo .card{animation:none!important}
@media (max-width:980px){.cvG{grid-template-columns:minmax(0,1fr)}}
@media (max-width:560px){.cvT td,.cvT th{padding:7px 5px}.cvT .pc{display:block;margin:0}.cvG .pad{padding:14px}.cvK{grid-template-columns:1fr 1fr}}`;
function pintarConviene(cu){
  if(!document.getElementById("cvCSS")){ const s = document.createElement("style"); s.id = "cvCSS"; s.textContent = cvCSS; document.head.appendChild(s); }
  cu.innerHTML = `<div id="cvTodo"></div>`; cvPintar(); cvTasas().then(cvSalida);
}
function cvPintar(){
  const b = document.getElementById("cvTodo"); if(!b) return;
  const s = CV.sel, im = s && s.pictures && s.pictures[0] && s.pictures[0].url, P = paramsCuenta(), nu = CV.propia;
  let hint = ""; if(nu){ try{ const c = costoItem(nu.item_id, new Date().toISOString()); if(c && c.unit>0) hint = `Hoy en Odoo: ${cvP(c.unit)} por publicación. <a class="clk" id="cvOdoo" style="cursor:pointer;color:var(--teal-deep);font-weight:700">Usar</a>`; CV.odoo = c && c.unit; }catch(e){} }
  b.innerHTML = `<div class="cvB"><input id="cvQ" placeholder="Nombre del producto, código de barras o link de la ficha de Mercado Libre" value="${esc(CV.q)}"><button class="btn pri" id="cvGo">Buscar</button></div><div id="cvRes"></div>
  ${!s ? "" : `<div class="cvG"><div class="card pad cvF">
    <div class="cvS">${im?`<img src="${esc(im.replace(/^http:/,"https:"))}" alt="">`:""}<div><b>${esc(s.name)}</b><br>${s.id?`<a href="https://www.mercadolibre.com.ar/p/${esc(s.id)}" target="_blank" rel="noopener">Ver la ficha de catálogo ↗</a>`:`<small style="margin:0">Fuera del catálogo</small>`}${nu?` <span class="pill ok">ya lo publicamos a ${cvP(+nu.precio_venta)}</span>`:""}</div></div>
    <div class="d2"><div><label for="cvCosto">Costo por unidad, final</label><input id="cvCosto" data-k="costo" inputmode="decimal" placeholder="$" value="${esc(CV.costo)}"></div>
      <div><label for="cvUn">Unidades por publicación</label><input id="cvUn" data-k="un" inputmode="numeric" value="${esc(CV.un)}"></div></div>
    ${hint?`<small style="margin-top:-8px">${hint}</small>`:""}
    <div><label>Precio de venta</label><div class="cvSeg"><button data-m="estimar" class="${CV.modo==="estimar"?"on":""}">Que lo estime</button><button data-m="mio" class="${CV.modo==="mio"?"on":""}">Lo pongo yo</button></div></div>
    <div>${CV.modo==="mio"?`<div><label for="cvPrecio">Mi precio</label><input id="cvPrecio" data-k="precio" inputmode="decimal" placeholder="$" value="${esc(CV.precio)}"></div>`:`<div><label for="cvMeta">Margen que busco (%)</label><input id="cvMeta" data-k="meta" inputmode="decimal" placeholder="${P.meta}" value="${esc(CV.meta)}"></div>`}</div>
    <div><label>Los 3 más baratos en ML</label><div class="d3">${["mer","mer2","mer3"].map((k,i)=>`<input data-k="${k}" inputmode="decimal" placeholder="$ ${i+1}.º" aria-label="${i+1}.º más barato" value="${esc(CV[k])}">`).join("")}</div>
    <small><a href="${esc(cvListado())}" target="_blank" rel="noopener">Ver todas en ML ↗</a> Con y sin catálogo. ${nu&&!CV.mer&&nu.ganador_item===nu.item_id?"Hoy el primer lugar del catálogo lo tenemos nosotros.":nu&&CV.mer?"Es el que hoy gana el catálogo, según la última foto de Competencia.":"Mercado Libre no nos deja leerlos desde acá: copiá los del mismo producto y tamaño. Mirá toda la página: ML no las ordena del todo por precio."}</small></div>
    <div><label>Paquete armado: peso y medidas</label><div class="d4"><input data-k="peso" inputmode="decimal" placeholder="kg" title="Peso en kilos, con la caja" value="${esc(CV.peso)}"><input data-k="al" inputmode="decimal" placeholder="alto cm" value="${esc(CV.al)}"><input data-k="an" inputmode="decimal" placeholder="ancho" value="${esc(CV.an)}"><input data-k="la" inputmode="decimal" placeholder="largo" value="${esc(CV.la)}"></div>
      <small>${CV.pesoDe==="propia"?"Son las de nuestra publicación.":CV.pesoDe==="ficha"?"El peso es el que figura en la ficha de ML, sin embalaje: corregilo con el del paquete armado.":"De esto depende el envío: cargá kilos y centímetros."}</small></div>
    <div><label for="cvCat">Categoría de Mercado Libre</label><select id="cvCat">${CV.cats.length?CV.cats.map(c=>`<option value="${esc(c.id)}" ${c.id===CV.cat?"selected":""}>${esc(c.n)}</option>`).join(""):`<option value="">Buscando…</option>`}</select>${CV.cats.length&&!CV.catFirme?`<small>Es la que sugiere ML por el nombre: revisá que sea la correcta.</small>`:""}</div>
    <div class="d2" style="align-items:end"><label class="chk"><input type="checkbox" id="cvAd" ${CV.adel?"checked":""}> Adelantar el dinero</label><div><label for="cvPub">Publicidad (% de la venta)</label><input id="cvPub" data-k="pub" inputmode="decimal" placeholder="0" value="${esc(CV.pub)}"></div></div>
  </div><div class="cvR" id="cvSal"></div></div>`}`;
  const $ = id => document.getElementById(id);
  $("cvQ").oninput = e=>{ CV.q = e.target.value; }; $("cvQ").onkeydown = e=>{ if(e.key==="Enter") cvBuscar(); }; $("cvGo").onclick = cvBuscar;
  b.querySelectorAll("[data-k]").forEach(i=>i.oninput = ()=>{ CV[i.dataset.k] = i.value; if(["peso","al","an","la"].includes(i.dataset.k)) CV.pesoDe = "mano"; clearTimeout(CV.t); CV.t = setTimeout(cvSalida, 450); });
  b.querySelectorAll("[data-m]").forEach(x=>x.onclick = ()=>{ CV.modo = x.dataset.m; cvPintar(); });
  if($("cvCat")) $("cvCat").onchange = e=>{ CV.cat = e.target.value; CV.catFirme = true; cvSalida(); };
  if($("cvAd")) $("cvAd").onchange = e=>{ CV.adel = e.target.checked; cvSalida(); };
  if($("cvOdoo")) $("cvOdoo").onclick = ()=>{ CV.costo = String(CV.odoo).replace(".",","); CV.un = "1"; cvPintar(); };
  cvPintarRes(); cvSalida();
}
function cvPintarRes(){
  const r = document.getElementById("cvRes"); if(!r) return;
  if(CV.busc){ r.innerHTML = `<p class="cargando">Buscando en el catálogo de Mercado Libre…</p>`; return; }
  const suelto = `<button class="btn" id="cvSin">Ninguna es: evaluar igual «${esc(CV.q.slice(0,60))}»</button>`;
  r.innerHTML = (CV.err?`<div class="nota aviso">${esc(CV.err)}</div>`:"") + (CV.res ? (CV.res.length?(CV.justos===0?`<p class="ocultas">Ninguna ficha coincide del todo. Estas son las más parecidas.</p>`:"")+`<div class="cvL">${CV.res.map((x,i)=>CV.justos>0&&i>=CV.justos&&!CV.todas?"":`<button data-i="${i}">${x.p.pictures&&x.p.pictures[0]?`<img src="${esc(x.p.pictures[0].url.replace(/^http:/,"https:"))}" alt="" loading="lazy">`:""}<span>${esc(x.p.name)}${x.nu?`<br><span class="pill ok">ya lo publicamos</span>`:""}</span></button>`).join("")}</div>`:`<p class="ocultas">El catálogo de Mercado Libre no tiene resultados para esa búsqueda.</p>`)+`<div style="margin-bottom:16px;display:flex;gap:8px;flex-wrap:wrap">${CV.justos>0&&CV.res.length>CV.justos&&!CV.todas?`<button class="btn" id="cvMas">Ver ${CV.res.length-CV.justos} parecidas</button>`:""}${suelto}<a class="btn" href="${esc(cvListado())}" target="_blank" rel="noopener">Ver todas en Mercado Libre ↗</a></div>` : !CV.sel && !CV.err ? `<div class="vacio">Buscá un producto y cargá a cuánto lo conseguís. Te dice qué descuenta Mercado Libre, cuánto queda y si conviene traerlo.</div>` : "");
  r.querySelectorAll("[data-i]").forEach(b=>b.onclick = ()=>{ const x = CV.res[+b.dataset.i]; cvElegir(x.p, x.nu); });
  const mas = document.getElementById("cvMas"); if(mas) mas.onclick = ()=>{ CV.todas = true; cvPintarRes(); };
  const s = document.getElementById("cvSin"); if(s) s.onclick = ()=>cvElegir({ name:CV.q.trim(), attributes:[] }, null);
}
let cvTurno = 0;
async function cvSalida(){
  const box = document.getElementById("cvSal"); if(!box || !CV.sel) return; const turno = ++cvTurno;
  const costo = cvN(CV.costo), un = Math.max(1, Math.round(cvD(CV.un)||1)), falta = [];
  if(!(costo>0)) falta.push("el costo"); if(!(cvD(CV.peso)>0)) falta.push("el peso del paquete"); if(!CV.cat) falta.push("la categoría"); if(CV.modo==="mio" && !(cvN(CV.precio)>0)) falta.push("tu precio");
  if(falta.length){ box.innerHTML = `<div class="card vacio">Falta ${esc(falta.join(", ").replace(/, ([^,]*)$/," y $1"))}.</div>`; return; }
  if(!box.querySelector(".cvT")) box.innerHTML = `<div class="spin"></div>`;
  let tar, env, tasas;
  try{ [tar, env, tasas] = await Promise.all([cvTarifa(CV.cat), cvEnvio(), cvTasas()]); if(!tar) throw new Error("No pude leer la comisión de esa categoría en Mercado Libre"); }
  catch(e){ if(turno===cvTurno) box.innerHTML = `<div class="nota aviso">${esc(e.message||e)}</div>`; return; }
  if(turno!==cvTurno || !document.body.contains(box)) return;
  const P = paramsCuenta(), min = 10, meta = Math.max(min, cvD(CV.meta) ?? P.meta), med = cvD(CV.al)&&cvD(CV.an)&&cvD(CV.la);
  const o = { costo:costo*un, kg:cvD(CV.peso), al:cvD(CV.al), an:cvD(CV.an), la:cvD(CV.la), tar, env, tasas, adel:CV.adel, pub:cvD(CV.pub)||0, modo:CV.modo, precio:cvN(CV.precio), mer:cvMers()[0]||null, min, meta };
  const R = { cl:cvDecidir("cl",o), pr:cvDecidir("pr",o) }, r = R[CV.tipo], c = r.c, nom = CV.tipo==="cl"?"Clásica":"Premium con 3 cuotas";
  if(!c){ box.innerHTML = `<div class="nota aviso">No hay un precio razonable que deje ${pctN(meta)} con ese costo.</div>`; return; }
  const T = { si:"Conviene", justo:"Conviene, pero justo", no:"No conviene", pierde:"No conviene: se pierde plata" };
  const nuestro = CV.propia && CV.propia.ganador_item===CV.propia.item_id, sinMer = !o.mer && !nuestro; let tit = T[r.v], cls = r.v, tx = `En ${nom}, vendiendo a <b>${cvP(c.p)}</b>${o.modo==="estimar"&&o.mer&&c.p===o.mer?" (igual que el más barato)":""} ${c.gan<0?"se pierden":"quedan"} <b>${cvP(Math.abs(c.gan))}</b> por venta: <b>${pctN(c.m)}</b> de margen.`;
  if(r.caro){ tit = r.v==="si"||r.v==="justo" ? "Da margen, pero está más caro que el mercado" : tit; if(cls==="si") cls = "justo"; tx += ` El más barato está a ${cvP(o.mer)}.`; }
  else if(sinMer && (r.v==="si"||r.v==="justo")){ tit = r.v==="si" ? "Conviene si se vende a este precio" : "Justo, si se vende a este precio"; tx += ` Falta comparar: cargá los precios más baratos de Mercado Libre.`; }
  if(r.v==="no"||r.v==="pierde") tx += r.cMin>0 ? ` Para llegar al 10 % habría que conseguirlo a <b>${cvP(r.cMin/un)}</b> por unidad${r.pMin?` o venderlo a <b>${cvP(r.pMin)}</b>`:""}.` : ` A ese precio no da ni regalado.`;
  const fila = (n, k, h) => { if(!R.cl.c || !R.pr.c || !(R.cl.c[k]||R.pr.c[k])) return ""; return `<tr title="${esc(h||"")}"><td>${n}</td>${["cl","pr"].map(t=>`<td>${R[t].c[k]?"-"+cvP(R[t].c[k])+`<span class="pc">${pctN(R[t].c[k]/R[t].c.p*100)}</span>`:"—"}</td>`).join("")}</tr>`; };
  const tot = (n, f, cl) => `<tr class="${cl||""}"><td>${n}</td>${["cl","pr"].map(t=>`<td>${R[t].c?f(R[t].c):"—"}</td>`).join("")}</tr>`;
  const M = cvMers(), iguala = M.length<2 ? "" : `<div class="card pad" style="margin-top:14px"><div class="tw"><table class="cvT"><thead><tr><th style="cursor:default">Si igualás a los más baratos (${nom})</th><th style="cursor:default">Precio</th><th style="cursor:default">Ganancia</th><th style="cursor:default">Margen</th></tr></thead><tbody>${M.map((p,i)=>{ const x = cvCuenta(p,CV.tipo,o), k = x.gan<0?"neg":"pos"; return `<tr><td>${i+1}.º más barato</td><td>${cvP(p)}</td><td><span class="${k}">${cvP(x.gan)}</span></td><td><span class="${k}">${pctN(x.m)}</span></td></tr>`; }).join("")}</tbody></table></div></div>`;
  box.innerHTML = `<div class="card cvV ${cls}"><h3>${tit}</h3><p>${tx}</p></div>
    ${r.zona?`<div class="nota aviso"><b>Ojo con ese precio.</b> A ${cvP(r.zona.p)} se gana más: ${cvP(r.zona.gan)} por venta. Apenas por encima ML cobra más de envío o de cargo fijo.</div>`:""}
    ${!med?`<div class="nota aviso">Faltan las medidas: el envío está calculado sólo por peso. Si el paquete es voluminoso, ML cobra más.</div>`:""}
    ${tasas.medido?"":`<div class="nota aviso">No pude leer las ventas del último mes: los impuestos son los medidos el 28/12/2026.</div>`}
    <div class="card pad"><div class="tw"><table class="cvT"><thead><tr><th style="cursor:default">Por cada venta</th><th data-t="cl" class="${CV.tipo==="cl"?"on":""}">Clásica</th><th data-t="pr" class="${CV.tipo==="pr"?"on":""}">Premium · 3 cuotas</th></tr></thead><tbody>
      ${tot("Precio de venta", x=>cvP(x.p), "s")}
      ${fila("Cargo por vender","com","Comisión de Mercado Libre para la categoría: "+tar.de)}
      ${fila("3 cuotas sin interés","cuo","Se cobra en todas las ventas de una Premium, pague o no en cuotas")}
      ${fila("Costo fijo por unidad","fijo","Se cobra por debajo de $33.000, según el peso (tabla oficial de Mercado Libre)")}
      ${fila("Envío gratis","env","Lo paga el vendedor desde $33.000. Es el valor de ML para nuestra cuenta con ese peso y esas medidas")}
      ${fila("Percepción de IVA","iva","De la última factura cerrada de Mercado Libre. La cuenta no la recupera")}
      ${fila("Percepción de Ingresos Brutos","iibb","De la última factura cerrada de Mercado Libre")}
      ${fila("Retención de Ingresos Brutos","ret","Promedio de las ventas liquidadas de los últimos 21 días; varía con la provincia del comprador")}
      ${fila("Adelanto del dinero","adel","2,98 % de lo que deposita ML por cobrar en el momento")}
      ${fila("Otros cargos de ML","sueltos","Cargos sueltos que ML factura aparte")}
      ${fila("Publicidad","pub","El porcentaje que cargaste")}
      ${tot("Queda después de Mercado Libre", x=>cvP(x.queda)+`<span class="pc">${pctN(x.queda/x.p*100)}</span>`, "s")}
      ${tot(un>1?`Costo (${un} × ${cvP(costo)})`:"Costo", ()=>"-"+cvP(o.costo))}
      ${tot("Ganancia", x=>`<span class="${x.gan<0?"neg":"pos"}">${cvP(x.gan)}<span class="pc">${pctN(x.m)}</span></span>`, "g")}
    </tbody></table></div>
    <div class="cvK"><div><span>Precio mínimo (10 %)</span><b>${cvP(r.pMin)}</b></div><div><span>Precio para ${pctN(meta)}</span><b>${cvP(r.pObj)}</b></div><div><span>Pagarlo como mucho</span><b>${r.cMin>0?cvP(r.cMin/un):"—"}</b><small>por unidad, para dejar 10 %</small></div><div><span>Precio de lista con 20 % off</span><b>${cvP(c.p/.8)}</b><small>con 25 %: ${cvP(c.p/.75)} · con 30 %: ${cvP(c.p/.7)}</small></div></div></div>
    ${iguala}
    <p style="margin:10px 2px 0"><small>${tasas.medido?`Impuestos medidos en ${tasas.n} ventas de los últimos 21 días y la última factura cerrada. `:""}Publicidad de la cuenta en ese período: ${pctN(tasas.pub)} de lo vendido. No incluye devoluciones ni cancelaciones.</small></p>`;
  box.querySelectorAll("[data-t]").forEach(h=>h.onclick = ()=>{ CV.tipo = h.dataset.t; cvSalida(); });
}
