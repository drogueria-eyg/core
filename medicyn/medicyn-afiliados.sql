-- =====================================================================
-- IPAM Salud - Medycin · Gestión de afiliados (ficha completa del afiliado)
-- Este archivo tiene SÓLO la estructura. Los datos de los afiliados (DNI,
-- domicilio, teléfonos, salud) son datos personales sensibles: viven en
-- Supabase y NUNCA van al repo, que es público.
--
-- Quién puede: admin y dirección del Core y el rol "medycin" (el equipo de
-- Medycin). El rol medycin ve y carga afiliados, pero NO ve stock, precios ni
-- proveedores: esas funciones siguen con medicyn_puede().
-- Las tablas no se escriben directo: todo pasa por las funciones de abajo,
-- que validan y dejan registro de cada cambio en medicyn_afiliado_log.
-- =====================================================================

create or replace function public.medicyn_afiliados_puede() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.core_rol() = any (array['admin','direccion','medycin']), false)
$$;

create or replace function public.medicyn__usuario() returns text
language sql stable as $$
  -- Medy (WhatsApp) entra con la clave de servicio y deja el nombre de quien confirma en medicyn.usuario.
  select coalesce(nullif(auth.jwt() ->> 'email', ''), nullif(current_setting('medicyn.usuario', true), ''), session_user::text)
$$;

-- ---------------------------------------------------------------------
-- La ficha. El N° de afiliado es el de IPAM Salud (el del Anexo II C).
-- ---------------------------------------------------------------------
create table if not exists public.medicyn_afiliado (
  nro_afiliado      text primary key check (nro_afiliado ~ '^[0-9]{1,10}$'),
  nro_medycin       text,                       -- si Medycin le asigna uno propio
  apellido_nombres  text not null,
  tipo_doc          text not null default 'DNI' check (tipo_doc in ('DNI','LC','LE','CI','Pasaporte')),
  nro_doc           text,
  cuil              text check (cuil is null or cuil ~ '^[0-9]{11}$'),
  sexo              text check (sexo is null or sexo in ('F','M','X')),
  fecha_nac         date,
  nacionalidad      text,
  -- afiliación
  estado            text not null default 'activo' check (estado in ('activo','suspendido','baja')),
  fecha_alta        date,
  plan              text,
  condicion         text not null default 'titular' check (condicion in ('titular','familiar')),
  parentesco        text,
  nro_titular       text,
  discapacidad      boolean not null default false,
  cud_nro           text,
  cud_vence         date,
  fecha_baja        date,
  motivo_baja       text,
  -- contacto
  tel_celular       text,
  cel_whatsapp      boolean not null default true,
  tel_alternativo   text,
  email             text,
  -- domicilio de entrega
  calle             text,
  numero            text,
  piso              text,
  depto             text,
  barrio            text,
  localidad         text,
  provincia         text,
  cod_postal        text,
  entre_calles      text,
  indicaciones_entrega text,
  horario_entrega   text,
  -- quién le gestiona la medicación (familiar o cuidador)
  resp_nombre       text,
  resp_vinculo      text,
  resp_tel          text,
  resp_doc          text,
  -- médico tratante
  medico_nombre     text,
  medico_matricula  text,
  medico_tel        text,
  -- salud
  diagnosticos      text,
  observaciones     text,
  -- registro
  origen            text not null default 'alta' check (origen in ('anexo','alta')),
  creado_por        text,
  creado_en         timestamptz not null default now(),
  modificado_por    text,
  modificado_en     timestamptz
);
create unique index if not exists medicyn_afiliado_doc_uq
  on public.medicyn_afiliado (tipo_doc, nro_doc) where nro_doc is not null;

create table if not exists public.medicyn_afiliado_log (
  id            bigint generated always as identity primary key,
  nro_afiliado  text not null,
  accion        text not null,             -- alta | modificacion | baja | reactivacion
  cambios       jsonb not null,            -- {campo: {antes, despues}}
  usuario       text,
  en            timestamptz not null default now()
);
create index if not exists medicyn_afiliado_log_nro on public.medicyn_afiliado_log (nro_afiliado, en desc);

