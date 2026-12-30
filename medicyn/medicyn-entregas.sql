-- =====================================================================
-- Medycin · Entregas del mes: qué falta entregar de lo ya autorizado, cuándo
-- ingresa cada medicamento y qué día se le entrega a cada afiliado
-- (Diego, 28/12/26). Pantalla: entregas.html. Lo lee también Medy.
--
-- Regla de la fecha: se entrega el DÍA HÁBIL SIGUIENTE al ingreso, siempre
-- dentro del mes en curso y sin pasar el vencimiento de la autorización
-- (el último día vigente vale). Si no se cumple, no hay fecha para informar.
-- =====================================================================
create table if not exists public.medicyn_feriado (fecha date primary key, nombre text not null);
insert into public.medicyn_feriado values
  ('2026-12-25', 'Navidad'), ('2027-01-01', 'Año Nuevo'), ('2027-02-08', 'Carnaval'), ('2027-02-09', 'Carnaval'),
  ('2027-03-24', 'Día de la Memoria'), ('2027-03-26', 'Viernes Santo'), ('2027-04-02', 'Malvinas'),
  ('2027-05-25', 'Revolución de Mayo'), ('2027-06-21', 'Güemes (trasladado)'), ('2027-07-09', 'Independencia'),
  ('2027-08-16', 'San Martín (trasladado)'), ('2027-10-11', 'Diversidad Cultural (trasladado)'), ('2027-12-08', 'Inmaculada Concepción')
on conflict (fecha) do nothing;

-- Cuándo ingresa cada presentación, por mes: con fecha, ingresó o no ingresa.
create table if not exists public.medicyn_ingreso (
  periodo    date not null,
  pres_clave text not null,
  estado     text not null check (estado in ('fecha', 'ingreso', 'no')),
  fecha      date,                 -- 'fecha': cuándo se espera; 'ingreso': cuándo ingresó
  cajas      int check (cajas > 0),-- cuántas (vacío = las que hacen falta para todos)
  nota       text,
  por        text, en timestamptz not null default now(),
  primary key (periodo, pres_clave),
  check (estado = 'no' or fecha is not null)
);
-- Lo entregado a cada afiliado en el mes.
create table if not exists public.medicyn_entrega (
  periodo date not null, nro_afiliado text not null, pres_clave text not null,
  fecha date not null, por text, en timestamptz not null default now(),
  primary key (periodo, nro_afiliado, pres_clave)
);
alter table public.medicyn_feriado enable row level security;
alter table public.medicyn_ingreso enable row level security;
alter table public.medicyn_entrega enable row level security;
revoke all on public.medicyn_feriado, public.medicyn_ingreso, public.medicyn_entrega from anon, authenticated;

-- El pedido que arma Medy lleva a dónde va y qué fechas se le dijeron.
alter table public.medicyn_cot_pedido add column if not exists direccion text, add column if not exists horario text,
  add column if not exists entregas jsonb;

create or replace function public.medicyn__hoy() returns date language sql stable as
$$ select (now() at time zone 'America/Argentina/Buenos_Aires')::date $$;

create or replace function public.medicyn__sig_habil(p date) returns date
language sql stable security definer set search_path = public as $$
  select min(d)::date from generate_series(p + 1, p + 15, interval '1 day') d
   where extract(isodow from d) < 6 and not exists (select 1 from medicyn_feriado f where f.fecha = d::date)
$$;

-- Último día del mes en que algo puede ingresar y todavía entregarse en el mes.
create or replace function public.medicyn__ultimo_ingreso(p date) returns date
language sql stable security definer set search_path = public as $$
  select max(d)::date from generate_series(p, (date_trunc('month', p) + interval '1 month - 1 day')::date, interval '1 day') d
   where date_trunc('month', medicyn__sig_habil(d::date)) = date_trunc('month', p)
$$;

-- Stock disponible en Odoo de lo que entregamos (Diego, 30/12/26: lo que ingresa queda «En stock» solo, sin marcarlo).
-- Lo actualiza medicyn-wsp (accion "stock") al abrir Entregas y cada vez que Medy consulta; si pasa un día sin actualizarse, no se usa.
create table if not exists public.medicyn_stock (
  catalogo_id bigint primary key, stock numeric not null default 0,
  desde date,                      -- desde qué día hay (no corre la fecha de entrega de quien ya pidió)
  actualizado timestamptz not null default now()
);
alter table public.medicyn_stock enable row level security;
revoke all on public.medicyn_stock from anon, authenticated;

