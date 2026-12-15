-- ===== IPAM Salud - Medycin · tablero principal =====
-- Lo que pasa en el módulo, en una sola pantalla (medicyn/tablero.html):
--   · quién está conectado ahora y qué está mirando;
--   · qué hizo cada persona del equipo (ingresos, fichas vistas, cambios, recetas);
--   · afiliados nuevos, recetas que llegaron o esperan revisión, vencimientos;
--   · las conversaciones de WhatsApp con Medy, marcando las que están en vivo.
-- No guarda datos de salud nuevos: sólo quién entró, a qué pantalla y qué ficha abrió.
-- Requiere medicyn-afiliados.sql, medicyn-recetas.sql y medicyn-wsp.sql.

-- ---------- Registro de uso ----------
create table if not exists public.medicyn_actividad (
  id            bigserial primary key,
  usuario       text not null,                 -- email de quien usa el módulo
  tipo          text not null check (tipo in ('ingreso', 'pantalla', 'ficha')),
  pantalla      text,                          -- tablero | afiliados | cronicos | portal
  nro_afiliado  text,                          -- la ficha que abrió (tipo 'ficha')
  en            timestamptz not null default now()
);
create index if not exists medicyn_actividad_en on public.medicyn_actividad (en desc);
create index if not exists medicyn_actividad_usuario on public.medicyn_actividad (usuario, en desc);
alter table public.medicyn_actividad enable row level security;
revoke all on public.medicyn_actividad from public, anon, authenticated;
comment on table public.medicyn_actividad is 'Medycin: quién entró al módulo, a qué pantalla y qué ficha abrió. Se escribe sólo con medicyn_actividad_registrar.';

-- Quién está conectado: una fila por persona, se actualiza cada minuto mientras la pantalla está a la vista.
create table if not exists public.medicyn_presencia (
  usuario       text primary key,
  pantalla      text,
  nro_afiliado  text,
  desde         timestamptz not null default now(),   -- desde cuándo está conectado sin cortes
  visto_en      timestamptz not null default now()
);
alter table public.medicyn_presencia enable row level security;
revoke all on public.medicyn_presencia from public, anon, authenticated;

create or replace function public.medicyn_actividad_registrar(p_tipo text, p_pantalla text default null, p_nro text default null)
returns void language plpgsql security definer set search_path = public as $$
declare
  u text := lower(nullif(auth.jwt() ->> 'email', ''));
  v_pant text := case when p_pantalla in ('tablero', 'afiliados', 'cronicos', 'portal') then p_pantalla end;
  v_nro text := case when p_nro ~ '^\d{1,20}$' then p_nro end;
begin
  if u is null or not public.medicyn_afiliados_puede() then raise exception 'Sin permiso'; end if;
  if p_tipo not in ('ingreso', 'pantalla', 'ficha', 'latido') then raise exception 'Tipo desconocido'; end if;

  -- Lo mismo dos veces seguidas (recargar la página) cuenta una sola vez.
  if p_tipo <> 'latido' and not exists (
       select 1 from public.medicyn_actividad a
        where a.usuario = u and a.tipo = p_tipo and a.pantalla is not distinct from v_pant
          and a.nro_afiliado is not distinct from v_nro and a.en > now() - interval '2 minutes') then
    insert into public.medicyn_actividad (usuario, tipo, pantalla, nro_afiliado) values (u, p_tipo, v_pant, v_nro);
  end if;

  insert into public.medicyn_presencia as p (usuario, pantalla, nro_afiliado, desde, visto_en)
  values (u, v_pant, v_nro, now(), now())
  on conflict (usuario) do update set
    pantalla = coalesce(excluded.pantalla, p.pantalla),
    nro_afiliado = case when excluded.pantalla is null then p.nro_afiliado else excluded.nro_afiliado end,
    desde = case when p.visto_en < now() - interval '10 minutes' then now() else p.desde end,
    visto_en = now();

  -- El registro se guarda un año.
  if random() < 0.005 then delete from public.medicyn_actividad where en < now() - interval '1 year'; end if;