alter table public.medicyn_afiliado enable row level security;
alter table public.medicyn_afiliado_log enable row level security;
drop policy if exists "medicyn afiliados: lectura" on public.medicyn_afiliado;
create policy "medicyn afiliados: lectura" on public.medicyn_afiliado for select using (public.medicyn_afiliados_puede());
drop policy if exists "medicyn afiliados log: lectura" on public.medicyn_afiliado_log;
create policy "medicyn afiliados log: lectura" on public.medicyn_afiliado_log for select using (public.medicyn_afiliados_puede());
revoke insert, update, delete on public.medicyn_afiliado, public.medicyn_afiliado_log from anon, authenticated;

-- ---------------------------------------------------------------------
-- Carga inicial: un afiliado por cada N° del Anexo II C, con el nombre tal
-- como figura (el más repetido si hay variantes) y sus diagnósticos.
-- Sólo inserta los que faltan: correrlo de nuevo no pisa lo cargado.
-- ---------------------------------------------------------------------
insert into public.medicyn_afiliado (nro_afiliado, apellido_nombres, diagnosticos, origen, creado_por)
select n.nro_afiliado,
       (select p.afiliado from public.medicyn_padron p where p.nro_afiliado = n.nro_afiliado
         group by p.afiliado order by count(*) desc, p.afiliado limit 1),
       (select string_agg(distinct nullif(trim(p.diagnostico), ''), ' / ') from public.medicyn_padron p where p.nro_afiliado = n.nro_afiliado),
       'anexo', 'Carga inicial desde el Anexo II C'
  from (select distinct nro_afiliado from public.medicyn_padron where nro_afiliado is not null) n
on conflict (nro_afiliado) do nothing;

-- ---------------------------------------------------------------------
-- CUIL/CUIT: dígito verificador (módulo 11).
-- ---------------------------------------------------------------------
create or replace function public.medicyn_cuil_ok(c text) returns boolean
language plpgsql immutable as $$
declare
  w int[] := array[5,4,3,2,7,6,5,4,3,2];
  s int := 0; d int;
begin
  if c is null or c !~ '^[0-9]{11}$' then return false; end if;
  for i in 1..10 loop s := s + substr(c, i, 1)::int * w[i]; end loop;
  d := 11 - (s % 11);
  if d = 11 then d := 0; elsif d = 10 then d := 9; end if;
  return d = substr(c, 11, 1)::int;
end $$;

-- ---------------------------------------------------------------------
-- Tratamientos de cada afiliado según el Anexo: uno por presentación exacta,
-- con la autorización que vence última (mismo criterio que la pantalla).
-- ---------------------------------------------------------------------
create or replace function public.medicyn__tratamientos()
returns table (nro text, clave text, producto text, presentacion text, dosis numeric,
               desde date, hasta date, cobertura smallint)
language sql stable security definer set search_path = public as $$
  select distinct on (p.nro_afiliado, coalesce(pr.pres_clave, p.producto_texto))
         p.nro_afiliado, coalesce(pr.pres_clave, p.producto_texto), p.producto_texto, pr.pres_texto,
         p.dosis_mensual, p.fecha_desde, p.fecha_hasta, p.cobertura
    from public.medicyn_padron p
    left join public.medicyn_producto pr on pr.producto_texto = p.producto_texto
   order by p.nro_afiliado, coalesce(pr.pres_clave, p.producto_texto), p.fecha_hasta desc nulls last, p.fila
$$;
revoke all on function public.medicyn__tratamientos() from public, anon, authenticated;

-- Qué datos clave le faltan a una ficha.
create or replace function public.medicyn__faltan(a public.medicyn_afiliado) returns text[]
language sql immutable as $$
  select array_remove(array[
    case when a.nro_doc is null then 'DNI' end,
    case when a.fecha_nac is null then 'fecha de nacimiento' end,
    case when a.calle is null or a.numero is null or a.localidad is null then 'domicilio' end,
    case when a.tel_celular is null and a.tel_alternativo is null then 'teléfono' end
  ], null)
$$;

