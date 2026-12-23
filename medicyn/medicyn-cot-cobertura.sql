-- =====================================================================
-- Cotizador · cobertura del afiliado (23/12/2026)
--   medicyn_cot_afiliado_detectar(texto, tel, perfil): reconoce al afiliado
--     por el teléfono de la charla, un n.º de afiliado o DNI escrito en el
--     pedido, o su nombre y apellido.
--   medicyn_cot_cobertura(nro): lo que tiene autorizado (Anexo), con la
--     cobertura, la vigencia y los productos del catálogo que la cumplen.
--   medicyn_cot_afiliado_guardar(nro, tel, dni): completa en la ficha el
--     teléfono y el DNI que falten (nunca pisa un dato cargado) y lo registra.
-- Sólo Administración y Dirección (medicyn__medy_staff), como el cotizador.
-- =====================================================================

create or replace function public.medicyn__cot_txt(t text) returns text
language sql immutable as $$
  select ' ' || regexp_replace(translate(lower(coalesce(t, '')), 'áéíóúüñ', 'aeiouun'), '[^a-z0-9]+', ' ', 'g') || ' '
$$;

create or replace function public.medicyn_cot_afiliado_detectar(p_texto text, p_tel text default null, p_perfil text default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  v_txt text := medicyn__cot_txt(coalesce(p_texto, '') || ' ' || coalesce(p_perfil, ''));
  v_tel text := right(regexp_replace(coalesce(p_tel, ''), '\D', '', 'g'), 10);
  v_nums text[];
  v_ws text[];
  v_out jsonb;
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  select coalesce(array_agg(distinct ltrim(regexp_replace(m[1], '\D', '', 'g'), '0')), '{}') into v_nums
    from regexp_matches(coalesce(p_texto, ''), '(\d[\d.\-]{4,13}\d)', 'g') m;

  v_ws := string_to_array(btrim(v_txt), ' ');
  with base as (
    select a.nro_afiliado nro, (select array_agg(w) from regexp_split_to_table(btrim(medicyn__cot_txt(a.apellido_nombres)), ' ') w where length(w) >= 3) ws
      from medicyn_afiliado a
  ), c as (
    -- 1) el teléfono de la charla ya está en su ficha o quedó vinculado por Medy
    select a.nro_afiliado, 'el teléfono de la charla' por, 1 prio from medicyn_afiliado a
     where length(v_tel) = 10 and right(regexp_replace(coalesce(a.tel_celular, '') || ' ' || coalesce(a.tel_alternativo, ''), '\D', '', 'g'), 10) = v_tel
    union all
    select v.nro_afiliado, 'el teléfono de la charla', 1 from medicyn_wsp_vinculo v
     where length(v_tel) = 10 and right(v.telefono, 10) = v_tel
    union all
    -- 2) un número escrito en el pedido (ceros adelante, puntos y guiones no importan)
    select b.nro, 'el n.º de afiliado del mensaje', 2 from base b where ltrim(regexp_replace(b.nro, '\D', '', 'g'), '0') = any(v_nums)
    union all
    select a.nro_afiliado, 'el DNI del mensaje', 2 from medicyn_afiliado a
     where coalesce(a.nro_doc, '') <> '' and ltrim(regexp_replace(a.nro_doc, '\D', '', 'g'), '0') = any(v_nums)
    union all
    select a.nro_afiliado, 'el CUIL del mensaje', 2 from medicyn_afiliado a
     where coalesce(a.cuil, '') <> '' and ltrim(regexp_replace(a.cuil, '\D', '', 'g'), '0') = any(v_nums)
    union all
    -- 2b) n.º con UN dígito distinto: con su nombre o sus medicamentos cuenta; si no, para revisar
    select b.nro,
           case when ok.n then 'un n.º casi igual al del mensaje y su nombre o sus medicamentos' else 'un n.º casi igual al del mensaje (revisalo)' end,
           case when ok.n then 2 else 4 end
      from base b join unnest(v_nums) n on length(n) = length(ltrim(b.nro, '0')) and length(n) >= 6 and n <> ltrim(b.nro, '0')
       and (select count(*) from generate_series(1, length(n)) i where substr(n, i, 1) <> substr(ltrim(b.nro, '0'), i, 1)) = 1,
      lateral (select exists (select 1 from unnest(b.ws) w where length(w) >= 4 and medicyn__palabra_en(w, v_ws)) or medicyn__prod_en(b.nro, v_ws) > 0 n) ok
    union all
    -- 3) apellido + algún nombre (una letra mal escrita se tolera)
    select b.nro, 'el nombre del mensaje', 3 from base b
     where array_length(b.ws, 1) >= 2 and medicyn__palabra_en(b.ws[1], v_ws)
       and exists (select 1 from unnest(b.ws[2:]) n where medicyn__palabra_en(n, v_ws))
    union all
    -- 3b) apellido: si sólo uno de los que lo tienen pide medicamentos de su autorización, es ese
    select b.nro,
           case when pc.n > 0 and (select count(*) from base x where x.ws[1] = b.ws[1] and medicyn__prod_en(x.nro, v_ws) > 0) = 1
                then 'su apellido y los medicamentos que pide' else 'sólo el apellido (revisalo)' end,
           case when pc.n > 0 and (select count(*) from base x where x.ws[1] = b.ws[1] and medicyn__prod_en(x.nro, v_ws) > 0) = 1 then 3 else 4 end
      from base b, lateral (select medicyn__prod_en(b.nro, v_ws) n) pc
     where length(b.ws[1]) >= 4 and medicyn__palabra_en(b.ws[1], v_ws)
  ), m as (
    select nro_afiliado, min(prio) prio, string_agg(distinct por, ', ') por from c group by 1
  )
  select coalesce(jsonb_agg(jsonb_build_object('nro', a.nro_afiliado, 'nombre', a.apellido_nombres, 'estado', a.estado,
           'condicion', a.condicion, 'por', m.por, 'prio', m.prio) order by m.prio, a.apellido_nombres), '[]'::jsonb)
    into v_out
    from m join medicyn_afiliado a using (nro_afiliado);

  return jsonb_build_object('candidatos', v_out,
    'dni', (select n from unnest(v_nums) n where length(n) between 7 and 8
             and position(n in regexp_replace(coalesce(p_texto, ''), '[.\-]', '', 'g')) > 0
             and regexp_replace(coalesce(p_texto, ''), '[.\-]', '', 'g') ~* ('(dni|d\.n\.i|documento)\D{0,6}' || n) limit 1));
