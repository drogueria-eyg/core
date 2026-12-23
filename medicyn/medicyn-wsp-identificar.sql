-- ============================================================================
-- Medy · identificar al afiliado con lo que YA mandó (23/12/26)
-- Pedido de Diego: no pedir datos que ya están en la charla (receta, n.º, DNI,
-- nombre, lo que pide). Muy exacto: ante la duda se confirma, con varios del
-- mismo apellido se pregunta. Sólo para medicyn-wsp (service_role).
--
-- Evidencia FUERTE (vincula el teléfono al afiliado sin preguntar):
--   A) su n.º de afiliado, DNI o CUIL escrito (o leído de la receta)
--   B) un n.º con UN dígito distinto + alguna palabra de su nombre
--   C) apellido + algún nombre
--   D) apellido que tiene UN SOLO afiliado + algún medicamento de su autorización nombrado
-- DUDOSA: D sin medicamento, o n.º casi igual sin nombre → se le pide el dato que falta (sin mostrar candidatos).
-- VARIOS: el apellido lo tienen varios afiliados y nada más los distingue.
-- p_confirmado: el n.º que la persona confirmó; se vincula si es un candidato.
-- ============================================================================
create extension if not exists fuzzystrmatch with schema extensions;

-- ¿La palabra w está en la lista de palabras del texto? Tolera una letra mal escrita
-- (dos en palabras largas): "Fabri" / "Fabris", "Pizano" / "Pisano".
create or replace function public.medicyn__palabra_en(w text, ws text[]) returns boolean
language sql immutable set search_path = public, extensions as $f$
  select w = any(ws) or (length(w) >= 5 and exists (
    select 1 from unnest(ws) t where abs(length(t) - length(w)) <= 2 and left(t, 1) = left(w, 1)
       and extensions.levenshtein(t, w) <= case when length(w) >= 8 then 2 else 1 end))
$f$;

-- Cuántos medicamentos de SU autorización nombra el texto (por marca o por droga).
create or replace function public.medicyn__prod_en(p_nro text, ws text[]) returns int
language sql stable set search_path = public, extensions as $f$
  select count(*)::int from medicyn__tratamientos() t
   where t.nro = p_nro
     and (medicyn__palabra_en(split_part(btrim(medicyn__cot_txt(t.producto)), ' ', 1), ws)
       or medicyn__palabra_en(split_part(btrim(medicyn__cot_txt(t.presentacion)), ' ', 1), ws))
$f$;