-- Nuestro producto de cada presentación y su ficha gemela de Odoo ("T/A" o "DUP"): el stock de las dos es el mismo.
create or replace function public.medicyn__stock_productos() returns table (clave text, id bigint)
language sql stable security definer set search_path = public as $$
  with o as (select o.pres_clave, c.id, btrim(regexp_replace(coalesce(c.codigo, ''), '\s*(T/A|DUP)\s*$', '', 'i')) cod
               from medicyn_oferta o join catalogo c on c.id = o.catalogo_id
              where exists (select 1 from medicyn_producto mp join medicyn_padron p on p.producto_texto = mp.producto_texto
                             where mp.pres_clave = o.pres_clave and (p.fecha_hasta is null or p.fecha_hasta >= medicyn__hoy())))
  select o.pres_clave, o.id from o union
  select o.pres_clave, k.id from o join catalogo k on o.cod <> '' and k.codigo in (o.cod, o.cod || ' T/A', o.cod || ' DUP', o.cod || 'T/A', o.cod || 'DUP')
$$;
create or replace function public.medicyn_stock_ids() returns jsonb language sql stable security definer set search_path = public as
$$ select coalesce(jsonb_agg(distinct id), '[]') from medicyn__stock_productos() $$;
create or replace function public.medicyn_stock_guardar(p jsonb) returns int
language plpgsql security definer set search_path = public as $$
declare n int;
begin
  insert into medicyn_stock as m (catalogo_id, stock, desde)
  select (x ->> 'id')::bigint, greatest(0, (x ->> 'stock')::numeric), case when (x ->> 'stock')::numeric > 0 then medicyn__hoy() end from jsonb_array_elements(p) x
  on conflict (catalogo_id) do update set stock = excluded.stock, actualizado = now(),
    desde = case when excluded.stock <= 0 then null else coalesce(m.desde, excluded.desde) end;
  get diagnostics n = row_count; return n;
end $$;
create or replace function public.medicyn__stock() returns table (clave text, stock numeric, desde date)
language sql stable security definer set search_path = public as $$
  select p.clave, floor(sum(m.stock)), min(m.desde) from medicyn__stock_productos() p join medicyn_stock m on m.catalogo_id = p.id
   where m.actualizado > now() - interval '1 day' group by 1
$$;

-- Todo lo autorizado y vigente, con su ingreso y el día en que se entrega. Si ingresan menos cajas que las
-- que hacen falta, van primero los que ya hicieron el pedido (del más viejo al más nuevo) y después los que
-- vencen antes; al resto no se le da fecha. Lo que cubre el stock va como «En stock» (estado 'stock') aunque no esté
-- marcado o tenga una fecha futura; "no" sí lo frena. p_marcas: ingresos de prueba (vista previa, no se guardan).
create or replace function public.medicyn__entregas(p_nro text default null, p_marcas jsonb default null)
returns table (nro text, nombre text, clave text, pres text, producto text, hasta date, cobertura numeric, dosis numeric,
  catalogo_id bigint, prod_nombre text, unidades int, cajas int, pedido_id bigint, estado text, ingresa date,
  cajas_ingreso int, entrega date, entregado date, situacion text)
