/* EyG · Comparación en centavos. La receta y la lista de Farmacias son de solo lectura. */
(function(root){
  'use strict';
  const cents=n=>Math.round((Number(n)+Number.EPSILON)*100+1e-7);
  const pct=(sale,base)=>base>0?Math.round((1-sale/base)*1e6)/1e4:null;
  const receta=o=>o?.tipo==='combo' && o.receta && o.lineas?.length>0;
  const key='eyg.combos_auditoria_v1';
  function resumen(o,refs){
    const ls=o.lineas||[];
    let precio=0,pvp=0,lista=0,conPvp=true,conLista=true;
    if(!ls.length) return null;
    for(const l of ls){
      const r=refs?refs[l.id]:l, q=Number(l.qty), p=Number(l.precio);
      if(!r || !Number.isInteger(q)||q<1||!(p>0)||!Number.isFinite(p)) return null;
      const tr=(r.tramos||[]).filter(t=>t.q<=q).at(-1);
      if(!(r.pvp>1)) conPvp=false;
      if(!(tr?.p>0)) conLista=false;
      precio+=cents(q*p); pvp+=q*cents(r.pvp||0); lista+=q*cents(tr?.p||0);
    }
    const esPvp=o.descBase==='pvp', base=esPvp?(conPvp?pvp:null):(conLista?lista:null);
    const efectivo=pct(precio,base);
    // El redondeo unitario a centavos puede desplazar el porcentaje unas diezmilésimas.
    const uniforme=esPvp && base>0 && Number(o.desc)>0 && ls.every(l=>{
      const r=refs?refs[l.id]:l;
      const b=r.pvp;
      return cents(b*(1-o.desc/100))===cents(l.precio);
    });
    const desc=uniforme?Number(o.desc):efectivo;
    return {precio,base,lista:conLista?lista:null,desc,esPvp,
      distinto:esPvp && (desc==null || Math.abs(desc-Number(o.desc||0))>0.00005),
      caro:conLista && precio>lista, descLista:pct(precio,conLista?lista:0)};
  }
  async function referencias(ofertas,rpc){
    const ids=[...new Set(ofertas.flatMap(o=>(o.lineas||[]).map(l=>l.id)))];
    const refs={}; if(!ids.length) return refs;
    const ps=await rpc('product.product','read',[ids,['list_price','product_tmpl_id','uom_id','active']]);
    const tms=ps.map(p=>p.product_tmpl_id[0]);
    const hoy=EYG.argToday();
    const its=await rpc('product.pricelist.item','search_read',[[['pricelist_id','=',3],['product_tmpl_id','in',tms],['compute_price','=','fixed']],['product_tmpl_id','product_id','min_quantity','fixed_price','date_start','date_end']]);
    for(const p of ps){
      if(p.active===false) continue;
      const tramos=its.filter(t=>t.product_tmpl_id[0]===p.product_tmpl_id[0] && (!t.product_id||t.product_id[0]===p.id)
        && (!t.date_start||t.date_start.slice(0,10)<=hoy) && (!t.date_end||t.date_end.slice(0,10)>=hoy))
        .map(t=>({q:t.min_quantity||1,p:t.fixed_price})).sort((a,b)=>a.q-b.q);
      refs[p.id]={pvp:p.list_price,uom:p.uom_id[0],tramos};
    }
    return refs;
  }
  // Odoo guarda cuatro decimales. Si el % no alcanza, se conserva el precio pactado.
  function valores(l,base){
    if(!(l.precio>0 && l.qty>0)) throw Error('Renglón de combo incompleto');
    const d=base>0 ? pct(l.precio,base) : 0;
    if(!l.directo && d>0 && cents(base*l.qty*(1-d/100))===cents(l.precio*l.qty)) return {discount:d};
    return {price_unit:l.precio,discount:0};
  }
  // Presupuesto virtual sin crear pedidos. La última palabra la tiene la lectura del pedido real.
  async function cotizar(o,refs,rpc){
    let total=0, sueltos=0;
    for(const l of o.lineas){
      const v={product_id:l.id,product_uom:refs[l.id].uom,product_uom_qty:l.qty,
        order_id:{company_id:1,currency_id:19,pricelist_id:3,date_order:new Date().toISOString().slice(0,19).replace('T',' ')}};
      const calc=async (v,f)=> (await rpc('sale.order.line','onchange',[[],v,f,{price_unit:{},discount:{},price_subtotal:{},price_total:{},tax_id:{}}])).value;
      const a=await calc(v,['product_id','product_uom_qty']);
      if(!a || !(a.price_unit>0)) throw Error('Falta la base de Odoo para '+l.sku);
      if(!Number.isFinite(a.price_total)) throw Error('Falta total de lista en Odoo.');
      sueltos+=cents(a.price_total);
      const taxes=(a.tax_id||[]).flatMap(t=>t[0]===4?[t[1]]:t[0]===6?t[2]:[]);
      const b=await calc({...v,price_unit:a.price_unit,tax_id:[[6,0,taxes]],...valores(l,a.price_unit)},['price_unit','discount']);
      if(!b || cents(b.price_subtotal)!==cents(l.precio*l.qty) || cents(b.price_total)!==cents(l.precio*l.qty))
        throw Error('Revisá el importe final con impuestos de '+(l.sku||l.id)+' en Odoo.');
      total+=cents(b.price_total);
    }
    if(total!==cents(o.precio)) throw Error('El total del combo difiere de Odoo.');
    return {total,sueltos};
  }
  function validarPedido(rows,defs,cant){
    const pendientes=new Map();
    for(const [cod,n] of Object.entries(cant)){
      if(!n) continue;
      const def=defs.find(x=>x.codigo===cod);
      if(!def || !Number.isInteger(n)||n<1) throw Error('Revisá la vigencia de '+cod);
      const esperado=def.lineas.reduce((s,l)=>s+cents(l.qty*l.precio),0);
      if(esperado!==cents(def.precio)) throw Error(cod+' no coincide con sus renglones.');
      for(const l of def.lineas){
        const k=[cod,l.id,l.qty,cents(l.precio*l.qty)].join('/');
        pendientes.set(k,(pendientes.get(k)||0)+n);
      }
    }
    for(const l of rows){
      if(l.display_type) continue;
      const cod=/\bCombo\s+(CB\d{4})\b/.exec(String(l.name||''))?.[1];
      if(!cod) continue;
      const k=[cod,l.product_id[0],l.product_uom_qty,cents(l.price_total)].join('/');
      if(!pendientes.get(k)||cents(l.price_subtotal)!==cents(l.price_total)) throw Error(cod+' difiere de lo que cobra Odoo. Revisá los renglones antes de confirmar.');
      pendientes.set(k,pendientes.get(k)-1);
    }
    if([...pendientes.values()].some(Boolean)) throw Error('Faltan renglones del combo en Odoo. Revisá el pedido.');
  }
  async function diario(rpc){
    const doc=JSON.parse(await rpc('ir.config_parameter','get_param',[key,'{}'])||'{}');
    const ts=Date.parse(String(doc.utc).replace(' ','T')+'Z');
    return Number.isFinite(ts)&&Math.abs(Date.now()-ts)<30*3600000 ? doc.combos||{} : {};
  }
  // No persistir datos de presentación en eyg.ofertas.
  async function presentar(os,rpc){
    const cs=os.filter(receta);
    if(!cs.length) return;
    let refs={},informe={};
    try{ [refs,informe]=await Promise.all([referencias(cs,rpc),diario(rpc).catch(()=>({}))]); }catch(_){}
    for(const c of cs){
      const r=resumen(c,refs), a=informe[c.id], f=a?.flags||[];
      const ok=r && r.precio===cents(c.precio) && r.base>0;
      const match=ok && a?.neto===r.precio && a.codigo===c.codigo && !f.includes('no_verificado');
      const advertir=!ok || f.includes("no_verificado") || (match && (f.includes('cobro')||a.odoo!==r.precio));
      const pvp=c.descBase==='pvp';
      const base=ok&&!advertir?(pvp?r.base:match&&Math.abs(a.lista-r.lista)<=1?a.lista:r.lista):0;
      const d=advertir?0:(pvp?r.desc:pct(r.precio,base));
      c._cbAviso=advertir?'Revisar importe en Odoo':(match&&Math.abs(a.lista-r.lista)<=1?a.lista<r.precio:r.caro)?'Más caro que comprar por separado':'';
      c._cbPct=d>0?d:0;
      c._cbBase=base/100;
      if(c.placa && (advertir || (pvp && r.distinto) || (a?.url===c.placa && f.includes('placa')))){
        c._cbAviso=c._cbAviso||'Placa pendiente de revisión';
        // No difundir un descuento superior al que recibe la farmacia. No se desvincula la imagen en Core.
        if(advertir || (pvp && r.desc<Number(c.desc||0))) c.placa='';
      }
    }
  }
  root.EyGCombos={diario,presentar,cents,pct,receta,key,resumen,referencias,valores,cotizar,validarPedido};
})(globalThis);
