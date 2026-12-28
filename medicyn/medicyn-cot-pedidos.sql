-- ============================================================================
-- Medy · pedidos cotizados y lista de compra conjunta (23/12/26)
-- Decisión de Diego: si falta stock, variante exacta (misma droga, dosis y forma)
-- si hay; si no, se junta lo que falta de todos los pedidos en una lista de
-- compra; al afiliado se le avisa recién cuando está todo.
-- Un pedido abierto por charla: guardar de nuevo lo actualiza.
-- ============================================================================
create table if not exists public.medicyn_cot_pedido (
  id           bigint generated always as identity primary key,
  telefono     text not null,
  nro_afiliado text,
  afiliado     text,
  contacto     text,
  items        jsonb not null default '[]',   -- [{linea, id, tmpl, nombre, conc, unidades, cajas, alts:[{tmpl,nombre,unidades}]}]
  estado       text not null default 'abierto' check (estado in ('abierto', 'avisado', 'entregado', 'anulado')),
  creado_por   text, creado_en timestamptz not null default now(),
  actualizado_por text, actualizado_en timestamptz not null default now()
);
create unique index if not exists medicyn_cot_pedido_abierto on public.medicyn_cot_pedido (telefono) where estado = 'abierto';
alter table public.medicyn_cot_pedido enable row level security;
revoke all on public.medicyn_cot_pedido from anon, authenticated;

