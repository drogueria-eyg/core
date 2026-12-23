-- =====================================================================
-- IPAM Salud - Medycin · Cotizador del Asistente Medy (medicyn/medy.html)
-- =====================================================================
-- Se pega lo que pidió el afiliado; la edge function medicyn-wsp lo pasa a
-- renglones (marca, droga, concentración, unidades, cuántas por día) y llama
-- acá con la sesión del usuario. Por cada renglón devuelve:
--   · candidatos: las presentaciones de esa marca (o droga), la más parecida primero;
--   · alternativas: los equivalentes de medicyn_equivalencia (misma droga y
--     concentración, otra marca), con PVP, costo y stock.
-- PVP y costo salen de la última foto de Odoo (abeyg_odoo: list_price y
-- standard_price). El costo de Odoo en éticos suele estar en 0 (nunca se
-- compró): la pantalla lo deja para cargar a mano.
--
-- Sólo Administración y Dirección: muestra costos y margen de EyG.
-- Requiere medicyn-medy.sql (medicyn__medy_staff) y las funciones de
-- medicyn_clave_v (medicyn_conc_ab, medicyn_unidades_nombre).
-- =====================================================================

create or replace function public.medicyn__cot_norm(t text) returns text
language sql immutable as $$
  select replace(replace(lower(coalesce(t, '')), ' ', ''), ',', '.')
$$;

-- Una presentación del catálogo con lo que necesita el cotizador.
drop function if exists public.medicyn__cot_ficha(int);
create or replace function public.medicyn__cot_ficha(p_id bigint)
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object(
    'id', c.id, 'tmpl', c.tmpl, 'nombre', c.nombre,
 'droga', c.droga, 'lab', c.lab,
    'marca', btrim(split_part(c.nombre, ' - ', 1)),
    'conc', medicyn_conc_ab(split_part(c.nombre, ' - ', 2)),
    'unidades', medicyn_unidades_nombre(c.nombre),
    'stock', coalesce(c.stock, 0),
    'pvp', coalesce(o.list_price, 0),
    'costo', coalesce(o.costo, 0),
    'estado', o.estado_ab)
  from catalogo c
  left join lateral (select x.list_price, x.costo, x.estado_ab from abeyg_odoo x
                      where x.tmpl_id = c.tmpl and x.corrida_id = (select max(corrida_id) from abeyg_odoo)
                      limit 1) o on true
  where c.id = p_id
$$;

create or replace function public.medicyn_cot_buscar(p_items jsonb)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  it jsonb;
  v_marca text; v_droga text; v_conc text; v_num text; v_u int; v_dia numeric; v_necesita numeric;
  v_terms text[];
  v_ids bigint[];
  v_cands jsonb; v_elegido bigint; v_alts jsonb;
  v_out jsonb := '[]'::jsonb;
