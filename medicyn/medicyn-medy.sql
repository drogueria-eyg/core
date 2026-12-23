-- =====================================================================
-- IPAM Salud - Medycin · Asistente Medy (WhatsApp) — la bandeja de chats
-- =====================================================================
-- Lo que lee y toca la pantalla medicyn/medy.html: todas las charlas del
-- WhatsApp de Medy (341 503-3943), mensaje por mensaje, y los controles:
--   · encender o apagar a Medy para los afiliados (medicyn_wsp_config.activo);
--   · pausar a Medy en una charla cuando la toma una persona (contacto.pausado).
-- Contestar a mano y ver las fotos NO pasa por acá: lo hace la edge function
-- medicyn-wsp (necesita el token de Meta), que pregunta permiso con
-- medicyn_medy_quien().
--
-- Quién: admin, direccion y el equipo de Medycin (rol medycin). El equipo de
-- Medycin no ve las charlas de los números internos (los administradores
-- consultan stock y precios por ahí) ni puede encender o apagar a Medy.
--
-- Requiere medicyn-wsp.sql, medicyn-afiliados.sql (medicyn_afiliados_puede,
-- medicyn_afiliado). Se puede correr de nuevo sin romper nada.
-- =====================================================================

create or replace function public.medicyn__medy_staff() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.core_rol() = any (array['admin','direccion']), false)
$$;

create or replace function public.medicyn__medy_internos() returns text[]
language sql stable security definer set search_path = public as $$
  select coalesce((select numeros_internos from public.medicyn_wsp_config limit 1), '{}')
$$;

-- La lista de charlas, la más reciente primero.
create or replace function public.medicyn_medy_bandeja(p_dias int default 60)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_staff boolean := public.medicyn__medy_staff();
  v_int text[] := public.medicyn__medy_internos();
  v_cfg record;
begin
  if not public.medicyn_afiliados_puede() then raise exception 'Sin permiso'; end if;
  select activo, numeros_prueba into v_cfg from public.medicyn_wsp_config limit 1;

  return jsonb_build_object(
    'staff', v_staff,
    'ahora', now(),
    'activo', coalesce(v_cfg.activo, false),
    'chats', coalesce((
      select jsonb_agg(x order by x.ultimo desc nulls last) from (
        select c.telefono,
               c.nombre_perfil as perfil,
               c.telefono = any (v_int) as interno,
               c.telefono = any (coalesce(v_cfg.numeros_prueba, '{}')) as prueba,
               c.pausado,
               c.derivado_en,
               c.derivado_motivo,
               coalesce(c.atendiendo_hasta > now(), false) as respondiendo,
               (select jsonb_agg(jsonb_build_object('nro', v.nro_afiliado, 'nombre', a.apellido_nombres) order by v.verificado_en)
                  from medicyn_wsp_vinculo v left join medicyn_afiliado a using (nro_afiliado)
                 where v.telefono = c.telefono) as afiliados,
               u.creado_en as ultimo,
               jsonb_build_object('autor', u.autor, 'direccion', u.direccion, 'tipo', u.tipo,
                                  'texto', left(u.texto, 140)) as ultimo_msg,
               -- Mensajes del afiliado desde la última respuesta (de Medy o de una persona).
               (select count(*) from medicyn_wsp_mensaje m
                 where m.telefono = c.telefono and m.direccion = 'entrante'
                   and m.creado_en > coalesce((select max(s.creado_en) from medicyn_wsp_mensaje s
                                                where s.telefono = c.telefono and s.direccion = 'saliente'), '-infinity')) as sin_responder,
               -- WhatsApp sólo deja escribir texto libre hasta 24 h después del último mensaje del afiliado.
               (select max(m.creado_en) from medicyn_wsp_mensaje m
                 where m.telefono = c.telefono and m.direccion = 'entrante') as ultimo_entrante
          from medicyn_wsp_contacto c
          left join lateral (select m.creado_en, m.autor, m.direccion, m.tipo, m.texto
                               from medicyn_wsp_mensaje m where m.telefono = c.telefono
                              order by m.creado_en desc, m.id desc limit 1) u on true
         where (v_staff or not (c.telefono = any (v_int)))
           and coalesce(u.creado_en, c.ultimo_mensaje_en, c.creado_en) > now() - make_interval(days => greatest(p_dias, 1))
      ) x), '[]'::jsonb));
end $$;