create or replace function public.medicyn_cot_pedido_guardar(p_tel text, p_nro text, p_afiliado text, p_contacto text, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_id bigint; v_u text := public.medicyn__usuario();
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then raise exception 'El pedido no tiene renglones'; end if;
  update public.medicyn_cot_pedido set nro_afiliado = nullif(p_nro, ''), afiliado = nullif(p_afiliado, ''), contacto = nullif(p_contacto, ''),
         items = p_items, actualizado_por = v_u, actualizado_en = now()
   where telefono = p_tel and estado = 'abierto' returning id into v_id;
  if v_id is null then
    insert into public.medicyn_cot_pedido (telefono, nro_afiliado, afiliado, contacto, items, creado_por, actualizado_por)
    values (p_tel, nullif(p_nro, ''), nullif(p_afiliado, ''), nullif(p_contacto, ''), p_items, v_u, v_u) returning id into v_id;
  end if;
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create or replace function public.medicyn_cot_pedidos() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  return coalesce((select jsonb_agg(to_jsonb(p) || jsonb_build_object('items', (
      -- Lo que ya se le entregó este mes (medicyn_entrega, pantalla Entregas) no se vuelve a pedir.
      select coalesce(jsonb_agg(i order by n), '[]') from jsonb_array_elements(p.items) with ordinality x(i, n)
       where not exists (select 1 from medicyn_entrega e where e.nro_afiliado = p.nro_afiliado and e.pres_clave = i ->> 'clave'
                           and e.periodo = date_trunc('month', medicyn__hoy())))) order by p.creado_en) from public.medicyn_cot_pedido p
                    where p.estado in ('abierto', 'avisado')), '[]');
end $$;

create or replace function public.medicyn_cot_pedido_estado(p_id bigint, p_estado text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  if p_estado not in ('abierto', 'avisado', 'entregado', 'anulado') then raise exception 'Estado inválido'; end if;
  update public.medicyn_cot_pedido set estado = p_estado, actualizado_por = public.medicyn__usuario(), actualizado_en = now() where id = p_id;
  if not found then raise exception 'No existe ese pedido'; end if;
  if p_estado = 'entregado' then
    insert into public.medicyn_entrega (periodo, nro_afiliado, pres_clave, fecha, por)
    select distinct date_trunc('month', medicyn__hoy())::date, p.nro_afiliado, i ->> 'clave', medicyn__hoy(), public.medicyn__usuario()
      from public.medicyn_cot_pedido p, jsonb_array_elements(p.items) i
     where p.id = p_id and p.nro_afiliado is not null and i ->> 'clave' is not null
    on conflict do nothing;
  end if;
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.medicyn_cot_pedido_guardar(text, text, text, text, jsonb), public.medicyn_cot_pedidos(),
  public.medicyn_cot_pedido_estado(bigint, text) from public, anon;
grant execute on function public.medicyn_cot_pedido_guardar(text, text, text, text, jsonb), public.medicyn_cot_pedidos(),
  public.medicyn_cot_pedido_estado(bigint, text) to authenticated;

-- ----------------------------------------------------------------------------
-- (23/12/26) El pedido se arma DESDE LA AUTORIZACIÓN de IPAM, no desde lo que
-- escribió el afiliado. Regla de Diego: trabajamos nuestras marcas (pueden no ser
-- las que usa el afiliado), pero droga, concentración, forma y presentación
-- (unidades por caja) tienen que ser EXACTAS a lo autorizado.
-- p_claves: claves de presentación (droga|conc|forma) de lo que pide, de su
-- autorización. p_cajas: {clave: n} si pidió una cantidad (si no, sale de la
-- dosis mensual autorizada). p_extra: renglones que pidió y NO están en su
-- autorización ([{texto, nota}]) — no se compran, quedan anotados.
-- ----------------------------------------------------------------------------
create or replace function public.medicyn_cot_pedido_armar(p_tel text, p_nro text, p_claves text[],
  p_cajas jsonb default '{}'::jsonb, p_extra jsonb default '[]'::jsonb, p_contacto text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_af record; v_items jsonb; v_id bigint; v_u text := public.medicyn__usuario(); v_falta text[];
begin
  if not public.medicyn__puede_cotizar() then raise exception 'Sólo Administración o Dirección'; end if;
  select a.nro_afiliado, a.apellido_nombres into v_af from medicyn_afiliado a where a.nro_afiliado = p_nro;
  if v_af.nro_afiliado is null then raise exception 'No existe el afiliado n.º %', p_nro; end if;

  select array_agg(c) into v_falta from unnest(p_claves) c
   where not exists (select 1 from medicyn__tratamientos() t where t.nro = p_nro and t.clave = c);
  if v_falta is not null then raise exception 'No están en su autorización: %', array_to_string(v_falta, ', '); end if;

  select jsonb_agg(jsonb_build_object(
      'clave', t.clave, 'producto', t.producto, 'pres', t.presentacion,
      'unidades', u.u, 'dosis', t.dosis, 'cobertura', t.cobertura, 'hasta', t.hasta,
      'vigente', t.hasta is null or t.hasta >= current_date,
      'cajas', coalesce(nullif((p_cajas ->> t.clave), '')::int,
                        case when t.dosis > 0 and u.u > 0 then greatest(1, ceil(t.dosis / u.u - 0.15))::int else 1 end),
      'cajas_por_dosis', case when t.dosis > 0 and u.u > 0 then greatest(1, ceil(t.dosis / u.u - 0.15))::int end,
      'nota', case when coalesce(t.dosis, 0) = 0 then 'la autorización no tiene dosis mensual' end)
      order by t.producto)
    into v_items
    from medicyn__tratamientos() t, lateral (select medicyn__unidades_aut(t.producto) u) u
   where t.nro = p_nro and t.clave = any (p_claves);
  v_items := coalesce(v_items, '[]'::jsonb) || coalesce((select jsonb_agg(x || '{"no_autorizado": true}') from jsonb_array_elements(p_extra) x), '[]'::jsonb);
  if jsonb_array_length(v_items) = 0 then raise exception 'El pedido no tiene renglones'; end if;

  update public.medicyn_cot_pedido set nro_afiliado = p_nro, afiliado = v_af.apellido_nombres, contacto = coalesce(nullif(p_contacto, ''), contacto),
         items = v_items, actualizado_por = v_u, actualizado_en = now()
   where telefono = p_tel and estado = 'abierto' returning id into v_id;
  if v_id is null then
    insert into public.medicyn_cot_pedido (telefono, nro_afiliado, afiliado, contacto, items, creado_por, actualizado_por)
    values (p_tel, p_nro, v_af.apellido_nombres, nullif(p_contacto, ''), v_items, v_u, v_u) returning id into v_id;
  end if;
  return jsonb_build_object('ok', true, 'id', v_id, 'items', v_items);
end $$;

-- Autorización completa de un afiliado (para elegir qué pide).
create or replace function public.medicyn_cot_autorizacion(p_nro text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('clave', t.clave, 'producto', t.producto, 'pres', t.presentacion,
      'unidades', medicyn__unidades_aut(t.producto), 'dosis', t.dosis, 'cobertura', t.cobertura, 'hasta', t.hasta,
      'vigente', t.hasta is null or t.hasta >= current_date) order by t.producto)
    from medicyn__tratamientos() t where t.nro = p_nro), '[]'::jsonb);
end $$;

revoke all on function public.medicyn_cot_pedido_armar(text, text, text[], jsonb, jsonb, text), public.medicyn_cot_autorizacion(text) from public, anon;
grant execute on function public.medicyn_cot_pedido_armar(text, text, text[], jsonb, jsonb, text), public.medicyn_cot_autorizacion(text) to authenticated;

-- Unidades por caja del producto autorizado: el lector general y, si no puede,
-- "… 60 COMP …" (los textos del Anexo vienen escritos de muchas formas).
create or replace function public.medicyn__unidades_aut(p text) returns int
language sql immutable set search_path = public as $$
  select coalesce(medicyn_unidades_nombre(p),
    (regexp_match(p, '(\d{1,3})\s*(?:comp|caps|c[aá]ps|tab|grag|sobres?|amp|un\M)', 'i'))[1]::int)
$$;

-- Productos para comprar cada presentación: los exactos de Crónicos (Anexo + equivalencias
-- exactas) más su ficha gemela de Odoo con el mismo código ("T/A", troquel anulado, o "DUP"):
-- es el mismo producto y a veces el stock está cargado ahí.
create or replace function public.medicyn_compras_productos() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  return coalesce((
    with base as (select x from jsonb_array_elements(public.medicyn_abastecimiento()) x),
    gem as (
      select jsonb_build_object('pres', b.x->>'pres', 'id', k.id, 'codigo', k.codigo, 'nombre', k.nombre, 'lab', k.lab,
               'stock', k.stock, 'activo', k.activo, 'unidades', medicyn_unidades_nombre(k.nombre), 'pvp', medicyn__pvp(k.id),
               'anexo', false, 'gemela_de', (b.x->>'id')::bigint) g
        from base b join catalogo k
          on btrim(regexp_replace(k.codigo, '\s*(T/A|DUP)\s*$', '', 'i')) = btrim(regexp_replace(b.x->>'codigo', '\s*(T/A|DUP)\s*$', '', 'i'))
         and k.id <> (b.x->>'id')::bigint and coalesce(b.x->>'codigo', '') <> ''
       where not exists (select 1 from base b2 where (b2.x->>'id')::bigint = k.id and b2.x->>'pres' = b.x->>'pres'))
    select jsonb_agg(x) from (select x from base union all select g from gem) t), '[]'::jsonb);
end $$;
revoke all on function public.medicyn_compras_productos() from public, anon;
grant execute on function public.medicyn_compras_productos() to authenticated;
