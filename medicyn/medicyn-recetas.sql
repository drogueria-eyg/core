-- =====================================================================
-- Medycin · recetas de los afiliados (15/12/2026)
-- Se aplica DESPUÉS de medicyn-afiliados.sql. Sólo estructura: las recetas
-- (archivos y datos) son datos de salud y nunca van a este repo (público).
--
-- Circuito:
--   1. Alguien con permiso (medicyn_afiliados_puede) sube un PDF o una foto
--      desde la ficha. La función `medicyn-receta` guarda el archivo en el
--      depósito privado "medicyn-recetas", la lee con Claude y crea la fila
--      en estado 'leida' con lo que leyó (columna leido, tal cual).
--   2. La persona revisa, corrige y confirma: medicyn_receta_confirmar()
--      copia los datos revisados, la ata al afiliado y deja constancia en el
--      historial. Nada de lo leído se aplica solo.
--   3. Si la descarta, la función borra el archivo y la fila.
-- Los archivos sólo se ven con un enlace firmado de pocos minutos que da la
-- función a quien tiene permiso; el depósito no tiene políticas públicas.
-- =====================================================================

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('medicyn-recetas', 'medicyn-recetas', false, 10485760,
        array['application/pdf', 'image/jpeg', 'image/png', 'image/webp'])
on conflict (id) do update set public = false, file_size_limit = excluded.file_size_limit,
  allowed_mime_types = excluded.allowed_mime_types;

create table if not exists public.medicyn_receta (
  id                  bigserial primary key,
  nro_afiliado        text,                       -- null mientras no se confirma (p. ej. en un alta)
  estado              text not null default 'leida' check (estado in ('leida', 'confirmada')),
  archivo             text,                       -- ruta dentro del depósito medicyn-recetas (null si se cargó a mano)
  archivo_nombre      text,
  archivo_tipo        text,
  archivo_bytes       int,
  leido               jsonb,                      -- lo que leyó Claude, sin tocar
  lectura             jsonb,                      -- modelo, tiempo y consumo de la lectura
  -- lo que confirmó una persona
  tipo                text,                       -- electronica | manuscrita | otro
  cuir                text,                       -- Clave Única de Identificación de Receta
  fecha_receta        date,
  vigencia_desde      date,
  vigencia_hasta      date,
  paciente_nombre     text,
  paciente_doc        text,
  paciente_cobertura  text,
  paciente_nro        text,                       -- N° de afiliado impreso en la receta
  medico_nombre       text,
  medico_matricula    text,
  medico_especialidad text,
  diagnostico         text,
  medicamentos        jsonb not null default '[]'::jsonb,
  observacion         text,
  origen              text not null default 'core' check (origen in ('core', 'whatsapp')),
  cargada_por         text,
  cargada_en          timestamptz not null default now(),
  confirmada_por      text,
  confirmada_en       timestamptz
);
create index if not exists medicyn_receta_afil_idx on public.medicyn_receta (nro_afiliado, fecha_receta desc);
-- Una misma receta (mismo CUIR) no se carga dos veces.
create unique index if not exists medicyn_receta_cuir_uq on public.medicyn_receta (cuir)
  where cuir is not null and estado = 'confirmada';

alter table public.medicyn_receta enable row level security;
drop policy if exists "medicyn: solo autorizados" on public.medicyn_receta;
create policy "medicyn: solo autorizados" on public.medicyn_receta for select using (public.medicyn_afiliados_puede());
revoke all on public.medicyn_receta from anon;
revoke insert, update, delete on public.medicyn_receta from authenticated;