language sql stable security definer set search_path = public as $$
  with h as (select medicyn__hoy() hoy, date_trunc('month', medicyn__hoy())::date mes),
  m as (
    select i.pres_clave, i.estado, i.fecha, i.cajas from medicyn_ingreso i, h
     where i.periodo = h.mes and not exists (select 1 from jsonb_array_elements(coalesce(p_marcas, '[]')) x where x ->> 'clave' = i.pres_clave)
    union all
    select x ->> 'clave', x ->> 'estado', (x ->> 'fecha')::date, (x ->> 'cajas')::int from jsonb_array_elements(coalesce(p_marcas, '[]')) x),
  ped as (
    select distinct on (p.nro_afiliado, i ->> 'clave') p.nro_afiliado, i ->> 'clave' clave, p.id, p.creado_en
      from medicyn_cot_pedido p, jsonb_array_elements(p.items) i
     where p.estado in ('abierto', 'avisado') and i ->> 'clave' is not null order by 1, 2, p.creado_en),
  af as (select nro_afiliado, max(afiliado) nombre from medicyn_padron group by 1),
  t as (
    select t.nro, af.nombre, t.clave, coalesce(t.presentacion, t.producto) pres, t.producto, t.hasta, t.cobertura, t.dosis,
           o.catalogo_id, c.nombre prod_nombre, medicyn_unidades_nombre(c.nombre) unidades, mp.droga_texto,
           medicyn__unidades_aut(t.producto) u_aut, ped.id pedido_id, ped.creado_en pedido_en, e.fecha entregado,
           m.estado marca, m.fecha marca_fecha, m.cajas cajas_ingreso, coalesce(sk.stock, 0) stk, sk.desde stk_desde, h.hoy, h.mes
      from h cross join medicyn__tratamientos() t
      join af on af.nro_afiliado = t.nro
      left join medicyn_producto mp on mp.producto_texto = t.producto
      left join medicyn_oferta o on o.pres_clave = t.clave
      left join catalogo c on c.id = o.catalogo_id
      left join ped on ped.nro_afiliado = t.nro and ped.clave = t.clave
      left join medicyn_entrega e on e.periodo = h.mes and e.nro_afiliado = t.nro and e.pres_clave = t.clave
      left join m on m.pres_clave = t.clave
      left join (select * from medicyn__stock()) sk on sk.clave = t.clave
     where t.clave is not null and (t.hasta is null or t.hasta >= h.hoy)),
  u as (
    select t.*, case when coalesce(t.unidades, t.u_aut) between 21 and 28 and t.droga_texto ~* '(etinilestradiol|estradiol|levonorgestrel|gestodeno|desogestrel|drospirenona|dienogest|norgestimato|nomegestrol|clormadinona|ciproterona)' then 1
                     when coalesce(t.unidades, t.u_aut) > 0 and t.dosis > 0 then greatest(1, ceil(t.dosis / coalesce(t.unidades, t.u_aut) - 0.15))::int
                     else 1 end n from t),
  c as (
    select u.*, sum(u.n) over w acum, sum(u.n) filter (where u.entregado is null) over w acum_pend from u
    window w as (partition by u.clave order by (u.entregado is null), u.pedido_en nulls last, u.hasta nulls last, u.nro)),
  k as (
    select c.*, c.entregado is null and coalesce(c.marca, '') not in ('no', 'ingreso') and c.acum_pend <= c.stk en_stock from c),
  a as (
    select x.*, medicyn__sig_habil(x.fecha) base from (
      select k.*, case when k.en_stock then 'stock' else k.marca end estado,
             case when not k.en_stock then k.marca_fecha when k.pedido_en is null then k.hoy
                  else greatest(k.stk_desde, (k.pedido_en at time zone 'America/Argentina/Buenos_Aires')::date) end fecha from k) x),
  f as (
    select a.*, case when a.base > a.hoy or (a.base = a.hoy and a.pedido_en < a.hoy) then a.base else medicyn__sig_habil(a.hoy) end dia from a),
  s as (
    select f.*, case
        when f.entregado is not null then 'entregado'
        when f.estado is null then 'sin_fecha'
        when f.estado = 'no' then 'no_ingresa'
        when f.estado = 'fecha' and f.fecha < f.hoy then 'atrasado'
        when f.estado <> 'stock' and f.cajas_ingreso is not null and f.acum > f.cajas_ingreso then 'no_alcanza'
        when date_trunc('month', f.dia) <> f.mes then 'fuera_de_mes'
        when f.dia > f.hasta then 'vence_antes'
        when f.estado in ('ingreso', 'stock') then 'listo' else 'con_fecha' end sit from f)
  select s.nro, s.nombre, s.clave, s.pres, s.producto, s.hasta, s.cobertura::numeric, s.dosis::numeric, s.catalogo_id, s.prod_nombre, s.unidades,
         s.n, s.pedido_id, s.estado, s.fecha, s.cajas_ingreso, case when s.sit in ('listo', 'con_fecha') then s.dia end, s.entregado, s.sit
    from s where p_nro is null or s.nro = btrim(p_nro)
$$;

-- La pantalla.
create or replace function public.medicyn_entregas_lista() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  return jsonb_build_object('hoy', medicyn__hoy(), 'ultimo_ingreso', medicyn__ultimo_ingreso(medicyn__hoy()),
    'filas', coalesce((select jsonb_agg(to_jsonb(e) order by e.pres, e.nombre) from medicyn__entregas() e), '[]'),
    'precios', coalesce((select jsonb_object_agg(o.pres_clave, coalesce(o.precio_pactado, medicyn__pvp(o.catalogo_id))) from medicyn_oferta o
       where exists (select 1 from medicyn_producto mp join medicyn_padron p on p.producto_texto = mp.producto_texto
                      where mp.pres_clave = o.pres_clave and (p.fecha_hasta is null or p.fecha_hasta >= medicyn__hoy()))), '{}'),
    'stock', coalesce((select jsonb_object_agg(k.clave, k.stock) from medicyn__stock() k), '{}'), 'stock_hora', (select max(actualizado) from medicyn_stock),
    'marcas', coalesce((select jsonb_object_agg(i.pres_clave, to_jsonb(i)) from medicyn_ingreso i where i.periodo = date_trunc('month', medicyn__hoy())), '{}'));