begin
  if not public.medicyn__puede_cotizar() then raise exception 'Sólo Administración o Dirección puede cotizar'; end if;

  for it in select * from jsonb_array_elements(coalesce(p_items, '[]'::jsonb)) loop
    v_marca := upper(btrim(coalesce(it ->> 'marca', '')));
    v_droga := lower(btrim(coalesce(it ->> 'droga', '')));
    v_conc  := public.medicyn__cot_norm(it ->> 'concentracion');
    v_u     := nullif(it ->> 'unidades', '')::numeric::int;
    v_dia   := nullif(it ->> 'por_dia', '')::numeric;
    v_necesita := coalesce(v_dia, 1) * 30;
    v_num   := substring(v_conc from '^([0-9]+(\.[0-9]+)?)');
    -- Grafías de la droga (alopurinol / allopurinol): la del renglón y las que mandó la edge.
    select array_agg(distinct lower(btrim(t))) into v_terms
      from (select v_droga t union all select jsonb_array_elements_text(coalesce(it -> 'grafias', '[]'::jsonb))
            union all select w from regexp_split_to_table(lower(v_marca), '\s+') w where length(w) >= 5
            -- Grafías: alopurinol/allopurinol, etc.
            union all select regexp_replace(w, '([aeiou])l([aeiou])', '\1ll\2', 'g') from regexp_split_to_table(lower(v_marca || ' ' || v_droga), '\s+') w where length(w) >= 5
            union all select replace(w, 'll', 'l') from regexp_split_to_table(lower(v_marca || ' ' || v_droga), '\s+') w where length(w) >= 5) z
     where btrim(t) <> '';

    -- 1) Por marca (el nombre del catálogo arranca con la marca). 2) Si no hay, por droga.
    v_ids := null;
    if v_marca <> '' then
      select array_agg(c.id) into v_ids from (
        select c.id from catalogo c
         where c.activo and (upper(c.nombre) like v_marca || ' %' or upper(split_part(c.nombre, ' - ', 1)) = v_marca)
         limit 120) c;
      -- Marca escrita a medias ("Aspirina PREVEN" → ASPIRINA PREVENT).
      if v_ids is null and length(v_marca) >= 6 then
        select array_agg(c.id) into v_ids from (
          select c.id from catalogo c where c.activo and upper(c.nombre) like v_marca || '%' limit 120) c;
      end if;
      -- Si escribió marca y droga juntas ("Gastec Omeprazol"), probar con las primeras palabras.
      if v_ids is null and position(' ' in v_marca) > 0 then
        declare v_w text[] := regexp_split_to_array(v_marca, '\s+'); v_k int;
        begin
          for v_k in reverse array_length(v_w, 1) - 1 .. 1 loop
            exit when v_ids is not null;
            continue when length(array_to_string(v_w[1:v_k], ' ')) < 4;
            select array_agg(c.id) into v_ids from (
              select c.id from catalogo c
               where c.activo and (upper(c.nombre) like array_to_string(v_w[1:v_k], ' ') || ' %'
                                   or upper(split_part(c.nombre, ' - ', 1)) = array_to_string(v_w[1:v_k], ' '))
               limit 120) c;
            if v_ids is not null then v_marca := array_to_string(v_w[1:v_k], ' '); end if;
          end loop;
        end;
      end if;
    end if;
    if v_ids is null and coalesce(array_length(v_terms, 1), 0) > 0 then
      select array_agg(c.id) into v_ids from (
        select c.id from catalogo c
         where c.activo and c.droga not like '%+%'
           and (lower(c.droga) like any (select t || '%' from unnest(v_terms) t)
                or lower(c.nombre) like any (select t || '%' from unnest(v_terms) t))
         limit 300) c;
    end if;

    -- Orden: misma marca exacta, misma concentración, mismas unidades, que tenga PVP,
    -- con stock, y la caja que menos sobra para el mes.
    select coalesce(jsonb_agg(f order by pts desc, sobra, cajas, pvp), '[]'::jsonb) into v_cands from (
      select f, (f ->> 'pvp')::numeric as pvp,
             case when coalesce((f ->> 'unidades')::numeric, 0) > 0 then ceil(v_necesita / (f ->> 'unidades')::numeric) else 1 end as cajas,
             (case when upper(f ->> 'marca') = v_marca then 8 else 0 end)
           + (case when v_conc = '' then 0
                   when public.medicyn__cot_norm(f ->> 'conc') = v_conc then 10
                   when public.medicyn__cot_norm(f ->> 'conc') <> '' then -6
                   -- Sin concentración en el envase: a veces va en la marca (PREVAX 0.5, FABRA 300).
                   when substring(f ->> 'marca' from '([0-9]+(\.[0-9]+)?)') = v_num then 8
                   when substring(f ->> 'marca' from '([0-9]+(\.[0-9]+)?)') is not null then -6
                   else 0 end)
           + (case when v_u is not null and (f ->> 'unidades')::int = v_u then 4 else 0 end)
           + (case when (f ->> 'pvp')::numeric > 0 then 3 else -10 end)
           + (case when (f ->> 'stock')::numeric > 0 then 1 else 0 end) as pts,
             case when coalesce((f ->> 'unidades')::numeric, 0) > 0
                  then ceil(v_necesita / (f ->> 'unidades')::numeric) * (f ->> 'unidades')::numeric - v_necesita
                  else 999 end as sobra
        from (select public.medicyn__cot_ficha(x) f from unnest(coalesce(v_ids, '{}')) x) q) r;

    v_elegido := (v_cands -> 0 ->> 'id')::bigint;

    -- Alternativas: equivalentes de la elegida (misma droga y concentración), la más barata primero.
    select coalesce(jsonb_agg(a order by (a ->> 'stock')::numeric > 0 desc, (a ->> 'pvp')::numeric), '[]'::jsonb) into v_alts from (
      select public.medicyn__cot_ficha(e.alt_id) || jsonb_build_object('nivel', e.nivel) a
        from medicyn_equivalencia e
        join catalogo c on c.id = e.alt_id and c.activo
       where e.catalogo_id = v_elegido and e.nivel <> 'conflicto'
    ) q where (a ->> 'pvp')::numeric > 0;

    -- Si la tabla de equivalencias no tiene esa presentación: misma droga y concentración, otra marca.
    if jsonb_array_length(v_alts) = 0 and v_elegido is not null then
      select coalesce(jsonb_agg(a order by (a ->> 'stock')::numeric > 0 desc, (a ->> 'pvp')::numeric), '[]'::jsonb) into v_alts from (
        select public.medicyn__cot_ficha(c.id) || jsonb_build_object('nivel', 'droga') a
          from catalogo c, catalogo e
         where e.id = v_elegido and c.activo and c.id <> e.id and c.droga = e.droga
           and upper(btrim(split_part(c.nombre, ' - ', 1))) <> upper(btrim(split_part(e.nombre, ' - ', 1)))
         limit 80
      ) q where (a ->> 'pvp')::numeric > 0
            and public.medicyn__cot_norm(a ->> 'conc') = public.medicyn__cot_norm((v_cands -> 0) ->> 'conc')
            and abs(coalesce((a ->> 'unidades')::numeric, 0) - coalesce(((v_cands -> 0) ->> 'unidades')::numeric, 0)) <= 10;
    end if;

    v_out := v_out || jsonb_build_array(it || jsonb_build_object('candidatos', v_cands, 'alternativas', v_alts));
  end loop;
  return v_out;