end $$;
revoke all on function public.medicyn_actividad_registrar(text, text, text) from public, anon;
grant execute on function public.medicyn_actividad_registrar(text, text, text) to authenticated;

-- ---------- Tablero ----------
-- Nombre para mostrar. Al equipo de Medycin el personal propio le figura como "Administración"
-- (la sección no nombra a nadie más que a Medycin); Administración y Dirección ven el nombre.
create or replace function public.medicyn__nombre(p_usuario text, p_staff boolean)
returns text language sql stable security definer set search_path = public as $$
  select case
    when p_usuario is null then null
    when p_usuario like 'medy:%' then 'Medy (WhatsApp' || coalesce(', ' || nullif(substr(p_usuario, 6), ''), '') || ')'
    when not p_staff and p_usuario ilike '%@drogueria%' then 'Administración'
    else coalesce((select nullif(trim(c.nombre), '') from public.core_users c where lower(c.email) = lower(p_usuario) limit 1), p_usuario)
  end
$$;
revoke all on function public.medicyn__nombre(text, boolean) from public, anon, authenticated;

create or replace function public.medicyn_tablero()
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_staff boolean := coalesce(public.core_rol() in ('admin', 'direccion'), false);
  v_hoy date := (now() at time zone 'America/Argentina/Buenos_Aires')::date;
  v_ini_hoy timestamptz := (v_hoy::timestamp at time zone 'America/Argentina/Buenos_Aires');
  v_int text[] := coalesce((select numeros_internos from public.medicyn_wsp_config limit 1), '{}');
  v_pru text[] := coalesce((select numeros_prueba from public.medicyn_wsp_config limit 1), '{}');
  r jsonb := '{}';
