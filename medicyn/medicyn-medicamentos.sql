-- =====================================================================
-- Medycin · medicamentos: buscador y carga a mano  (15/12/2026)
-- Se aplica después de medicyn-afiliados.sql y medicyn-recetas.sql.
--   1. medicyn_vademecum: las ~18.000 presentaciones de ANMAT / Ministerio de
--      Salud (vademecum_presentacion), ya partidas en droga, concentración,
--      forma y presentación, con un texto normalizado e índice de trigramas.
--      Se rehace con medicyn_vademecum_rehacer().
--   2. medicyn_buscar_medicamento(q): el buscador (droga, marca, laboratorio,
--      concentración; todas las palabras tienen que estar).
--   3. Medicamentos de cada afiliado: agregar, corregir y eliminar renglones
--      (los del Anexo II C y los cargados a mano), con historial. Lo eliminado
--      queda en medicyn_padron_eliminado.
--   4. medicyn_afiliado(): la ficha trae los renglones con su número de fila.
-- Nada de esto expone stock ni precios.
-- =====================================================================

create extension if not exists pg_trgm;
create extension if not exists unaccent;

create or replace function public.medicyn__norm(t text) returns text
language sql immutable set search_path = public, extensions as $$
  -- minúsculas, sin acentos, "850 mg" → "850mg", sin signos raros
  select btrim(regexp_replace(regexp_replace(regexp_replace(lower(public.unaccent('public.unaccent'::regdictionary, coalesce(t, ''))),
           '(\d)\s+(mcg|mg|g|ui|ml|%|meq)(?![a-z])', '\1\2', 'g'),
           '[^a-z0-9%.,/+ ]', ' ', 'g'), '\s+', ' ', 'g'))
$$;

create table if not exists public.medicyn_vademecum (
  id            bigint primary key,           -- vademecum_presentacion.id
  droga         text not null,
  concentracion text,
  forma         text,
  presentacion  text,
  unidades      numeric,
  marca         text,
  laboratorio   text,
  via           text,
  venta         text,
  catalogo_id   bigint,                       -- producto de Odoo, si existe
  texto         text not null                 -- normalizado, para buscar
);
create index if not exists medicyn_vademecum_trgm on public.medicyn_vademecum using gin (texto gin_trgm_ops);
alter table public.medicyn_vademecum enable row level security;
revoke all on public.medicyn_vademecum from anon, authenticated;

create or replace function public.medicyn_vademecum_rehacer() returns int
language plpgsql security definer set search_path = public as $$
declare
  dosis constant text := '\d+(?:[.,]\d+)?\s*(?:mcg|µg|ug|mg|g|ui|u\.i\.|u|ml|meq|mmol|%)(?![a-z])(?:\s*/\s*(?:\d+(?:[.,]\d+)?\s*)?(?:ml|g|l|dosis|h|hs|horas|kg|m2)(?![a-z]))?';
  n int;
begin
  truncate public.medicyn_vademecum;
  insert into public.medicyn_vademecum (id, droga, concentracion, forma, presentacion, unidades, marca, laboratorio, via, venta, catalogo_id, texto)
  select x.id, x.droga, x.conc, x.forma, x.pres, x.unid, x.marca, x.lab, x.via, x.venta, x.cat,
         public.medicyn__norm(concat_ws(' ', x.droga, x.conc, x.forma, x.pres, x.marca, x.lab))
    from (
      select v.id,
             upper(coalesce(nullif(btrim(regexp_replace(regexp_replace(regexp_replace(g.gen, dosis, '', 'gi'),
                     '\s*\+\s*', ' + ', 'g'), '(^[\s+]+|[\s+]+$)', '', 'g')), ''), upper(coalesce(v.nombre_msal, v.nombre_comercial)))) droga,
             -- La concentración que figura en la caja (presentación del Ministerio); si no, la del genérico.
             coalesce((select lower(regexp_replace(m[1], '\s+', ' ', 'g'))
                         from regexp_matches(coalesce(v.presentacion_msal, ''), '^\s*(' || dosis || ')', 'i') m),
                      (select string_agg(lower(regexp_replace(m[1], '\s+', ' ', 'g')), ' + ')
                         from regexp_matches(g.gen, '(' || dosis || ')', 'gi') m)) conc,
             lower(coalesce(v.forma, v.forma_msal)) forma,
             coalesce(v.presentacion_msal, lower(v.presentacion)) pres,
             nullif(replace(coalesce(substring(v.presentacion_msal from 'x\s*(\d+(?:[.,]\d+)?)'),
                                     substring(v.presentacion from '(?i)por\s+(\d+(?:[.,]\d+)?)')), ',', '.'), '')::numeric unid,
             coalesce(v.nombre_msal, v.nombre_comercial) marca,
             coalesce(v.laboratorio_msal, v.laboratorio) lab,
             v.via, v.tipo_venta venta,
             (select c.id from public.catalogo c where c.id = v.odoo_product_id) cat
        from public.vademecum_presentacion v
        cross join lateral (select coalesce(v.generico, v.generico_declarado, v.droga_msal, '') gen) g
       where coalesce(v.presentacion, '') !~* 'uso hospitalario'
    ) x
   where coalesce(x.unid, 0) < 500;            -- envases hospitalarios (por 500, 1000 unidades)
  get diagnostics n = row_count;
  return n;