end $$;

-- Marcar uno o varios: 'fecha' (se espera ese día), 'ingreso' (ya llegó y todavía no figura en el stock de Odoo), 'no' (no ingresa) o null (sin definir).
create or replace function public.medicyn_ingreso_marcar(p_claves text[], p_estado text, p_fecha date default null, p_cajas int default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_hoy date := medicyn__hoy(); v_mes date := date_trunc('month', medicyn__hoy())::date; v_ult date := medicyn__ultimo_ingreso(medicyn__hoy()); v_n int;
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  if p_estado is null then
    delete from medicyn_ingreso where periodo = v_mes and pres_clave = any (p_claves);
    get diagnostics v_n = row_count; return jsonb_build_object('ok', true, 'n', v_n);
  end if;
  if p_estado = 'fecha' then
    if p_fecha is null then raise exception 'Falta la fecha de ingreso'; end if;
    if p_fecha < v_hoy then raise exception 'Esa fecha ya pasó: si ya llegó, marcá «En stock»'; end if;
    if v_ult is null or p_fecha > v_ult then
      raise exception 'Se entrega el día hábil siguiente y tiene que ser dentro del mes: %', case when v_ult is null then 'este mes ya no quedan fechas de entrega'
        else 'lo último que puede ingresar es el ' || to_char(v_ult, 'DD/MM') end;
    end if;
  elsif p_estado = 'ingreso' then
    p_fecha := coalesce(p_fecha, v_hoy);
    if p_fecha > v_hoy or p_fecha < v_mes then raise exception 'La fecha en que ingresó tiene que ser de este mes y no puede ser futura'; end if;
  elsif p_estado = 'no' then p_fecha := null; p_cajas := null;
  else raise exception 'Estado inválido'; end if;
  insert into medicyn_ingreso (periodo, pres_clave, estado, fecha, cajas, por)
  select v_mes, c, p_estado, p_fecha, p_cajas, medicyn__usuario() from unnest(p_claves) c group by c
  on conflict (periodo, pres_clave) do update set estado = excluded.estado, fecha = excluded.fecha, cajas = excluded.cajas, por = excluded.por, en = now();
  get diagnostics v_n = row_count;
  return jsonb_build_object('ok', true, 'n', v_n);
end $$;

-- Entregado (o deshacer). Si con esto el pedido abierto quedó completo, se cierra solo.
create or replace function public.medicyn_entrega_marcar(p_nro text, p_claves text[], p_entregado boolean default true)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_mes date := date_trunc('month', medicyn__hoy())::date; v_cerrados int := 0;
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  if not p_entregado then
    delete from medicyn_entrega where periodo = v_mes and nro_afiliado = p_nro and pres_clave = any (p_claves);
    return jsonb_build_object('ok', true);
  end if;
  insert into medicyn_entrega (periodo, nro_afiliado, pres_clave, fecha, por)
  select v_mes, p_nro, c, medicyn__hoy(), medicyn__usuario() from unnest(p_claves) c group by c on conflict do nothing;
  update medicyn_cot_pedido p set estado = 'entregado', actualizado_por = medicyn__usuario(), actualizado_en = now()
   where p.nro_afiliado = p_nro and p.estado in ('abierto', 'avisado')
     and exists (select 1 from jsonb_array_elements(p.items) i where i ->> 'clave' = any (p_claves))
     and not exists (select 1 from jsonb_array_elements(p.items) i where i ->> 'clave' is not null
                       and not exists (select 1 from medicyn_entrega e where e.periodo = v_mes and e.nro_afiliado = p_nro and e.pres_clave = i ->> 'clave'));
  get diagnostics v_cerrados = row_count;
  return jsonb_build_object('ok', true, 'pedidos_cerrados', v_cerrados);
end $$;

-- Lo que Medy sabe del afiliado: lo del portal más las fechas. p_marcas sólo en la vista previa.
create or replace function public.medicyn_wsp_entregas(p_nro text, p_marcas jsonb default null) returns jsonb
language sql stable security definer set search_path = public as $$
  select coalesce(jsonb_object_agg(e.clave, jsonb_build_object('situacion', e.situacion, 'ingresa', e.ingresa, 'entrega', e.entrega, 'entregado', e.entregado)), '{}')
    from medicyn__entregas(p_nro, p_marcas) e
$$;
create or replace function public.medicyn_wsp_afiliado(p_tel text, p_nro text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from medicyn_wsp_vinculo where telefono = p_tel and nro_afiliado = btrim(p_nro)) then
    return jsonb_build_object('ok', false, 'motivo', 'no_verificado');
  end if;
  return jsonb_build_object('ok', true) || medicyn_portal(btrim(p_nro)) || jsonb_build_object('entregas', medicyn_wsp_entregas(p_nro));
end $$;

-- Medy arma el pedido. Suma a lo que ya estuviera en el pedido abierto de esa charla (no borra lo cargado a mano).
create or replace function public.medicyn_wsp_pedido_armar(p_tel text, p_nro text, p_claves text[], p_direccion text, p_horario text, p_entregas jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_ped medicyn_cot_pedido; v_claves text[]; v_r jsonb;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception 'sin permiso'; end if;
  if not exists (select 1 from medicyn_wsp_vinculo where telefono = p_tel and nro_afiliado = btrim(p_nro)) then
    return jsonb_build_object('ok', false, 'motivo', 'no_verificado');
  end if;
  perform set_config('medicyn.usuario', 'Medy (WhatsApp)', true);
  select * into v_ped from medicyn_cot_pedido where telefono = p_tel and estado = 'abierto';
  if v_ped.id is not null and v_ped.nro_afiliado is distinct from btrim(p_nro) then
    return jsonb_build_object('ok', false, 'motivo', 'otro_afiliado_con_pedido_abierto');
  end if;
  select array_agg(distinct c) into v_claves from (
    select unnest(p_claves) c union
    select i ->> 'clave' from jsonb_array_elements(coalesce(v_ped.items, '[]')) i
     where exists (select 1 from medicyn__tratamientos() t where t.nro = btrim(p_nro) and t.clave = i ->> 'clave')) x where c is not null;
  v_r := medicyn_cot_pedido_armar(p_tel, btrim(p_nro), v_claves,
    coalesce((select jsonb_object_agg(i ->> 'clave', i -> 'cajas') from jsonb_array_elements(coalesce(v_ped.items, '[]')) i where i ->> 'clave' is not null and i ->> 'cajas' is not null), '{}'),
    coalesce((select jsonb_agg(i) from jsonb_array_elements(coalesce(v_ped.items, '[]')) i where (i ->> 'no_autorizado')::boolean), '[]'));
  update medicyn_cot_pedido set direccion = coalesce(nullif(p_direccion, ''), direccion), horario = coalesce(nullif(p_horario, ''), horario),
         entregas = p_entregas where id = (v_r ->> 'id')::bigint;
  return jsonb_build_object('ok', true, 'pedido', v_r -> 'id');
end $$;

revoke all on function public.medicyn__stock_productos(), public.medicyn_stock_ids(), public.medicyn_stock_guardar(jsonb), public.medicyn__stock() from public, anon, authenticated;
grant execute on function public.medicyn_stock_ids(), public.medicyn_stock_guardar(jsonb) to service_role;
revoke all on function public.medicyn__hoy(), public.medicyn__sig_habil(date), public.medicyn__ultimo_ingreso(date), public.medicyn__entregas(text, jsonb),
  public.medicyn_entregas_lista(), public.medicyn_ingreso_marcar(text[], text, date, int), public.medicyn_entrega_marcar(text, text[], boolean),
  public.medicyn_wsp_entregas(text, jsonb), public.medicyn_wsp_afiliado(text, text),
  public.medicyn_wsp_pedido_armar(text, text, text[], text, text, jsonb) from public, anon, authenticated;
grant execute on function public.medicyn_entregas_lista(), public.medicyn_ingreso_marcar(text[], text, date, int), public.medicyn_entrega_marcar(text, text[], boolean) to authenticated;
grant execute on function public.medicyn_wsp_entregas(text, jsonb), public.medicyn_wsp_afiliado(text, text),
  public.medicyn_wsp_pedido_armar(text, text, text[], text, text, jsonb) to service_role;