begin
  if not public.medicyn_afiliados_puede() then raise exception 'Sin permiso'; end if;

  r := r || jsonb_build_object('staff', v_staff, 'ahora', now(), 'hoy', v_hoy);

  -- Números de arriba
  r := r || jsonb_build_object('kpi', jsonb_build_object(
    'afiliados', (select count(*) from medicyn_afiliado where estado = 'activo'),
    'nuevos_7d', (select count(*) from medicyn_afiliado where origen <> 'anexo' and creado_en > now() - interval '7 days'),
    'recetas_revisar', (select count(*) from medicyn_receta where estado = 'leida'),
    'recetas_wsp_7d', (select count(*) from medicyn_receta where origen = 'whatsapp' and cargada_en > now() - interval '7 days'),
    'recetas_hoy', (select count(*) from medicyn_receta where cargada_en >= v_ini_hoy),
    'recetas_vencen_7d', (select count(distinct nro_afiliado) from medicyn_receta
                           where estado = 'confirmada' and vigencia_hasta between v_hoy and v_hoy + 7),
    'meds_vencen_30d', (select count(distinct p.nro_afiliado) from medicyn_padron p
                         join medicyn_afiliado a using (nro_afiliado)
                        where a.estado = 'activo' and p.fecha_hasta between v_hoy and v_hoy + 30),
    'chats_vivo', (select count(*) from medicyn_wsp_contacto where ultimo_mensaje_en > now() - interval '15 minutes'
                     and not (telefono = any (v_int))),
    'chats_hoy', (select count(distinct m.telefono) from medicyn_wsp_mensaje m
                   where m.direccion = 'entrante' and m.creado_en >= v_ini_hoy and not (m.telefono = any (v_int))),
    'derivados_7d', (select count(*) from medicyn_wsp_contacto where derivado_en > now() - interval '7 days'),
    'cambios_hoy', (select count(*) from medicyn_afiliado_log where en >= v_ini_hoy),
    'en_linea', (select count(*) from medicyn_presencia where visto_en > now() - interval '3 minutes')
  ));

  -- Conversaciones de las últimas 48 horas, la más reciente primero.
  r := r || jsonb_build_object('chats', coalesce((
    select jsonb_agg(x order by x.ultimo desc) from (
      select c.telefono,
             c.nombre_perfil as perfil,
             c.telefono = any (v_int) as interno,
             c.telefono = any (v_pru) as prueba,
             v.nro_afiliado as nro,
             a.apellido_nombres as afiliado,
             c.ultimo_mensaje_en as ultimo,
             c.ultimo_mensaje_en > now() - interval '15 minutes' as en_vivo,
             coalesce(c.atendiendo_hasta > now(), false) as respondiendo,
             c.pausado,
             c.derivado_en,
             c.derivado_motivo,
             (select count(*) from medicyn_wsp_mensaje m where m.telefono = c.telefono and m.creado_en >= v_ini_hoy) as mensajes_hoy,
             (select jsonb_build_object('autor', m.autor, 'tipo', m.tipo, 'texto', left(m.texto, 160), 'en', m.creado_en)
                from medicyn_wsp_mensaje m where m.telefono = c.telefono order by m.creado_en desc limit 1) as ultimo_msg,
             -- Escribió y Medy todavía no le contestó.
             coalesce((select m.direccion = 'entrante' from medicyn_wsp_mensaje m where m.telefono = c.telefono order by m.creado_en desc limit 1), false) as espera
        from medicyn_wsp_contacto c
        left join medicyn_wsp_vinculo v on v.telefono = c.telefono
        left join medicyn_afiliado a on a.nro_afiliado = v.nro_afiliado
       where c.ultimo_mensaje_en > now() - interval '48 hours'
       order by c.ultimo_mensaje_en desc limit 15) x), '[]'));

  -- Recetas que esperan revisión.
  r := r || jsonb_build_object('recetas', coalesce((
    select jsonb_agg(x order by x.cargada_en desc) from (
      select rc.id, rc.origen, rc.cargada_en, public.medicyn__nombre(rc.cargada_por, v_staff) as por,
             rc.nro_afiliado as nro, a.apellido_nombres as afiliado,
             nullif(trim(coalesce(rc.leido #>> '{paciente,apellido_nombres}', '')), '') as paciente,
             rc.archivo is not null as archivo,
             jsonb_array_length(coalesce(rc.leido -> 'medicamentos', '[]')) as medicamentos
        from medicyn_receta rc left join medicyn_afiliado a on a.nro_afiliado = rc.nro_afiliado
       where rc.estado = 'leida' order by rc.cargada_en desc limit 20) x), '[]'));

  -- Afiliados nuevos (los que no vinieron del Anexo), últimos 30 días.
  r := r || jsonb_build_object('nuevos', coalesce((
    select jsonb_agg(x order by x.creado_en desc) from (
      select a.nro_afiliado as nro, a.apellido_nombres as afiliado, a.creado_en, a.origen,
             public.medicyn__nombre(a.creado_por, v_staff) as por
        from medicyn_afiliado a
       where a.origen <> 'anexo' and a.creado_en > now() - interval '30 days'
       order by a.creado_en desc limit 12) x), '[]'));

  -- Lo último que pasó: cambios en fichas, recetas que llegaron, WhatsApp vinculados y (sólo
  -- para Administración y Dirección) quién entró.
  r := r || jsonb_build_object('movimientos', coalesce((
    select jsonb_agg(x order by x.en desc) from (
      (select l.en, l.accion as tipo, l.nro_afiliado as nro, a.apellido_nombres as afiliado,
              public.medicyn__nombre(l.usuario, v_staff) as por,
              case when l.accion like 'medicamento%' then l.cambios ->> 'producto'
                   when l.accion = 'modificacion' then (select string_agg(k, ',') from jsonb_object_keys(l.cambios) k)
                   when l.accion like 'receta%' then l.cambios ->> 'fecha' end as detalle
         from medicyn_afiliado_log l left join medicyn_afiliado a using (nro_afiliado)
        order by l.en desc limit 40)
      union all
      (select rc.cargada_en, 'receta_llego', rc.nro_afiliado, a.apellido_nombres,
              public.medicyn__nombre(rc.cargada_por, v_staff), rc.origen
         from medicyn_receta rc left join medicyn_afiliado a on a.nro_afiliado = rc.nro_afiliado
        where rc.origen = 'whatsapp' order by rc.cargada_en desc limit 15)
      union all
      (select v.verificado_en, 'wsp_vinculado', v.nro_afiliado, a.apellido_nombres, null, null
         from medicyn_wsp_vinculo v left join medicyn_afiliado a using (nro_afiliado)
        where v.verificado_en is not null order by v.verificado_en desc limit 15)
      union all
      (select ac.en, 'ingreso', null, null, public.medicyn__nombre(ac.usuario, v_staff), null
         from medicyn_actividad ac where v_staff and ac.tipo = 'ingreso' order by ac.en desc limit 20)
      order by 1 desc limit 40) x), '[]'));

  if v_staff then
    -- Quién está conectado ahora.
    r := r || jsonb_build_object('en_linea', coalesce((
      select jsonb_agg(x order by x.visto_en desc) from (
        select public.medicyn__nombre(p.usuario, true) as nombre, p.usuario, p.pantalla, p.nro_afiliado as nro,
               a.apellido_nombres as afiliado, p.desde, p.visto_en
          from medicyn_presencia p left join medicyn_afiliado a using (nro_afiliado)
         where p.visto_en > now() - interval '3 minutes') x), '[]'));

    -- Qué hizo cada persona en los últimos 7 días.
    r := r || jsonb_build_object('equipo', coalesce((
      select jsonb_agg(x order by x.ultimo desc nulls last) from (
        with gente as (
          select lower(email) u from core_users where activo and rol = 'medycin'
          union select usuario from medicyn_actividad where en > now() - interval '30 days'
          union select lower(usuario) from medicyn_afiliado_log where en > now() - interval '30 days' and usuario like '%@%'
          union select lower(cargada_por) from medicyn_receta where cargada_en > now() - interval '30 days' and cargada_por like '%@%')
        select g.u as usuario, public.medicyn__nombre(g.u, true) as nombre,
               (select c.rol from core_users c where lower(c.email) = g.u limit 1) as rol,
               (select count(*) from medicyn_actividad ac where ac.usuario = g.u and ac.tipo = 'ingreso' and ac.en > now() - interval '7 days') as ingresos,
               (select count(*) from medicyn_actividad ac where ac.usuario = g.u and ac.tipo = 'ficha' and ac.en > now() - interval '7 days') as fichas,
               (select count(*) from medicyn_afiliado_log l where lower(l.usuario) = g.u and l.en > now() - interval '7 days') as cambios,
               (select count(*) from medicyn_afiliado_log l where lower(l.usuario) = g.u and l.accion = 'alta' and l.en > now() - interval '7 days') as altas,
               (select count(*) from medicyn_receta rc where lower(rc.cargada_por) = g.u and rc.cargada_en > now() - interval '7 days') as recetas,
               greatest((select max(en) from medicyn_actividad ac where ac.usuario = g.u),
                        (select max(en) from medicyn_afiliado_log l where lower(l.usuario) = g.u),
                        (select max(cargada_en) from medicyn_receta rc where lower(rc.cargada_por) = g.u)) as ultimo,
               (select max(en) from medicyn_actividad ac where ac.usuario = g.u and ac.tipo = 'ingreso') as ultimo_ingreso,
               exists (select 1 from medicyn_presencia p where p.usuario = g.u and p.visto_en > now() - interval '3 minutes') as en_linea
          from gente g where g.u is not null) x), '[]'));
  end if;

  return r;
end $$;
revoke all on function public.medicyn_tablero() from public, anon;
grant execute on function public.medicyn_tablero() to authenticated;