end $$;
revoke all on function public.medicyn_vademecum_rehacer() from public, anon, authenticated;

-- El buscador. Devuelve hasta p_lim presentaciones (sin repetir la misma
-- droga + concentración + forma + presentación + marca).
create or replace function public.medicyn_buscar_medicamento(p_q text, p_lim int default 20) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  q text := public.medicyn__norm(p_q);
  w text[];
  w1 text;
begin
  if not public.medicyn_afiliados_puede() then raise exception 'Sin permiso'; end if;
  w := array(select x from unnest(string_to_array(q, ' ')) x where x <> '' limit 6);
  if coalesce(array_length(w, 1), 0) = 0 or length(q) < 2 then return '[]'::jsonb; end if;
  w1 := w[1];
  return coalesce((
    select jsonb_agg(to_jsonb(r) - 'orden' - 'num') from (
      select * from (
        select distinct on (v.droga, v.concentracion, v.forma, v.unidades, v.marca)
               v.id, v.droga, v.concentracion, v.forma, v.presentacion, v.unidades, v.marca, v.laboratorio,
               v.via, v.venta, v.catalogo_id,
               case when public.medicyn__norm(v.droga) like w1 || '%' then 0
                    when public.medicyn__norm(v.marca) like w1 || '%' then 1
                    when public.medicyn__norm(v.droga) like '%' || w1 || '%' then 2 else 3 end orden,
               nullif(substring(v.concentracion from '^\d+(?:[.]\d+)?'), '')::numeric num
          from public.medicyn_vademecum v
         where (select bool_and(v.texto like '%' || x || '%') from unnest(w) x)
         order by v.droga, v.concentracion, v.forma, v.unidades, v.marca, (v.catalogo_id is null)
      ) z
      order by orden, droga, num nulls last, concentracion, forma, unidades nulls last, marca
      limit least(greatest(coalesce(p_lim, 20), 1), 50)) r), '[]'::jsonb);
end $$;
revoke all on function public.medicyn_buscar_medicamento(text, int) from public, anon;
grant execute on function public.medicyn_buscar_medicamento(text, int) to authenticated;

-- ---------------------------------------------------------------------
-- Medicamentos de cada afiliado (renglones de medicyn_padron)
-- ---------------------------------------------------------------------
create sequence if not exists public.medicyn_padron_manual_seq start 100001;

create table if not exists public.medicyn_padron_eliminado (
  like public.medicyn_padron,
  eliminado_por text,
  eliminado_en  timestamptz not null default now(),
  motivo        text
);
alter table public.medicyn_padron_eliminado enable row level security;
revoke all on public.medicyn_padron_eliminado from anon, authenticated;