end $$;

-- Buscador a mano: todas las palabras en el nombre o la droga.
create or replace function public.medicyn_cot_buscar_texto(p_q text)
returns jsonb language plpgsql stable security definer set search_path = public as $f$
declare v_pal text[];
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección puede cotizar'; end if;
  v_pal := array(select lower(w) from regexp_split_to_table(btrim(coalesce(p_q, '')), '\s+') w where length(w) >= 2);
  if coalesce(array_length(v_pal, 1), 0) = 0 then return '[]'::jsonb; end if;
  return coalesce((select jsonb_agg(f order by (f ->> 'pvp')::numeric = 0, f ->> 'nombre') from (
    select public.medicyn__cot_ficha(c.id) f from catalogo c
     where c.activo and (select bool_and(lower(c.nombre || ' ' || coalesce(c.droga, '')) like '%' || w || '%') from unnest(v_pal) w)
     limit 40) q), '[]'::jsonb);
end $f$;

revoke all on function public.medicyn__cot_ficha(bigint), public.medicyn_cot_buscar(jsonb) from public, anon;
revoke all on function public.medicyn_cot_buscar_texto(text) from public, anon;
grant execute on function public.medicyn_cot_buscar(jsonb), public.medicyn_cot_buscar_texto(text) to authenticated;