-- ---------------------------------------------------------------------
-- Listado para la pantalla.
-- ---------------------------------------------------------------------
create or replace function public.medicyn_afiliados_lista() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.medicyn_afiliados_puede() then raise exception 'Sin permiso para ver afiliados'; end if;
  return coalesce((
    with t as (select * from public.medicyn__tratamientos()),
    r as (
      select nro, count(*) meds,
             count(*) filter (where hasta < current_date) vencidas,
             count(*) filter (where hasta >= current_date and hasta <= current_date + 30) por_vencer,
             bool_or(cobertura = 100) c100, bool_or(cobertura = 40) c40
        from t group by nro),
    w as (select nro_afiliado, min(telefono) tel from public.medicyn_wsp_vinculo group by 1)
    select jsonb_agg(jsonb_build_object(
             'nro', a.nro_afiliado, 'nombre', a.apellido_nombres, 'tipo_doc', a.tipo_doc, 'doc', a.nro_doc,
             'localidad', a.localidad, 'tel', coalesce(a.tel_celular, a.tel_alternativo), 'estado', a.estado,
             'condicion', a.condicion, 'discapacidad', a.discapacidad, 'origen', a.origen,
             'cobertura', case when r.c100 and r.c40 then 'mix' when r.c100 then '100' when r.c40 then '40' end,
             'meds', coalesce(r.meds, 0), 'vencidas', coalesce(r.vencidas, 0), 'por_vencer', coalesce(r.por_vencer, 0),
             'whatsapp', w.tel is not null, 'faltan', to_jsonb(public.medicyn__faltan(a)),
             'modificado_en', a.modificado_en)
           order by a.apellido_nombres)
      from public.medicyn_afiliado a
      left join r on r.nro = a.nro_afiliado
      left join w on w.nro_afiliado = a.nro_afiliado), '[]'::jsonb);
end $$;

-- ---------------------------------------------------------------------
-- Ficha completa de un afiliado.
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
    'anexo', (select jsonb_build_object('renglones', count(*), 'nombres', jsonb_agg(distinct p.afiliado))
                from public.medicyn_padron p where p.nro_afiliado = p_nro),
    'whatsapp', coalesce((select jsonb_agg(jsonb_build_object('telefono', v.telefono, 'verificado_en', v.verificado_en))
                            from public.medicyn_wsp_vinculo v where v.nro_afiliado = p_nro), '[]'::jsonb),
    'historial', coalesce((select jsonb_agg(to_jsonb(l) - 'id' - 'nro_afiliado' order by l.en desc)
                             from (select * from public.medicyn_afiliado_log where nro_afiliado = p_nro
                                    order by en desc limit 50) l), '[]'::jsonb));
end $$;

