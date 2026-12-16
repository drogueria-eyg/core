# EyG - auditoría independiente, sin alterar ofertas, placas, listas ni pedidos.
icp = env['ir.config_parameter']
key = 'eyg.combos_auditoria_v1'
now = datetime.datetime.utcnow()
day = (now - datetime.timedelta(hours=3)).strftime('%Y-%m-%d')
old = json.loads(icp.get_param(key) or '{}').get('combos', {})
out = {}
def cents(n):
    return int(round(float(n) * 100.0))
def inspect_combo(o):
    net = 0
    pvp = 0
    lista = 0
    total = 0
    dif = []
    pvp_ok = True
    unit_ok = True
    targets = []
    for l in o['lineas']:
        p = env['product.product'].browse(int(l['id'])).exists()
        q = int(l['qty'])
        price = float(l['precio'])
        if not p or not p.active or not (q > 0 and price > 0):
            raise Warning('Producto o importe inválido')
        ref = float(p.list_price)
        if ref <= 1:
            pvp_ok = False
        if cents(ref * (1 - float(o.get('desc') or 0)/100)) != cents(price):
            unit_ok = False
        pvp += q * cents(ref)
        line = cents(q * price)
        net += line
        vals = {'product_id':p.id,'product_uom':p.uom_id.id,'product_uom_qty':q,'order_id':{'company_id':1,'currency_id':19,'pricelist_id':3,'date_order':now.strftime('%Y-%m-%d %H:%M:%S')}}
        spec = {'price_unit':{},'discount':{},'price_subtotal':{},'price_total':{},'tax_id':{}}
        so = env['sale.order.line']
        a = so.onchange(vals, ['product_id','product_uom_qty'], spec)['value']
        b = float(a['price_unit'])
        if not b > 0:
            raise Warning('Falta base de Odoo')
        lista += cents(a['price_total'])
        d = round((1-price/b)*100,4)
        if l.get('directo') or d <= 0 or cents(b*q*(1-d/100)) != line:
            d = 0
            b = price
        taxes = []
        for t in a.get('tax_id', []):
            if t[0] == 4:
                taxes.append(t[1])
            elif t[0] == 6:
                taxes = t[2]
        vals.update({'price_unit':b,'discount':d,'tax_id':[[6,0,taxes]]})
        calc = so.onchange(vals, ['price_unit','discount'], spec)['value']
        total += cents(calc['price_total'])
        if cents(calc['price_subtotal']) != line or cents(calc['price_total']) != line:
            dif.append(p.id)
        targets.append([p.id,q,price,ref if o.get('descBase')=='pvp' else 0])
    use_pvp = o.get('descBase') == 'pvp'
    base = (pvp if pvp_ok else 0) if use_pvp else lista
    pct = round((1-net/base)*100,4) if base else None
    decl = float(o.get('desc') or 0)
    if use_pvp and unit_ok and pvp_ok and decl > 0:
        pct = decl
    flags = []
    if dif or total != cents(o['precio']) or net != total:
        flags.append('cobro')
    if not base:
        flags.append('sin_base')
    elif use_pvp and abs(decl-pct) > 0.00005:
        flags.append('porcentaje')
    if lista < net:
        flags.append('mas_caro')
    if lista != cents(o.get('precioAntes') or 0):
        flags.append('lista')
    url = o.get('placa') or ''
    signature = [targets, o.get('descBase'), decl, net, lista if not use_pvp else 0]
    prev = old.get(o['id'],{})
    anchor = prev.get('base_placa') if url and prev.get('url') == url else None
    if url and not anchor:
        anchor = signature
    if url and (anchor != signature or 'porcentaje' in flags or 'cobro' in flags or 'sin_base' in flags):
        flags.append('placa')
    return {'codigo':o['codigo'],'flags':flags,'odoo':total,'lista':lista,'neto':net,'porcentaje':pct,'base':base,'url':url,'base_placa':anchor,'diferencias':dif}
for o in json.loads(icp.get_param('eyg.ofertas') or '[]'):
    if o.get('tipo') != 'combo' or not o.get('receta') or o.get('pausada') or (o.get('hasta') and o['hasta'] < day):
        continue
    try:
        out[o['id']] = inspect_combo(o)
    except Exception as err:
        bad = old.get(o['id'],{}).copy()
        bad.update({'codigo':o.get('codigo'),'flags':['no_verificado'],'error':str(err)[:160]})
        out[o['id']] = bad
icp.set_param(key,json.dumps({'utc':now.strftime('%Y-%m-%d %H:%M:%S'),'combos':out},ensure_ascii=False))