create or replace function public.medicyn_wsp_identificar(p_tel text, p_texto text, p_perfil text, p_confirmado text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_txt  text := medicyn__cot_txt(coalesce(p_texto, '') || ' ' || coalesce(p_perfil, ''));
  v_nums text[];
  v_ws   text[];
  v_dni  text;
  v_c    jsonb;
  v_fuertes jsonb; v_dudosas jsonb; v_varios int;
  r record;
begin
  select coalesce(array_agg(distinct ltrim(regexp_replace(m[1], '\D', '', 'g'), '0')), '{}') into v_nums
    from regexp_matches(coalesce(p_texto, ''), '(\d[\d.\-]{4,13}\d)', 'g') m;
  select regexp_replace(m[1], '\D', '', 'g') into v_dni
    from regexp_matches(coalesce(p_texto, ''), '(?:dni|d\.n\.i|documento|doc)\.?\s*(?:n[º°o.]*\s*)?(\d{1,2}\.?\d{3}\.?\d{3})', 'gi') m limit 1;

  v_ws := string_to_array(btrim(v_txt), ' ');
  with base as (
    select a.nro_afiliado nro, a.apellido_nombres nombre, a.estado,
           (select array_agg(w) from regexp_split_to_table(btrim(medicyn__cot_txt(a.apellido_nombres)), ' ') w where length(w) >= 3) ws
      from medicyn_afiliado a
  ), ev as (
    select nro, 'A' t, 'su n.º de afiliado' por from base where ltrim(regexp_replace(nro, '\D', '', 'g'), '0') = any(v_nums)
    union all select a.nro_afiliado, 'A', 'su DNI' from medicyn_afiliado a
      where coalesce(a.nro_doc, '') <> '' and ltrim(regexp_replace(a.nro_doc, '\D', '', 'g'), '0') = any(v_nums)
    union all select a.nro_afiliado, 'A', 'su CUIL' from medicyn_afiliado a
      where coalesce(a.cuil, '') <> '' and ltrim(regexp_replace(a.cuil, '\D', '', 'g'), '0') = any(v_nums)
    union all
    select b.nro, case when nom.ok or medicyn__prod_en(b.nro, v_ws) > 0 then 'B' else 'N' end,
           case when nom.ok then 'un n.º casi igual y su nombre' when medicyn__prod_en(b.nro, v_ws) > 0 then 'un n.º casi igual y sus medicamentos' else 'un n.º casi igual' end
      from base b join unnest(v_nums) n on length(n) = length(ltrim(b.nro, '0')) and length(n) >= 6 and n <> ltrim(b.nro, '0')
       and (select count(*) from generate_series(1, length(n)) i where substr(n, i, 1) <> substr(ltrim(b.nro, '0'), i, 1)) = 1,
      lateral (select exists (select 1 from unnest(b.ws) w where length(w) >= 4 and medicyn__palabra_en(w, v_ws)) ok) nom
    union all
    select nro, 'C', 'su apellido y nombre' from base
     where array_length(ws, 1) >= 2 and medicyn__palabra_en(ws[1], v_ws)
       and exists (select 1 from unnest(ws[2:]) n where medicyn__palabra_en(n, v_ws))
    union all
    -- apellido (primera palabra) que aparece en el texto
    select b.nro,
           case when medicyn__prod_en(b.nro, v_ws) > 0
                     and (select count(*) from base x where x.ws[1] = b.ws[1] and medicyn__prod_en(x.nro, v_ws) > 0) = 1 then 'D'
                when (select count(*) from base x where x.ws[1] = b.ws[1]) > 1 then 'V'
                else 'E' end,
           case when medicyn__prod_en(b.nro, v_ws) > 0 then 'su apellido y sus medicamentos' else 'su apellido' end
      from base b where length(b.ws[1]) >= 4 and medicyn__palabra_en(b.ws[1], v_ws)
  ), cand as (
    select e.nro, min(e.t) t, string_agg(distinct e.por, ' y ') por from ev e group by e.nro
  )
  select
    coalesce(jsonb_agg(jsonb_build_object('nro', c.nro, 'nombre', b.nombre, 'estado', b.estado, 'por', c.por))
             filter (where c.t in ('A', 'B', 'C', 'D')), '[]'),
    coalesce(jsonb_agg(jsonb_build_object('nro', c.nro, 'nombre', b.nombre, 'estado', b.estado, 'por', c.por))
             filter (where c.t in ('E', 'N')), '[]'),
    count(*) filter (where c.t = 'V')
    into v_fuertes, v_dudosas, v_varios
    from cand c join base b on b.nro = c.nro;

  -- La persona confirmó un n.º que estaba entre los candidatos.
  if coalesce(p_confirmado, '') <> '' then
    select x into v_c from jsonb_array_elements(v_fuertes || v_dudosas) x
     where ltrim(x->>'nro', '0') = ltrim(regexp_replace(p_confirmado, '\D', '', 'g'), '0') limit 1;
    if v_c is null and v_varios > 0 then
      select jsonb_build_object('nro', a.nro_afiliado, 'nombre', a.apellido_nombres, 'estado', a.estado, 'por', 'el n.º que confirmó')
        into v_c from medicyn_afiliado a
       where ltrim(a.nro_afiliado, '0') = ltrim(regexp_replace(p_confirmado, '\D', '', 'g'), '0')
         and medicyn__palabra_en(split_part(btrim(medicyn__cot_txt(a.apellido_nombres)), ' ', 1), v_ws);
    end if;
    if v_c is not null then v_fuertes := jsonb_build_array(v_c || '{"por":"lo confirmó"}'); v_dudosas := '[]'; v_varios := 0; end if;
  end if;

  if jsonb_array_length(v_fuertes) > 0 then
    insert into medicyn_wsp_contacto (telefono) values (p_tel) on conflict do nothing;
    for r in select x->>'nro' nro from jsonb_array_elements(v_fuertes) x loop
      insert into medicyn_wsp_vinculo (telefono, nro_afiliado) values (p_tel, r.nro)
        on conflict (telefono, nro_afiliado) do update set verificado_en = now();
    end loop;
    -- Con uno solo: se completa su ficha (sólo lo vacío) con el teléfono y el DNI leído.
    if jsonb_array_length(v_fuertes) = 1 then
      update medicyn_afiliado a set
        tel_celular = coalesce(nullif(a.tel_celular, ''), p_tel),
        cel_whatsapp = case when coalesce(a.tel_celular, '') = '' then true else a.cel_whatsapp end,
        nro_doc = case when coalesce(a.nro_doc, '') = '' and length(coalesce(v_dni, '')) between 7 and 8 then v_dni else a.nro_doc end,
        tipo_doc = case when coalesce(a.nro_doc, '') = '' and length(coalesce(v_dni, '')) between 7 and 8 then 'DNI' else a.tipo_doc end,
        modificado_por = 'Medy (WhatsApp)', modificado_en = now()
       where a.nro_afiliado = v_fuertes->0->>'nro'
         and (coalesce(a.tel_celular, '') = '' or (coalesce(a.nro_doc, '') = '' and length(coalesce(v_dni, '')) between 7 and 8));
      if found then
        insert into medicyn_afiliado_log (nro_afiliado, accion, cambios, usuario)
        values (v_fuertes->0->>'nro', 'completado por Medy (WhatsApp)', jsonb_build_object('telefono', p_tel, 'dni', v_dni), 'Medy');
      end if;
    end if;
    return jsonb_build_object('ok', true, 'vinculados', v_fuertes);
  end if;
  -- Nunca se devuelven datos de un candidato no confirmado: sólo QUÉ dato pedir.
  if jsonb_array_length(v_dudosas) > 0 or v_varios > 0 then
    return jsonb_build_object('ok', false, 'motivo', 'falta_dato',
      'pedir', case when exists (select 1 from jsonb_array_elements(v_dudosas) x where x->>'por' = 'un n.º casi igual')
                    and v_varios = 0 and jsonb_array_length(v_dudosas) = 1
                  then 'el apellido y el nombre completo del afiliado'
                  else 'el nombre completo del afiliado (y su n.º de afiliado, tal cual figura en la credencial)' end);
  end if;
  return jsonb_build_object('ok', false, 'motivo', 'no_encontrado');
end $$;
revoke all on function public.medicyn_wsp_identificar(text, text, text, text) from public, anon, authenticated;
grant execute on function public.medicyn_wsp_identificar(text, text, text, text) to service_role;

-- ----------------------------------------------------------------------------
-- verificar_afiliado (n.º + apellido), más tolerante (23/12/26): ceros adelante,
-- puntos y guiones en el n.º; una letra mal en el apellido. Busca en el padrón
-- (autorizaciones) y en las fichas.
-- ----------------------------------------------------------------------------
create or replace function public.medicyn_wsp_verificar(p_tel text, p_nro text, p_apellido text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  v_nro    text := ltrim(regexp_replace(coalesce(p_nro, ''), '\D', '', 'g'), '0');
  v_real   text;
  v_nombre text;
  v_ok     boolean := false;
begin
  if (select count(*) from medicyn_wsp_intento
       where telefono = p_tel and not ok and creado_en > now() - interval '24 hours') >= 5 then
    return jsonb_build_object('ok', false, 'motivo', 'demasiados_intentos');
  end if;

  select x.nro, x.nombre into v_real, v_nombre from (
    select a.nro_afiliado nro, a.apellido_nombres nombre from medicyn_afiliado a
     where v_nro <> '' and ltrim(regexp_replace(a.nro_afiliado, '\D', '', 'g'), '0') = v_nro
    union all
    select p.nro_afiliado, max(p.afiliado) from medicyn_padron p
     where v_nro <> '' and ltrim(regexp_replace(coalesce(p.nro_afiliado, ''), '\D', '', 'g'), '0') = v_nro group by 1
  ) x limit 1;

  if v_nombre is not null then
    select exists (
      select 1 from regexp_split_to_table(btrim(medicyn__cot_txt(p_apellido)), ' ') w
       where length(w) >= 3 and medicyn__palabra_en(w, string_to_array(btrim(medicyn__cot_txt(v_nombre)), ' '))
    ) into v_ok;
  end if;

  insert into medicyn_wsp_intento (telefono, nro_afiliado, ok) values (p_tel, nullif(v_nro, ''), v_ok);
  if not v_ok then
    return jsonb_build_object('ok', false, 'motivo', 'no_coincide');
  end if;
  insert into medicyn_wsp_contacto (telefono) values (p_tel) on conflict do nothing;
  insert into medicyn_wsp_vinculo (telefono, nro_afiliado) values (p_tel, v_real)
    on conflict (telefono, nro_afiliado) do update set verificado_en = now();
  return jsonb_build_object('ok', true, 'nro_afiliado', v_real, 'nombre', v_nombre);
end $$;