-- ---------------------------------------------------------------------
-- Confirmar una receta leída. p = lo revisado por la persona:
--   tipo, cuir, fecha_receta, vigencia_desde, vigencia_hasta, paciente_nombre,
--   paciente_doc, paciente_cobertura, paciente_nro, medico_nombre,
--   medico_matricula, medico_especialidad, diagnostico, medicamentos (lista),
--   observacion.
-- Sin fecha de vigencia escrita, vale 30 días corridos desde el inicio de
-- vigencia (o desde la fecha de la receta): Decreto 98/2023, art. 1.3.
-- ---------------------------------------------------------------------
-- La validación y el guardado son uno solo para confirmar una receta leída,
-- cargar una a mano y corregir una ya guardada.
create or replace function public.medicyn__receta_aplicar(p_id bigint, p_nro text, p jsonb, p_accion text) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r public.medicyn_receta;
  v_txt  text;
  v_fecha date; v_desde date; v_hasta date;
  v_cuir text;
  v_otra public.medicyn_receta;
  v_meds jsonb;
  f_date constant text := '^\d{4}-\d{2}-\d{2}$';
begin
  select * into r from public.medicyn_receta where id = p_id for update;
  if not found then raise exception 'La receta ya no existe (¿se descartó?)'; end if;
  if not exists (select 1 from public.medicyn_afiliado where nro_afiliado = p_nro) then
    raise exception 'No existe el afiliado N° %', p_nro;
  end if;
  p := coalesce(p, '{}'::jsonb);

  v_txt := nullif(btrim(p ->> 'fecha_receta'), '');
  if v_txt is not null and v_txt !~ f_date then raise exception 'La fecha de la receta no es válida'; end if;
  v_fecha := v_txt::date;
  v_txt := nullif(btrim(p ->> 'vigencia_desde'), '');
  if v_txt is not null and v_txt !~ f_date then raise exception 'El inicio de vigencia no es válido'; end if;
  v_desde := coalesce(v_txt::date, v_fecha);
  v_txt := nullif(btrim(p ->> 'vigencia_hasta'), '');
  if v_txt is not null and v_txt !~ f_date then raise exception 'El fin de vigencia no es válido'; end if;
  v_hasta := coalesce(v_txt::date, v_desde + 29);
  if v_fecha is null then raise exception 'Falta la fecha de la receta'; end if;
  if v_fecha > current_date + 1 then raise exception 'La fecha de la receta es posterior a hoy'; end if;
  if v_hasta < v_desde then raise exception 'La vigencia termina antes de empezar'; end if;

  v_cuir := nullif(regexp_replace(coalesce(p ->> 'cuir', ''), '\s', '', 'g'), '');
  if v_cuir is not null then
    select * into v_otra from public.medicyn_receta where cuir = v_cuir and estado = 'confirmada' and id <> p_id;
    if found then
      raise exception 'Esa receta (CUIR %) ya está cargada: afiliado N° %, del %', v_cuir, v_otra.nro_afiliado, to_char(v_otra.fecha_receta, 'DD/MM/YYYY');
    end if;
  end if;

  v_meds := coalesce(p -> 'medicamentos', '[]'::jsonb);
  if jsonb_typeof(v_meds) <> 'array' then raise exception 'Los medicamentos tienen que venir como lista'; end if;
  if jsonb_array_length(v_meds) = 0 then raise exception 'La receta no tiene ningún medicamento'; end if;

  update public.medicyn_receta set
    nro_afiliado        = p_nro,
    estado              = 'confirmada',
    tipo                = nullif(btrim(p ->> 'tipo'), ''),
    cuir                = v_cuir,
    fecha_receta        = v_fecha,
    vigencia_desde      = v_desde,
    vigencia_hasta      = v_hasta,
    paciente_nombre     = nullif(btrim(p ->> 'paciente_nombre'), ''),
    paciente_doc        = nullif(regexp_replace(coalesce(p ->> 'paciente_doc', ''), '[.\s-]', '', 'g'), ''),
    paciente_cobertura  = nullif(btrim(p ->> 'paciente_cobertura'), ''),
    paciente_nro        = nullif(btrim(p ->> 'paciente_nro'), ''),
    medico_nombre       = nullif(btrim(p ->> 'medico_nombre'), ''),
    medico_matricula    = nullif(btrim(p ->> 'medico_matricula'), ''),
    medico_especialidad = nullif(btrim(p ->> 'medico_especialidad'), ''),
    diagnostico         = nullif(btrim(p ->> 'diagnostico'), ''),
    medicamentos        = v_meds,
    observacion         = nullif(btrim(p ->> 'observacion'), ''),
    confirmada_por      = case when r.estado = 'confirmada' then r.confirmada_por else public.medicyn__usuario() end,
    confirmada_en       = case when r.estado = 'confirmada' then r.confirmada_en else now() end
  where id = p_id;

  insert into public.medicyn_afiliado_log (nro_afiliado, accion, cambios, usuario)
  values (p_nro, p_accion, jsonb_build_object('receta', p_id, 'fecha', v_fecha,
          'medicamentos', jsonb_array_length(v_meds)), public.medicyn__usuario());
  if p_accion = 'receta_editada' and r.nro_afiliado is distinct from p_nro then
    insert into public.medicyn_afiliado_log (nro_afiliado, accion, cambios, usuario)
    values (r.nro_afiliado, 'receta_movida', jsonb_build_object('receta', p_id, 'fecha', v_fecha, 'a', p_nro), public.medicyn__usuario());
  end if;

  return jsonb_build_object('id', p_id, 'nro', p_nro, 'vigencia_hasta', v_hasta);