-- Una charla completa, del más viejo al más nuevo.
create or replace function public.medicyn_medy_chat(p_tel text, p_limite int default 400)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.medicyn_afiliados_puede() then raise exception 'Sin permiso'; end if;
  if not public.medicyn__medy_staff() and p_tel = any (public.medicyn__medy_internos()) then
    raise exception 'Sin permiso';
  end if;
  return coalesce((
    select jsonb_agg(x order by x.en, x.id) from (
      select m.id, m.direccion, m.autor, m.tipo, m.texto, m.estado, m.creado_en as en,
             -- Lo necesario para mostrar un adjunto (la foto se pide aparte, a medicyn-wsp).
             case when m.tipo in ('image','document','audio','video','sticker') then jsonb_build_object(
               'id', m.crudo -> m.tipo ->> 'id',
               'mime', m.crudo -> m.tipo ->> 'mime_type',
               'nombre', m.crudo -> m.tipo ->> 'filename',
               'texto', m.crudo -> m.tipo ->> 'caption') end as adjunto,
             -- Por qué WhatsApp no mostró el mensaje (tipo "unsupported").
             case when m.tipo = 'unsupported' then m.crudo -> 'errors' -> 0 ->> 'title' end as aviso,
             m.crudo ->> 'por' as por
        from medicyn_wsp_mensaje m
       where m.telefono = p_tel
       order by m.creado_en desc, m.id desc
       limit greatest(least(p_limite, 2000), 1)) x), '[]'::jsonb);
end $$;

-- Pausar a Medy en una charla (la toma una persona) o devolvérsela.
create or replace function public.medicyn_medy_pausar(p_tel text, p_pausado boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not public.medicyn_afiliados_puede() then raise exception 'Sin permiso'; end if;
  if not public.medicyn__medy_staff() and p_tel = any (public.medicyn__medy_internos()) then
    raise exception 'Sin permiso';
  end if;
  update public.medicyn_wsp_contacto set pausado = p_pausado where telefono = p_tel;
  if not found then raise exception 'No existe esa charla'; end if;
  insert into public.medicyn_wsp_traza (telefono, evento, detalle)
  values (p_tel, case when p_pausado then 'pausado_a_mano' else 'devuelto_a_medy' end,
          jsonb_build_object('por', public.medicyn__usuario()));
  return jsonb_build_object('ok', true, 'pausado', p_pausado);
end $$;

-- Encender o apagar a Medy para los afiliados. Sólo Administración y Dirección.
create or replace function public.medicyn_medy_encender(p_activo boolean)
returns jsonb language plpgsql security definer set search_path = public as $$
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección puede encender o apagar a Medy'; end if;
  update public.medicyn_wsp_config set activo = p_activo, actualizado_en = now() where true;  -- Supabase exige WHERE
  insert into public.medicyn_wsp_traza (evento, detalle)
  values (case when p_activo then 'medy_encendido' else 'medy_apagado' end,
          jsonb_build_object('por', public.medicyn__usuario()));
  return jsonb_build_object('ok', true, 'activo', p_activo);
end $$;

-- Para la edge function medicyn-wsp, con el token del usuario: ¿puede tocar esta
-- charla? Devuelve el email (queda en el mensaje que manda).
create or replace function public.medicyn_medy_quien(p_tel text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
begin
  if not public.medicyn_afiliados_puede() then return jsonb_build_object('ok', false); end if;
  if p_tel is not null and not public.medicyn__medy_staff() and p_tel = any (public.medicyn__medy_internos()) then
    return jsonb_build_object('ok', false);
  end if;
  return jsonb_build_object('ok', true, 'email', auth.jwt() ->> 'email', 'staff', public.medicyn__medy_staff());
end $$;

revoke all on function public.medicyn__medy_staff(), public.medicyn__medy_internos() from public, anon;
revoke all on function public.medicyn_medy_bandeja(int), public.medicyn_medy_chat(text, int),
  public.medicyn_medy_pausar(text, boolean), public.medicyn_medy_encender(boolean),
  public.medicyn_medy_quien(text) from public, anon;
grant execute on function public.medicyn__medy_staff(), public.medicyn__medy_internos() to authenticated;
grant execute on function public.medicyn_medy_bandeja(int), public.medicyn_medy_chat(text, int),
  public.medicyn_medy_pausar(text, boolean), public.medicyn_medy_encender(boolean),
  public.medicyn_medy_quien(text) to authenticated;