-- p: fila (vacía = nuevo), producto_texto, catalogo_id, dosis_mensual, fecha_desde,
--    fecha_hasta, cobertura (40 | 100 | vacío), diagnostico, observacion
create or replace function public.medicyn_medicamento_guardar(p_nro text, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  a public.medicyn_afiliado;
  antes public.medicyn_padron;
  r public.medicyn_padron;
  v_prod text; v_cat bigint; v_cob smallint; v_txt text;
  cambios jsonb := '{}'::jsonb;
  k text;
  f_date constant text := '^\d{4}-\d{2}-\d{2}$';
begin
  if not public.medicyn_afiliados_puede() then raise exception 'Sin permiso para cargar medicamentos'; end if;
  select * into a from public.medicyn_afiliado where nro_afiliado = p_nro;
  if not found then raise exception 'No existe el afiliado N° %', p_nro; end if;
  p := coalesce(p, '{}'::jsonb);

  v_prod := nullif(btrim(regexp_replace(coalesce(p ->> 'producto_texto', ''), '\s+', ' ', 'g')), '');
  if v_prod is null then raise exception 'Falta el medicamento'; end if;
  v_cat := nullif(p ->> 'catalogo_id', '')::bigint;
  if v_cat is not null and not exists (select 1 from public.catalogo where id = v_cat) then v_cat := null; end if;
  v_txt := nullif(btrim(p ->> 'cobertura'), '');
  if v_txt is not null and v_txt not in ('40', '100') then raise exception 'La cobertura es 40 o 100'; end if;
  v_cob := v_txt::smallint;
  foreach k in array array['fecha_desde', 'fecha_hasta'] loop
    v_txt := nullif(btrim(p ->> k), '');
    if v_txt is not null and v_txt !~ f_date then raise exception 'Una de las fechas no es válida'; end if;
  end loop;
  if nullif(p ->> 'fecha_desde', '')::date > nullif(p ->> 'fecha_hasta', '')::date then
    raise exception 'La autorización termina antes de empezar';
  end if;
  if nullif(btrim(p ->> 'dosis_mensual'), '') is not null and (p ->> 'dosis_mensual') !~ '^\d+([.,]\d+)?$' then
    raise exception 'La dosis mensual tiene que ser un número';
  end if;

  if nullif(p ->> 'fila', '') is null then
    r.fila := nextval('public.medicyn_padron_manual_seq');
    r.hoja := null;
    r.nro_afiliado := p_nro;
    r.afiliado := a.apellido_nombres;
    r.fuente := 'Carga manual (Core)';
    r.cargado_en := now();
    r.regla_leyenda := null;
  else
    select * into antes from public.medicyn_padron where fila = (p ->> 'fila')::int and nro_afiliado = p_nro for update;
    if not found then raise exception 'Ese medicamento ya no está en la ficha (¿lo eliminaron?)'; end if;
    r := antes;
  end if;
  r.producto_texto := v_prod;
  r.dosis_mensual  := nullif(replace(p ->> 'dosis_mensual', ',', '.'), '')::numeric;
  r.fecha_desde    := nullif(p ->> 'fecha_desde', '')::date;
  r.fecha_hasta    := nullif(p ->> 'fecha_hasta', '')::date;
  r.cobertura      := v_cob;
  r.diagnostico    := nullif(btrim(p ->> 'diagnostico'), '');
  r.observacion    := nullif(btrim(p ->> 'observacion'), '');
  -- La cobertura la decide quien carga: queda como dato claro (o sin anotar).
  if antes.fila is null or antes.cobertura is distinct from r.cobertura then
    r.cobertura_estado := case when r.cobertura is null then 'SIN ANOTACION' else 'OK' end;
  end if;

  if antes.fila is null then
    insert into public.medicyn_padron values (r.*);
    cambios := jsonb_build_object('producto', v_prod, 'fila', r.fila);
  else
    update public.medicyn_padron set producto_texto = r.producto_texto, dosis_mensual = r.dosis_mensual,
           fecha_desde = r.fecha_desde, fecha_hasta = r.fecha_hasta, cobertura = r.cobertura,
           cobertura_estado = r.cobertura_estado, diagnostico = r.diagnostico, observacion = r.observacion
     where fila = r.fila;
    select coalesce(jsonb_object_agg(n.key, jsonb_build_object('antes', o.value, 'despues', n.value)), '{}'::jsonb)
      into cambios
      from jsonb_each(to_jsonb(r)) n join jsonb_each(to_jsonb(antes)) o using (key)
     where n.value is distinct from o.value;
    if cambios = '{}'::jsonb then return jsonb_build_object('fila', r.fila, 'sin_cambios', true); end if;
    cambios := cambios || jsonb_build_object('producto', v_prod, 'fila', r.fila);
  end if;

  -- El producto nuevo queda atado al de Odoo elegido en el buscador (si lo hay).
  if antes.fila is null or antes.producto_texto is distinct from v_prod then
  insert into public.medicyn_producto (producto_texto, catalogo_id, estado, metodo, revisado_por, revisado_en, nota)
  values (v_prod, v_cat, case when v_cat is null then 'sin_vinculo' else 'vinculado' end, 'carga manual',
          public.medicyn__usuario(), now(), 'Elegido en el buscador de la ficha del afiliado')
  on conflict (producto_texto) do nothing;
  end if;

  insert into public.medicyn_afiliado_log (nro_afiliado, accion, cambios, usuario)
  values (p_nro, case when antes.fila is null then 'medicamento_alta' else 'medicamento_cambio' end, cambios, public.medicyn__usuario());
  return jsonb_build_object('fila', r.fila);
end $$;
revoke all on function public.medicyn_medicamento_guardar(text, jsonb) from public, anon;
grant execute on function public.medicyn_medicamento_guardar(text, jsonb) to authenticated;

create or replace function public.medicyn_medicamento_eliminar(p_fila int, p_motivo text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare r public.medicyn_padron;
begin
  if not public.medicyn_afiliados_puede() then raise exception 'Sin permiso para cargar medicamentos'; end if;
  if coalesce(btrim(p_motivo), '') = '' then raise exception 'Contá por qué se elimina'; end if;
  delete from public.medicyn_padron where fila = p_fila returning * into r;
  if not found then raise exception 'Ese medicamento ya no está en la ficha'; end if;
  insert into public.medicyn_padron_eliminado select r.*, public.medicyn__usuario(), now(), btrim(p_motivo);
  if r.nro_afiliado is not null then
    insert into public.medicyn_afiliado_log (nro_afiliado, accion, cambios, usuario)
    values (r.nro_afiliado, 'medicamento_baja', jsonb_build_object('producto', r.producto_texto, 'fila', r.fila,
            'motivo', btrim(p_motivo)), public.medicyn__usuario());
  end if;
  return jsonb_build_object('fila', p_fila);
end $$;
revoke all on function public.medicyn_medicamento_eliminar(int, text) from public, anon;
grant execute on function public.medicyn_medicamento_eliminar(int, text) to authenticated;

-- ---------------------------------------------------------------------
-- La ficha (última versión): trae también los renglones con su fila, para
-- corregirlos, y si cada receta tiene archivo.
-- ---------------------------------------------------------------------
create or replace function public.medicyn_afiliado(p_nro text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare a public.medicyn_afiliado;
begin
  if not public.medicyn_afiliados_puede() then raise exception 'Sin permiso para ver afiliados'; end if;
  select * into a from public.medicyn_afiliado where nro_afiliado = p_nro;
  if not found then return null; end if;
  return jsonb_build_object(
    'afiliado', to_jsonb(a),
    'faltan', to_jsonb(public.medicyn__faltan(a)),
    'tratamientos', coalesce((select jsonb_agg(jsonb_build_object(
        'producto', t.producto, 'presentacion', t.presentacion, 'dosis', t.dosis,
        'desde', t.desde, 'hasta', t.hasta, 'cobertura', t.cobertura) order by t.hasta nulls first, t.producto)
      from public.medicyn__tratamientos() t where t.nro = p_nro), '[]'::jsonb),
    'renglones', coalesce((select jsonb_agg(jsonb_build_object(
        'fila', p.fila, 'hoja', p.hoja, 'producto', p.producto_texto, 'presentacion', pr.pres_texto,
        'dosis', p.dosis_mensual, 'desde', p.fecha_desde, 'hasta', p.fecha_hasta, 'cobertura', p.cobertura,
        'cobertura_estado', p.cobertura_estado, 'diagnostico', p.diagnostico, 'observacion', p.observacion,
        'manual', p.fila > 100000, 'catalogo_id', pr.catalogo_id)
        order by p.fecha_hasta desc nulls last, p.producto_texto)
      from public.medicyn_padron p left join public.medicyn_producto pr on pr.producto_texto = p.producto_texto
     where p.nro_afiliado = p_nro), '[]'::jsonb),
    'anexo', (select jsonb_build_object('renglones', count(*) filter (where p.fila <= 100000),
                     'manuales', count(*) filter (where p.fila > 100000), 'nombres', jsonb_agg(distinct p.afiliado))
                from public.medicyn_padron p where p.nro_afiliado = p_nro),
    'whatsapp', coalesce((select jsonb_agg(jsonb_build_object('telefono', v.telefono, 'verificado_en', v.verificado_en))
                            from public.medicyn_wsp_vinculo v where v.nro_afiliado = p_nro), '[]'::jsonb),
    'recetas', coalesce((select jsonb_agg(jsonb_build_object(
        'id', x.id, 'tipo', x.tipo, 'cuir', x.cuir, 'fecha', x.fecha_receta,
        'desde', x.vigencia_desde, 'hasta', x.vigencia_hasta,
        'medico', x.medico_nombre, 'matricula', x.medico_matricula, 'especialidad', x.medico_especialidad,
        'diagnostico', x.diagnostico, 'medicamentos', x.medicamentos, 'observacion', x.observacion,
        'paciente_nombre', x.paciente_nombre, 'paciente_doc', x.paciente_doc,
        'paciente_cobertura', x.paciente_cobertura, 'paciente_nro', x.paciente_nro,
        'archivo', x.archivo is not null,
        'origen', x.origen, 'cargada_por', x.confirmada_por, 'cargada_en', x.confirmada_en)
        order by x.fecha_receta desc, x.id desc)
      from public.medicyn_receta x where x.nro_afiliado = p_nro and x.estado = 'confirmada'), '[]'::jsonb),
    'historial', coalesce((select jsonb_agg(to_jsonb(l) - 'id' - 'nro_afiliado' order by l.en desc)
                             from (select * from public.medicyn_afiliado_log where nro_afiliado = p_nro
                                    order by en desc limit 50) l), '[]'::jsonb));
end $$;

-- Gisela (acceso restringido) también ve lo eliminado.
create or replace view medicyn_ro.medicyn_padron_eliminado as select * from public.medicyn_padron_eliminado;
revoke all on medicyn_ro.medicyn_padron_eliminado from public, anon, authenticated;