end $$;
revoke all on function public.medicyn__receta_aplicar(bigint, text, jsonb, text) from public, anon, authenticated;

-- Confirmar una receta leída (de un archivo).
create or replace function public.medicyn_receta_confirmar(p_id bigint, p_nro text, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_estado text;
begin
  -- La clave de servicio la usa sólo Medy, a través de medicyn_receta_wsp_guardar().
  if not (public.medicyn_afiliados_puede() or auth.role() = 'service_role') then raise exception 'Sin permiso para cargar recetas'; end if;
  select estado into v_estado from public.medicyn_receta where id = p_id;
  if not found then raise exception 'La receta ya no existe (¿se descartó?)'; end if;
  if v_estado <> 'leida' then raise exception 'Esa receta ya estaba confirmada'; end if;
  return public.medicyn__receta_aplicar(p_id, p_nro, p, 'receta');
end $$;
revoke all on function public.medicyn_receta_confirmar(bigint, text, jsonb) from public, anon;
grant execute on function public.medicyn_receta_confirmar(bigint, text, jsonb) to authenticated, service_role;

-- Cargar una receta a mano, sin archivo (receta en papel que no se escaneó, o datos dictados).
alter table public.medicyn_receta alter column archivo drop not null;
create or replace function public.medicyn_receta_nueva(p_nro text, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_id bigint;
begin
  if not public.medicyn_afiliados_puede() then raise exception 'Sin permiso para cargar recetas'; end if;
  insert into public.medicyn_receta (estado, archivo, origen, cargada_por, lectura)
  values ('leida', null, 'core', public.medicyn__usuario(), jsonb_build_object('manual', true))
  returning id into v_id;
  return public.medicyn__receta_aplicar(v_id, p_nro, p, 'receta');
end $$;
revoke all on function public.medicyn_receta_nueva(text, jsonb) from public, anon;
grant execute on function public.medicyn_receta_nueva(text, jsonb) to authenticated;

-- Corregir una receta ya guardada (también se puede pasar a otro afiliado).
create or replace function public.medicyn_receta_editar(p_id bigint, p_nro text, p jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_estado text;
begin
  if not public.medicyn_afiliados_puede() then raise exception 'Sin permiso para cargar recetas'; end if;
  select estado into v_estado from public.medicyn_receta where id = p_id;
  if not found then raise exception 'La receta ya no existe'; end if;
  if v_estado <> 'confirmada' then raise exception 'Esa receta todavía no se guardó'; end if;
  return public.medicyn__receta_aplicar(p_id, p_nro, p, 'receta_editada');
end $$;
revoke all on function public.medicyn_receta_editar(bigint, text, jsonb) from public, anon;
grant execute on function public.medicyn_receta_editar(bigint, text, jsonb) to authenticated;

-- Eliminar una receta guardada: lo hace la función medicyn-receta (borra también
-- el archivo, que sólo ella puede tocar). Devuelve la ruta del archivo.
create or replace function public.medicyn_receta_eliminar_srv(p_id bigint, p_usuario text) returns text
language plpgsql security definer set search_path = public as $$
declare r public.medicyn_receta;
begin
  perform set_config('medicyn.usuario', p_usuario, true);
  delete from public.medicyn_receta where id = p_id returning * into r;
  if not found then raise exception 'La receta ya no existe'; end if;
  if r.nro_afiliado is not null then
    insert into public.medicyn_afiliado_log (nro_afiliado, accion, cambios, usuario)
    values (r.nro_afiliado, 'receta_eliminada', jsonb_build_object('receta', p_id, 'fecha', r.fecha_receta,
            'medicamentos', jsonb_array_length(r.medicamentos)), public.medicyn__usuario());
  end if;
  return r.archivo;
end $$;
revoke all on function public.medicyn_receta_eliminar_srv(bigint, text) from public, anon, authenticated;
grant execute on function public.medicyn_receta_eliminar_srv(bigint, text) to service_role;

-- ---------------------------------------------------------------------
-- La ficha ahora trae también las recetas confirmadas del afiliado.
-- (Misma función que en medicyn-afiliados.sql, con la clave 'recetas'.)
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
    'recetas', coalesce((select jsonb_agg(jsonb_build_object(
        'id', x.id, 'tipo', x.tipo, 'cuir', x.cuir, 'fecha', x.fecha_receta,
        'desde', x.vigencia_desde, 'hasta', x.vigencia_hasta,
        'medico', x.medico_nombre, 'matricula', x.medico_matricula, 'especialidad', x.medico_especialidad,
        'diagnostico', x.diagnostico, 'medicamentos', x.medicamentos, 'observacion', x.observacion,
        'origen', x.origen, 'cargada_por', x.confirmada_por, 'cargada_en', x.confirmada_en)
        order by x.fecha_receta desc, x.id desc)
      from public.medicyn_receta x where x.nro_afiliado = p_nro and x.estado = 'confirmada'), '[]'::jsonb),
    'historial', coalesce((select jsonb_agg(to_jsonb(l) - 'id' - 'nro_afiliado' order by l.en desc)
                             from (select * from public.medicyn_afiliado_log where nro_afiliado = p_nro
                                    order by en desc limit 50) l), '[]'::jsonb));
end $$;

-- =====================================================================
-- Recetas por WhatsApp (Medy, modo interno: Diego, Germán y Gisela)
-- 15/12/2026
-- El bot baja la foto o el PDF, lo manda a la función medicyn-receta (queda
-- 'leida', origen 'whatsapp') y muestra lo leído. Sólo con un "sí" de la
-- persona llama a medicyn_receta_wsp_guardar(). Estas dos funciones son sólo
-- para la clave de servicio: ningún usuario del sitio las puede llamar.
-- =====================================================================

-- Lo leído, los afiliados que pueden ser y, de cada uno, lo que ya tiene la
-- ficha y los medicamentos autorizados (para comparar).
create or replace function public.medicyn_receta_wsp_ver(p_id bigint) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare
  r public.medicyn_receta;
  pac jsonb;
  v_nro text; v_doc text; v_cuil text; v_ape text;
begin
  select * into r from public.medicyn_receta where id = p_id;
  if not found then return jsonb_build_object('ok', false, 'error', 'No existe la receta ' || p_id || ' (¿se descartó?)'); end if;
  pac := coalesce(r.leido -> 'paciente', '{}'::jsonb);
  v_nro  := nullif(regexp_replace(coalesce(pac ->> 'nro_afiliado', ''), '\D', '', 'g'), '');
  v_doc  := nullif(regexp_replace(coalesce(pac ->> 'nro_doc', ''), '\D', '', 'g'), '');
  v_cuil := nullif(regexp_replace(coalesce(pac ->> 'cuil', ''), '\D', '', 'g'), '');
  v_ape  := nullif(upper(btrim(split_part(split_part(coalesce(pac ->> 'apellido_nombres', ''), ',', 1), ' ', 1))), '');
  if length(v_ape) < 3 then v_ape := null; end if;

  return jsonb_build_object(
    'ok', true,
    'id', r.id, 'estado', r.estado, 'archivo', r.archivo_nombre,
    'cargada_por', r.cargada_por, 'cargada_en', r.cargada_en,
    'confirmada', case when r.estado = 'confirmada' then jsonb_build_object(
        'afiliado', r.nro_afiliado, 'por', r.confirmada_por, 'en', r.confirmada_en) end,
    'leido', r.leido,
    'misma_receta_ya_cargada', (select jsonb_build_object('id', o.id, 'afiliado', o.nro_afiliado, 'fecha', o.fecha_receta)
        from public.medicyn_receta o
       where o.estado = 'confirmada' and o.id <> r.id and o.cuir is not null
         and o.cuir = nullif(regexp_replace(coalesce(r.leido ->> 'cuir', ''), '\s', '', 'g'), '') limit 1),
    'candidatos', coalesce((
      select jsonb_agg(c order by c ->> 'orden') from (
        select jsonb_build_object(
          'orden', case when a.nro_afiliado = v_nro then 1 when a.nro_doc = v_doc then 2 when a.cuil = v_cuil then 3 else 4 end,
          'coincide_por', array_remove(array[
              case when a.nro_afiliado = v_nro then 'n.º de afiliado' end,
              case when a.nro_doc = v_doc then 'documento' end,
              case when a.cuil = v_cuil then 'CUIL' end,
              case when v_ape is not null and upper(a.apellido_nombres) like v_ape || '%' then 'apellido' end], null),
          'nro_afiliado', a.nro_afiliado, 'apellido_nombres', a.apellido_nombres, 'estado', a.estado,
          'ficha', jsonb_build_object('tipo_doc', a.tipo_doc, 'nro_doc', a.nro_doc, 'cuil', a.cuil, 'sexo', a.sexo,
             'fecha_nac', a.fecha_nac, 'medico_nombre', a.medico_nombre, 'medico_matricula', a.medico_matricula,
             'diagnosticos', a.diagnosticos),
          'autorizados', coalesce((select jsonb_agg(jsonb_build_object('producto', t.producto, 'hasta', t.hasta,
                 'vigente', t.hasta is null or t.hasta >= current_date) order by t.producto)
               from public.medicyn__tratamientos() t where t.nro = a.nro_afiliado), '[]'::jsonb)) c
          from public.medicyn_afiliado a
         where a.nro_afiliado = v_nro or a.nro_doc = v_doc or a.cuil = v_cuil
            or (v_ape is not null and upper(a.apellido_nombres) like v_ape || '%')
         order by 1 limit 6) x), '[]'::jsonb));
end $$;

-- Confirma la receta con lo leído (más las correcciones que dio la persona) y,
-- si se pide, completa en la ficha SÓLO los datos que estaban vacíos.
-- p_cambios: {"fecha_receta": "2026-12-11", ...} con las claves de medicyn_receta_confirmar().
create or replace function public.medicyn_receta_wsp_guardar(p_id bigint, p_nro text, p_usuario text,
    p_completar boolean default false, p_cambios jsonb default '{}'::jsonb) returns jsonb
language plpgsql security definer set search_path = public as $$
declare
  r public.medicyn_receta;
  L jsonb; pac jsonb; med jsonb;
  p jsonb;
  a public.medicyn_afiliado;
  res jsonb;
  cambios jsonb := '{}'::jsonb;
  omitidos text[] := '{}';
  v text; v_diag text; otro text;
begin
  if coalesce(btrim(p_usuario), '') = '' then raise exception 'Falta quién confirma'; end if;
  perform set_config('medicyn.usuario', 'medy:' || btrim(p_usuario), true);
  select * into r from public.medicyn_receta where id = p_id;
  if not found then raise exception 'La receta ya no existe (¿se descartó?)'; end if;
  L := coalesce(r.leido, '{}'::jsonb);
  pac := coalesce(L -> 'paciente', '{}'::jsonb);
  med := coalesce(L -> 'medico', '{}'::jsonb);
  v_diag := nullif(btrim(concat_ws(' ', nullif(L ->> 'diagnostico', ''),
              case when coalesce(L ->> 'diagnostico_codigo', '') <> ''
                    and position(L ->> 'diagnostico_codigo' in coalesce(L ->> 'diagnostico', '')) = 0
                   then '(' || (L ->> 'diagnostico_codigo') || ')' end)), '');
  p := jsonb_strip_nulls(jsonb_build_object(
    'tipo', L ->> 'tipo', 'cuir', L ->> 'cuir',
    'fecha_receta', L ->> 'fecha_receta', 'vigencia_desde', L ->> 'vigencia_desde', 'vigencia_hasta', L ->> 'vigencia_hasta',
    'paciente_nombre', pac ->> 'apellido_nombres', 'paciente_doc', pac ->> 'nro_doc',
    'paciente_cobertura', pac ->> 'cobertura', 'paciente_nro', pac ->> 'nro_afiliado',
    'medico_nombre', med ->> 'apellido_nombres', 'medico_matricula', med ->> 'matricula',
    'medico_especialidad', med ->> 'especialidad', 'diagnostico', v_diag,
    'medicamentos', L -> 'medicamentos', 'observacion', 'Cargada por WhatsApp'))
    || coalesce(p_cambios, '{}'::jsonb);
  res := public.medicyn_receta_confirmar(p_id, p_nro, p);

  if p_completar then
    select * into a from public.medicyn_afiliado where nro_afiliado = p_nro for update;
    -- Documento
    v := nullif(regexp_replace(coalesce(p ->> 'paciente_doc', ''), '\D', '', 'g'), '');
    if v is not null and a.nro_doc is null then
      select nro_afiliado into otro from public.medicyn_afiliado where tipo_doc = 'DNI' and nro_doc = v and nro_afiliado <> p_nro limit 1;
      if v !~ '^[0-9]{6,8}$' then omitidos := omitidos || 'documento (no parece un DNI)';
      elsif otro is not null then omitidos := omitidos || ('documento (ya está en el afiliado N° ' || otro || ')');
      else if a.tipo_doc <> 'DNI' then
             cambios := cambios || jsonb_build_object('tipo_doc', jsonb_build_object('antes', a.tipo_doc, 'despues', 'DNI'));
           end if;
           cambios := cambios || jsonb_build_object('nro_doc', jsonb_build_object('antes', null, 'despues', v));
           a.tipo_doc := 'DNI'; a.nro_doc := v;
      end if;
    end if;
    -- CUIL
    v := nullif(regexp_replace(coalesce(pac ->> 'cuil', ''), '\D', '', 'g'), '');
    if v is not null and a.cuil is null then
      if public.medicyn_cuil_ok(v) then cambios := cambios || jsonb_build_object('cuil', jsonb_build_object('antes', null, 'despues', v)); a.cuil := v;
      else omitidos := omitidos || 'CUIL (no es válido)'; end if;
    end if;
    -- Sexo
    v := upper(nullif(btrim(coalesce(pac ->> 'sexo', '')), ''));
    if v in ('F', 'M', 'X') and a.sexo is null then
      cambios := cambios || jsonb_build_object('sexo', jsonb_build_object('antes', null, 'despues', v)); a.sexo := v;
    end if;
    -- Fecha de nacimiento
    v := nullif(btrim(coalesce(pac ->> 'fecha_nac', '')), '');
    if v ~ '^\d{4}-\d{2}-\d{2}$' and a.fecha_nac is null then
      if v::date between date '1900-01-01' and current_date then
        cambios := cambios || jsonb_build_object('fecha_nac', jsonb_build_object('antes', null, 'despues', v)); a.fecha_nac := v::date;
      else omitidos := omitidos || 'fecha de nacimiento (no es válida)'; end if;
    end if;
    -- Médico
    v := nullif(btrim(coalesce(p ->> 'medico_nombre', '')), '');
    if v is not null and a.medico_nombre is null then
      cambios := cambios || jsonb_build_object('medico_nombre', jsonb_build_object('antes', null, 'despues', v)); a.medico_nombre := v;
      v := nullif(btrim(coalesce(p ->> 'medico_matricula', '')), '');
      if v is not null and a.medico_matricula is null then
        cambios := cambios || jsonb_build_object('medico_matricula', jsonb_build_object('antes', null, 'despues', v)); a.medico_matricula := v;
      end if;
    end if;
    -- Diagnóstico: se suma si todavía no figura
    v := nullif(btrim(coalesce(p ->> 'diagnostico', '')), '');
    if v is not null and position(upper(v) in upper(coalesce(a.diagnosticos, ''))) = 0 then
      cambios := cambios || jsonb_build_object('diagnosticos', jsonb_build_object('antes', a.diagnosticos,
                   'despues', concat_ws(E'\n', nullif(a.diagnosticos, ''), v)));
      a.diagnosticos := concat_ws(E'\n', nullif(a.diagnosticos, ''), v);
    end if;

    if cambios <> '{}'::jsonb then
      update public.medicyn_afiliado set tipo_doc = a.tipo_doc, nro_doc = a.nro_doc, cuil = a.cuil, sexo = a.sexo,
             fecha_nac = a.fecha_nac, medico_nombre = a.medico_nombre, medico_matricula = a.medico_matricula,
             diagnosticos = a.diagnosticos, modificado_por = public.medicyn__usuario(), modificado_en = now()
       where nro_afiliado = p_nro;
      insert into public.medicyn_afiliado_log (nro_afiliado, accion, cambios, usuario)
      values (p_nro, 'modificacion', cambios, public.medicyn__usuario());
    end if;
  end if;

  return res || jsonb_build_object('ok', true, 'ficha_completada', cambios, 'no_completado', to_jsonb(omitidos));
end $$;

revoke all on function public.medicyn_receta_wsp_ver(bigint) from public, anon, authenticated;
revoke all on function public.medicyn_receta_wsp_guardar(bigint, text, text, boolean, jsonb) from public, anon, authenticated;
grant execute on function public.medicyn_receta_wsp_ver(bigint) to service_role;
grant execute on function public.medicyn_receta_wsp_guardar(bigint, text, text, boolean, jsonb) to service_role;

-- Gisela (acceso restringido) consulta por medicyn_ro: también fichas y recetas.
create or replace view medicyn_ro.medicyn_afiliado as select * from public.medicyn_afiliado;
create or replace view medicyn_ro.medicyn_receta as
  select id, nro_afiliado, estado, archivo_nombre, tipo, cuir, fecha_receta, vigencia_desde, vigencia_hasta,
         paciente_nombre, paciente_doc, paciente_cobertura, paciente_nro, medico_nombre, medico_matricula,
         medico_especialidad, diagnostico, medicamentos, observacion, origen, cargada_por, cargada_en,
         confirmada_por, confirmada_en
    from public.medicyn_receta;
revoke all on medicyn_ro.medicyn_afiliado, medicyn_ro.medicyn_receta from public, anon, authenticated;
