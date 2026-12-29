-- =====================================================================
-- Medycin · Comprobante de entrega para el afiliado (Diego, 29/12/26).
-- Lo que se le da al afiliado es ESTE papel, con la marca IPAM Salud: sin
-- datos de la droguería, sin precios y sin diagnóstico. La factura es otra
-- cosa: lo que tiene cobertura 100% se le factura a MEDYCIN ARGENTINO SA, y
-- el stock baja en Odoo con la entrega de ese pedido. Emitir el comprobante
-- NO mueve stock ni marca nada como entregado.
-- Diseño: comprobante.js. Pantalla: entregas.html.
-- =====================================================================
create table if not exists public.medicyn_comprobante (
  id           bigint generated always as identity primary key,   -- el número que se imprime
  periodo      date not null,
  fecha        date not null,          -- día en que se entrega
  nro_afiliado text not null,
  afiliado     text not null,
  direccion    text not null,
  horario      text,
  items        jsonb not null,         -- foto: [{clave, pres, prod, cajas, unidades, cobertura}]
  por          text, en timestamptz not null default now(),
  anulado_por  text, anulado_en timestamptz
);
create index if not exists medicyn_comprobante_afi on public.medicyn_comprobante (nro_afiliado, periodo);
alter table public.medicyn_comprobante enable row level security;
revoke all on public.medicyn_comprobante from anon, authenticated;

-- Domicilio (el del pedido; si no hay, el de la ficha) y los comprobantes del mes.
create or replace function public.medicyn_comprobante_datos(p_nro text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_ped record; v_fic record;
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  select direccion, horario into v_ped from medicyn_cot_pedido where nro_afiliado = p_nro and nullif(btrim(direccion), '') is not null
     and estado <> 'anulado' order by creado_en desc limit 1;
  select nullif(concat_ws(', ', nullif(btrim(concat_ws(' ', calle, numero)), ''), 'piso ' || nullif(btrim(piso), ''), 'depto ' || nullif(btrim(depto), ''), nullif(btrim(localidad), '')), '') direccion,
         horario_entrega horario into v_fic from medicyn_afiliado where nro_afiliado = p_nro and calle is not null;
  return jsonb_build_object('direccion', coalesce(v_ped.direccion, v_fic.direccion), 'horario', coalesce(v_ped.horario, v_fic.horario),
    'emitidos', coalesce((select jsonb_agg(to_jsonb(c) order by c.id desc) from medicyn_comprobante c
       where c.nro_afiliado = p_nro and c.periodo = date_trunc('month', medicyn__hoy()) and c.anulado_en is null), '[]'));
end $$;

-- p_items: [{clave, cajas}]. Lo demás sale de la base: sólo lo autorizado, vigente ese día y sin entregar.
create or replace function public.medicyn_comprobante_emitir(p_nro text, p_items jsonb, p_fecha date, p_direccion text, p_horario text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_hoy date := medicyn__hoy(); v_mes date := date_trunc('month', medicyn__hoy())::date; v_items jsonb; v_nombre text; v_mal text; v_c medicyn_comprobante;
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  if coalesce(jsonb_array_length(p_items), 0) = 0 then raise exception 'Elegí al menos un medicamento'; end if;
  if nullif(btrim(p_direccion), '') is null then raise exception 'Falta el domicilio'; end if;
  if p_fecha is null or p_fecha < v_hoy or date_trunc('month', p_fecha) <> v_mes then raise exception 'La fecha de entrega tiene que ser de este mes, de hoy en adelante'; end if;
  perform pg_advisory_xact_lock(hashtext('medicyn_comprobante' || p_nro));

  select string_agg(coalesce(e.pres, x ->> 'clave') || case when e.clave is null then ' (no está vigente)' when e.entregado is not null then ' (ya se entregó)'
           when e.prod_nombre is null then ' (no tiene producto elegido)' when e.hasta < p_fecha then ' (vence antes)' else ' (cajas)' end, '; ')
    into v_mal
    from jsonb_array_elements(p_items) x left join medicyn__entregas(p_nro) e on e.clave = x ->> 'clave'
   where e.clave is null or e.entregado is not null or e.prod_nombre is null or e.hasta < p_fecha
      or coalesce((x ->> 'cajas')::int, 0) not between 1 and e.cajas;
  if v_mal is not null then raise exception 'No se puede entregar: %', v_mal; end if;

  select string_agg(distinct (i ->> 'pres') || ' (N.º ' || c.id || ')', '; ') into v_mal
    from medicyn_comprobante c, jsonb_array_elements(c.items) i
   where c.nro_afiliado = p_nro and c.periodo = v_mes and c.anulado_en is null
     and i ->> 'clave' in (select x ->> 'clave' from jsonb_array_elements(p_items) x);
  if v_mal is not null then raise exception 'Ya tiene comprobante este mes: %. Reimprimilo o anulalo.', v_mal; end if;

  select max(e.nombre), jsonb_agg(jsonb_build_object('clave', e.clave, 'pres', e.pres, 'prod', e.prod_nombre, 'catalogo_id', e.catalogo_id,
           'cajas', (x ->> 'cajas')::int, 'unidades', e.unidades, 'cobertura', e.cobertura) order by e.pres)
    into v_nombre, v_items from (select distinct on (j ->> 'clave') j x from jsonb_array_elements(p_items) j) q join medicyn__entregas(p_nro) e on e.clave = q.x ->> 'clave';
  insert into medicyn_comprobante (periodo, fecha, nro_afiliado, afiliado, direccion, horario, items, por)
  values (v_mes, p_fecha, p_nro, v_nombre, btrim(p_direccion), nullif(btrim(p_horario), ''), v_items, medicyn__usuario()) returning * into v_c;
  return to_jsonb(v_c);
end $$;

create or replace function public.medicyn_comprobante_anular(p_id bigint) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  update medicyn_comprobante set anulado_por = medicyn__usuario(), anulado_en = now() where id = p_id and anulado_en is null;
  if not found then raise exception 'Ese comprobante no existe o ya estaba anulado'; end if;
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.medicyn_comprobante_datos(text), public.medicyn_comprobante_emitir(text, jsonb, date, text, text),
  public.medicyn_comprobante_anular(bigint) from public, anon;
grant execute on function public.medicyn_comprobante_datos(text), public.medicyn_comprobante_emitir(text, jsonb, date, text, text),
  public.medicyn_comprobante_anular(bigint) to authenticated;