end $$;

create or replace function public.medicyn_cot_cobertura(p_nro text)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare a medicyn_afiliado; v jsonb;
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  select * into a from medicyn_afiliado where nro_afiliado = btrim(coalesce(p_nro, ''));
  if not found then return jsonb_build_object('ok', false, 'error', 'No hay ningún afiliado con el n.º ' || coalesce(p_nro, '')); end if;
  select coalesce(jsonb_agg(jsonb_build_object(
           'producto', t.producto, 'pres', t.presentacion, 'clave', t.clave, 'cobertura', t.cobertura,
           'desde', t.desde, 'hasta', t.hasta, 'vigente', t.hasta is null or t.hasta >= current_date, 'dosis', t.dosis,
           'ficha', case when mp.catalogo_id is not null then medicyn__cot_ficha(mp.catalogo_id) end,
           'ids', (select coalesce(jsonb_agg(distinct q.x), '[]'::jsonb) from (
                     select mp.catalogo_id x
                     union select e.alt_id from medicyn_equivalencia e where e.catalogo_id = mp.catalogo_id and e.nivel = 'exacta') q
                    where q.x is not null)
         ) order by t.producto), '[]'::jsonb) into v
    from medicyn__tratamientos() t
    left join medicyn_producto mp on mp.producto_texto = t.producto
   where t.nro = a.nro_afiliado;
  return jsonb_build_object('ok', true,
    'afiliado', jsonb_build_object('nro', a.nro_afiliado, 'nombre', a.apellido_nombres, 'estado', a.estado,
                                   'condicion', a.condicion, 'dni', a.nro_doc, 'tel', a.tel_celular),
    'items', v);
end $$;

create or replace function public.medicyn_cot_afiliado_guardar(p_nro text, p_tel text default null, p_dni text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare a medicyn_afiliado; v_tel text; v_dni text; v_cambios jsonb := '{}'::jsonb; v_yo text := auth.jwt() ->> 'email';
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  select * into a from medicyn_afiliado where nro_afiliado = btrim(coalesce(p_nro, '')) for update;
  if not found then raise exception 'No hay ningún afiliado con el n.º %', p_nro; end if;
  v_tel := nullif(regexp_replace(coalesce(p_tel, ''), '\D', '', 'g'), '');
  v_dni := nullif(regexp_replace(coalesce(p_dni, ''), '\D', '', 'g'), '');
  if v_dni is not null and v_dni !~ '^\d{7,8}$' then raise exception 'El DNI tiene que tener 7 u 8 números'; end if;
  if v_tel is not null and coalesce(a.tel_celular, '') = '' then
    update medicyn_afiliado set tel_celular = v_tel, cel_whatsapp = true where nro_afiliado = a.nro_afiliado;
    v_cambios := v_cambios || jsonb_build_object('tel_celular', jsonb_build_object('antes', null, 'despues', v_tel));
  end if;
  if v_dni is not null and coalesce(a.nro_doc, '') = '' then
    update medicyn_afiliado set nro_doc = v_dni, tipo_doc = coalesce(tipo_doc, 'DNI') where nro_afiliado = a.nro_afiliado;
    v_cambios := v_cambios || jsonb_build_object('nro_doc', jsonb_build_object('antes', null, 'despues', v_dni));
  end if;
  if v_cambios <> '{}'::jsonb then
    update medicyn_afiliado set modificado_por = v_yo, modificado_en = now() where nro_afiliado = a.nro_afiliado;
    insert into medicyn_afiliado_log (nro_afiliado, accion, cambios, usuario, en)
    values (a.nro_afiliado, 'completado desde el cotizador (WhatsApp)', v_cambios, v_yo, now());
  end if;
  return jsonb_build_object('ok', true, 'guardado', v_cambios);
end $$;

revoke all on function public.medicyn_cot_afiliado_detectar(text, text, text), public.medicyn_cot_cobertura(text),
  public.medicyn_cot_afiliado_guardar(text, text, text) from public, anon;
grant execute on function public.medicyn_cot_afiliado_detectar(text, text, text), public.medicyn_cot_cobertura(text),
  public.medicyn_cot_afiliado_guardar(text, text, text) to authenticated;