-- ---------------------------------------------------------------------
-- Alta y modificación. p = los campos de la ficha (los que no vienen no se
-- tocan; un campo que viene vacío o null se borra). p_alta = es un afiliado
-- nuevo. Valida todo acá: la pantalla también valida, pero manda la base.
-- ---------------------------------------------------------------------
create or replace function public.medicyn_afiliado_guardar(p jsonb, p_alta boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  antes public.medicyn_afiliado;
  r public.medicyn_afiliado;
  k text; v jsonb;
  limpio jsonb := '{}'::jsonb;
  cambios jsonb := '{}'::jsonb;
  otro text;
  accion text;
  meta text[] := array['origen','creado_por','creado_en','modificado_por','modificado_en'];
begin
  if not public.medicyn_afiliados_puede() then raise exception 'Sin permiso para cargar afiliados'; end if;
  if p is null or jsonb_typeof(p) <> 'object' then raise exception 'Faltan los datos del afiliado'; end if;

  -- Sólo columnas de la ficha; texto recortado y vacío = null.
  for k, v in select * from jsonb_each(p) loop
    if k = any(meta) then continue; end if;
    if not exists (select 1 from information_schema.columns
                    where table_schema = 'public' and table_name = 'medicyn_afiliado' and column_name = k) then
      raise exception 'Campo desconocido: %', k;
    end if;
    if jsonb_typeof(v) = 'string' then
      v := case when btrim(v #>> '{}') = '' then 'null'::jsonb else to_jsonb(btrim(v #>> '{}')) end;
    end if;
    limpio := limpio || jsonb_build_object(k, v);
  end loop;

  if p_alta then
    if coalesce(limpio ->> 'nro_afiliado', '') = '' then raise exception 'Falta el N° de afiliado'; end if;
    if exists (select 1 from public.medicyn_afiliado where nro_afiliado = limpio ->> 'nro_afiliado') then
      raise exception 'Ya existe un afiliado con el N° %', limpio ->> 'nro_afiliado';
    end if;
    r := jsonb_populate_record(null::public.medicyn_afiliado,
           jsonb_build_object('tipo_doc', 'DNI', 'estado', 'activo', 'condicion', 'titular',
                              'discapacidad', false, 'cel_whatsapp', true) || limpio);
    r.origen := 'alta'; r.creado_por := public.medicyn__usuario(); r.creado_en := now();
    if r.fecha_alta is null then r.fecha_alta := current_date; end if;
  else
    select * into antes from public.medicyn_afiliado where nro_afiliado = coalesce(limpio ->> 'nro_afiliado', p ->> 'nro_afiliado') for update;
    if not found then raise exception 'No existe el afiliado N° %', p ->> 'nro_afiliado'; end if;
    r := jsonb_populate_record(antes, limpio);
    r.nro_afiliado := antes.nro_afiliado;   -- el número no se cambia
  end if;

  -- Validaciones
  if r.apellido_nombres is null or length(r.apellido_nombres) < 3 then raise exception 'Falta el apellido y nombre'; end if;
  if r.nro_afiliado !~ '^[0-9]{1,10}$' then raise exception 'El N° de afiliado tiene que ser sólo números'; end if;
  if r.nro_doc is not null then
    r.nro_doc := upper(regexp_replace(r.nro_doc, '[.\s-]', '', 'g'));
    if r.tipo_doc in ('DNI','LC','LE') and r.nro_doc !~ '^[0-9]{6,8}$' then
      raise exception 'El % tiene que tener entre 6 y 8 números', r.tipo_doc;
    elsif r.nro_doc !~ '^[A-Z0-9]{5,12}$' then
      raise exception 'El número de documento no es válido';
    end if;
    select nro_afiliado into otro from public.medicyn_afiliado
     where tipo_doc = r.tipo_doc and nro_doc = r.nro_doc and nro_afiliado <> r.nro_afiliado limit 1;
    if otro is not null then raise exception 'Ese documento ya está cargado en el afiliado N° %', otro; end if;
  end if;
  if r.cuil is not null then
    r.cuil := regexp_replace(r.cuil, '[^0-9]', '', 'g');
    if not public.medicyn_cuil_ok(r.cuil) then raise exception 'El CUIL no es válido (revisá los números)'; end if;
  end if;
  if r.fecha_nac is not null and (r.fecha_nac > current_date or r.fecha_nac < date '1900-01-01') then
    raise exception 'La fecha de nacimiento no es válida';
  end if;
  if r.condicion = 'familiar' and r.parentesco is null then raise exception 'Falta el parentesco con el titular'; end if;
  if r.condicion = 'titular' then r.parentesco := null; r.nro_titular := null; end if;
  if r.estado = 'baja' and (r.fecha_baja is null or r.motivo_baja is null) then
    raise exception 'Para dar de baja hacen falta la fecha y el motivo';
  end if;
  if r.estado <> 'baja' then r.fecha_baja := null; r.motivo_baja := null; end if;
  if r.email is not null then
    r.email := lower(r.email);
    if r.email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' then raise exception 'El email no es válido'; end if;
  end if;
  if r.tel_celular is not null and length(regexp_replace(r.tel_celular, '[^0-9]', '', 'g')) not between 8 and 13 then
    raise exception 'El celular no es válido: poné la característica y el número';
  end if;
  if r.tel_alternativo is not null and length(regexp_replace(r.tel_alternativo, '[^0-9]', '', 'g')) not between 6 and 13 then
    raise exception 'El teléfono alternativo no es válido';
  end if;
  if r.resp_tel is not null and length(regexp_replace(r.resp_tel, '[^0-9]', '', 'g')) not between 6 and 13 then
    raise exception 'El teléfono del responsable no es válido';
  end if;
  if r.cod_postal is not null then
    r.cod_postal := upper(replace(r.cod_postal, ' ', ''));
    if r.cod_postal !~ '^([0-9]{4}|[A-Z][0-9]{4}[A-Z]{3})$' then raise exception 'El código postal no es válido (4 números, o el CPA: S2000ABC)'; end if;
  end if;
  if r.discapacidad is not true then r.cud_nro := null; r.cud_vence := null; end if;

  -- Qué cambió
  if p_alta then
    for k, v in select * from jsonb_each(to_jsonb(r)) loop
      if k = any(meta) or v = 'null'::jsonb then continue; end if;
      cambios := cambios || jsonb_build_object(k, jsonb_build_object('antes', null, 'despues', v));
    end loop;
    accion := 'alta';
  else
    for k, v in select * from jsonb_each(to_jsonb(r)) loop
      if k = any(meta) then continue; end if;
      if (to_jsonb(antes) -> k) is distinct from v then
        cambios := cambios || jsonb_build_object(k, jsonb_build_object('antes', to_jsonb(antes) -> k, 'despues', v));
      end if;
    end loop;
    if cambios = '{}'::jsonb then
      return jsonb_build_object('nro', r.nro_afiliado, 'cambios', 0);
    end if;
    accion := case when antes.estado <> 'baja' and r.estado = 'baja' then 'baja'
                   when antes.estado = 'baja' and r.estado <> 'baja' then 'reactivacion'
                   else 'modificacion' end;
    r.modificado_por := public.medicyn__usuario(); r.modificado_en := now();
  end if;

  if p_alta then
    insert into public.medicyn_afiliado select r.*;
  else
    update public.medicyn_afiliado set
      nro_medycin = r.nro_medycin, apellido_nombres = r.apellido_nombres, tipo_doc = r.tipo_doc, nro_doc = r.nro_doc,
      cuil = r.cuil, sexo = r.sexo, fecha_nac = r.fecha_nac, nacionalidad = r.nacionalidad,
      estado = r.estado, fecha_alta = r.fecha_alta, plan = r.plan, condicion = r.condicion, parentesco = r.parentesco,
      nro_titular = r.nro_titular, discapacidad = r.discapacidad, cud_nro = r.cud_nro, cud_vence = r.cud_vence,
      fecha_baja = r.fecha_baja, motivo_baja = r.motivo_baja,
      tel_celular = r.tel_celular, cel_whatsapp = r.cel_whatsapp, tel_alternativo = r.tel_alternativo, email = r.email,
      calle = r.calle, numero = r.numero, piso = r.piso, depto = r.depto, barrio = r.barrio, localidad = r.localidad,
      provincia = r.provincia, cod_postal = r.cod_postal, entre_calles = r.entre_calles,
      indicaciones_entrega = r.indicaciones_entrega, horario_entrega = r.horario_entrega,
      resp_nombre = r.resp_nombre, resp_vinculo = r.resp_vinculo, resp_tel = r.resp_tel, resp_doc = r.resp_doc,
      medico_nombre = r.medico_nombre, medico_matricula = r.medico_matricula, medico_tel = r.medico_tel,
      diagnosticos = r.diagnosticos, observaciones = r.observaciones,
      modificado_por = r.modificado_por, modificado_en = r.modificado_en
    where nro_afiliado = r.nro_afiliado;
  end if;

  insert into public.medicyn_afiliado_log (nro_afiliado, accion, cambios, usuario)
  values (r.nro_afiliado, accion, cambios, public.medicyn__usuario());

  return jsonb_build_object('nro', r.nro_afiliado, 'cambios', (select count(*) from jsonb_object_keys(cambios)));
end $$;

revoke all on function public.medicyn_afiliados_lista(), public.medicyn_afiliado(text),
  public.medicyn_afiliado_guardar(jsonb, boolean) from public, anon;
grant execute on function public.medicyn_afiliados_lista(), public.medicyn_afiliado(text),
  public.medicyn_afiliado_guardar(jsonb, boolean), public.medicyn_afiliados_puede() to authenticated;
