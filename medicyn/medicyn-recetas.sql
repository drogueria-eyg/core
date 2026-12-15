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
  archivo             text not null,              -- ruta dentro del depósito medicyn-recetas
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
create or replace function public.medicyn_receta_confirmar(p_id bigint, p_nro text, p jsonb) returns jsonb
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
  if not public.medicyn_afiliados_puede() then raise exception 'Sin permiso para cargar recetas'; end if;
  select * into r from public.medicyn_receta where id = p_id for update;
  if not found then raise exception 'La receta ya no existe (¿se descartó?)'; end if;
  if r.estado <> 'leida' then raise exception 'Esa receta ya estaba confirmada'; end if;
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
    confirmada_por      = public.medicyn__usuario(),
    confirmada_en       = now()
  where id = p_id;

  insert into public.medicyn_afiliado_log (nro_afiliado, accion, cambios, usuario)
  values (p_nro, 'receta', jsonb_build_object('receta', p_id, 'fecha', v_fecha,
          'medicamentos', jsonb_array_length(v_meds)), public.medicyn__usuario());

  return jsonb_build_object('id', p_id, 'nro', p_nro, 'vigencia_hasta', v_hasta);
end $$;

revoke all on function public.medicyn_receta_confirmar(bigint, text, jsonb) from public, anon;
grant execute on function public.medicyn_receta_confirmar(bigint, text, jsonb) to authenticated, service_role;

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
