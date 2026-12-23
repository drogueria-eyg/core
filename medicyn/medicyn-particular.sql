-- =====================================================================
-- Medycin · compra particular al 20%, casos de cobertura para IPAM y
-- carga de nuestras marcas por presentación (Diego, 23/12/26).
--
-- Regla:
--   · Lo autorizado y vigente sigue por la cobertura (100% / 40%).
--   · Lo que no está autorizado o no tiene cobertura: 20% de descuento sobre
--     el PVP. Venta libre, desde ya; bajo receta, con la receta (archivada:
--     el original se entrega al retirar; receta oficial: no por WhatsApp).
--   · Si dice que debería cubrírselo o tiene dudas de la cobertura, el caso
--     va a Gisela (IPAM): medicyn_wsp_caso_ipam.
-- =====================================================================

-- El buscador del cotizador también lo usa Medy (función medicyn-wsp, service_role).
create or replace function public.medicyn__puede_cotizar() returns boolean
language sql stable security definer set search_path = public as $$
  select public.medicyn__medy_staff() or coalesce(auth.role(), '') = 'service_role'
$$;
revoke all on function public.medicyn__puede_cotizar() from public, anon;

-- Condición de venta de un producto del catálogo (AlfaBeta): libre, receta,
-- receta_archivada, receta_oficial. Sin dato: receta (lo seguro).
create or replace function public.medicyn__venta(p_id bigint) returns text
language sql stable security definer set search_path = public as $$
  select coalesce((
    select case when v.venta ilike 'venta libre%' then 'libre'
                when v.venta ilike '%oficial%' then 'receta_oficial'
                when v.venta ilike '%archivada%' then 'receta_archivada'
                else 'receta' end
      from medicyn_vademecum v where v.catalogo_id = p_id and v.venta is not null
     order by (v.venta ilike 'venta libre%') limit 1), 'receta')
$$;
revoke all on function public.medicyn__venta(bigint) from public, anon;

-- Precio particular para Medy: por renglón (como los arma el cotizador: marca,
-- droga, grafías, concentración, unidades), el producto que le damos (el que
-- pidió si lo tenemos; si no, uno nuestro con la misma droga, concentración y
-- forma), su condición de venta, el precio con el 20% y si en realidad está en
-- su autorización vigente (entonces va por la cobertura, no particular).
-- No devuelve stock, costo ni PVP: sólo lo que paga.
create or replace function public.medicyn_wsp_particular(p_tel text, p_items jsonb)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare r jsonb; o jsonb; v_out jsonb := '[]'::jsonb; v_aut bigint[]; v_elegido jsonb; v_venta text; v_precio numeric;
begin
  if coalesce(auth.role(), '') <> 'service_role' then raise exception 'sin permiso'; end if;
  -- Productos exactos de lo que tiene autorizado y vigente (Anexo + equivalentes exactos).
  select array_agg(distinct x) into v_aut from (
    select mp.catalogo_id x
      from medicyn_wsp_vinculo w join medicyn__tratamientos() t on t.nro = w.nro_afiliado
      join medicyn_producto mp on mp.producto_texto = t.producto
     where w.telefono = p_tel and (t.hasta is null or t.hasta >= current_date) and mp.catalogo_id is not null
    union
    select e.alt_id
      from medicyn_wsp_vinculo w join medicyn__tratamientos() t on t.nro = w.nro_afiliado
      join medicyn_producto mp on mp.producto_texto = t.producto
      join medicyn_equivalencia e on e.catalogo_id = mp.catalogo_id and e.nivel = 'exacta'
     where w.telefono = p_tel and (t.hasta is null or t.hasta >= current_date)) q where x is not null;

  for r in select * from jsonb_array_elements(public.medicyn_cot_buscar(p_items)) loop
    -- Lo que pidió (primer candidato con precio), si lo tenemos; si no, una alternativa exacta con stock, la más barata.
    select c into v_elegido from jsonb_array_elements(coalesce(r -> 'candidatos', '[]')) c
     where (c ->> 'pvp')::numeric > 0 order by (c ->> 'stock')::numeric > 0 desc limit 1;
    if v_elegido is null or (v_elegido ->> 'stock')::numeric <= 0 then
      select coalesce((select a from jsonb_array_elements(coalesce(r -> 'alternativas', '[]')) a
                        where (a ->> 'pvp')::numeric > 0 and (a ->> 'stock')::numeric > 0 and coalesce(a ->> 'nivel', 'exacta') in ('exacta', 'alfabeta')
                          and (v_elegido is null or coalesce(a ->> 'conc', '') = coalesce(v_elegido ->> 'conc', ''))
                        order by (a ->> 'pvp')::numeric limit 1), v_elegido) into v_elegido;
    end if;
    if v_elegido is null then
      v_out := v_out || jsonb_build_array(jsonb_build_object('pedido', r ->> 'linea', 'encontrado', false));
      continue;
    end if;
    v_venta := public.medicyn__venta((v_elegido ->> 'id')::bigint);
    v_precio := round((v_elegido ->> 'pvp')::numeric * 0.8, 2);
    v_out := v_out || jsonb_build_array(jsonb_build_object(
      'pedido', r ->> 'linea', 'encontrado', true,
      'producto', v_elegido ->> 'marca', 'presentacion', split_part(v_elegido ->> 'nombre', ' - ', 2), 'laboratorio', v_elegido ->> 'lab',
      'es_lo_que_pidio', exists (select 1 from jsonb_array_elements(coalesce(r -> 'candidatos', '[]')) c where c ->> 'id' = v_elegido ->> 'id'),
      'esta_en_su_autorizacion_vigente', coalesce((v_elegido ->> 'id')::bigint = any (v_aut), false),
      'venta', v_venta,
      -- Margen: con el 20% tiene que seguir por encima del costo (si lo sabemos).
      'precio_por_caja', case when coalesce((v_elegido ->> 'costo')::numeric, 0) > 0 and v_precio < (v_elegido ->> 'costo')::numeric then null else v_precio end,
      'descuento', 20));
  end loop;
  return v_out;
end $$;
revoke all on function public.medicyn_wsp_particular(text, jsonb) from public, anon, authenticated;
grant execute on function public.medicyn_wsp_particular(text, jsonb) to service_role;

-- ---------------------------------------------------------------------
-- Casos de cobertura para IPAM (Gisela): el afiliado dice que debería
-- cubrírselo o tiene dudas de su cobertura. Sin importes: Gisela no ve precios.
-- ---------------------------------------------------------------------
create table if not exists public.medicyn_wsp_caso_ipam (
  id            bigserial primary key,
  telefono      text not null,
  nro_afiliado  text,
  afiliado      text,
  resumen       text not null,
  medicamentos  text[] not null default '{}',
  creado_en     timestamptz not null default now(),
  avisado_en    timestamptz,          -- cuándo le llegó el WhatsApp a Gisela
  aviso_error   text,                 -- si no se le pudo escribir (fuera de las 24 h)
  respuesta     text,
  respondido_en timestamptz,
  comunicado_en timestamptz           -- cuándo Medy se lo dijo al afiliado
);
alter table public.medicyn_wsp_caso_ipam enable row level security;
revoke all on public.medicyn_wsp_caso_ipam from anon, authenticated;
grant all on public.medicyn_wsp_caso_ipam to service_role;
grant usage, select on sequence public.medicyn_wsp_caso_ipam_id_seq to service_role;

-- Para el Core (Administración/Dirección): los casos, para seguirlos.
create or replace function public.medicyn_casos_ipam() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  return coalesce((select jsonb_agg(to_jsonb(c) order by c.id desc) from medicyn_wsp_caso_ipam c), '[]'::jsonb);
end $$;
revoke all on function public.medicyn_casos_ipam() from public, anon;
grant execute on function public.medicyn_casos_ipam() to authenticated;

-- ---------------------------------------------------------------------
-- Nuestras marcas por presentación (medicyn_oferta), en lote, desde Compras.
-- ---------------------------------------------------------------------
-- Lo autorizado por presentación (sin nombres): cuántos afiliados, sus dosis
-- mensuales y las unidades por caja autorizadas. Vigentes y vencidas hace
-- menos de 6 meses.
create or replace function public.medicyn_compras_dosis() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object('clave', x.clave, 'texto', x.texto, 'afiliados', x.n, 'dosis', x.dosis, 'unidades', x.us))
    from (select t.clave, max(t.presentacion) texto, count(distinct t.nro) n,
                 array_agg(t.dosis) filter (where t.dosis > 0) dosis,
                 array_agg(distinct public.medicyn__unidades_aut(t.producto)) filter (where public.medicyn__unidades_aut(t.producto) is not null) us
            from medicyn__tratamientos() t
           where t.clave like '%|%|%' and (t.hasta is null or t.hasta >= current_date - 180)
           group by t.clave) x), '[]'::jsonb);
end $$;

-- Guarda la marca (y el proveedor) de varias presentaciones. No pisa una
-- elección ya hecha salvo p_pisar.
create or replace function public.medicyn_ofrecer_lote(p jsonb, p_pisar boolean default false) returns jsonb
language plpgsql security definer set search_path = public as $$
declare quien text := coalesce(auth.jwt() ->> 'email', session_user); n int := 0; x jsonb;
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  for x in select * from jsonb_array_elements(coalesce(p, '[]')) loop
    if (x ->> 'clave') is null or (x ->> 'catalogo_id') is null then continue; end if;
    if not p_pisar and exists (select 1 from medicyn_oferta o where o.pres_clave = x ->> 'clave') then continue; end if;
    insert into medicyn_oferta (pres_clave, pres_texto, catalogo_id, nota, proveedor_id, proveedor, elegido_por, elegido_en)
    values (x ->> 'clave', x ->> 'texto', (x ->> 'catalogo_id')::bigint, x ->> 'nota', nullif(x ->> 'proveedor_id', '')::bigint, nullif(x ->> 'proveedor', ''), quien, now())
    on conflict (pres_clave) do update set pres_texto = excluded.pres_texto, catalogo_id = excluded.catalogo_id, nota = excluded.nota,
      proveedor_id = excluded.proveedor_id, proveedor = excluded.proveedor, precio_pactado = null, elegido_por = quien, elegido_en = now();
    n := n + 1;
  end loop;
  return jsonb_build_object('ok', true, 'guardadas', n);
end $$;
revoke all on function public.medicyn_compras_dosis(), public.medicyn_ofrecer_lote(jsonb, boolean) from public, anon;
grant execute on function public.medicyn_compras_dosis(), public.medicyn_ofrecer_lote(jsonb, boolean) to authenticated;

-- ---------------------------------------------------------------------
-- Envío a domicilio y cobro (Diego, 23/12/26). Lo lee Medy.
--   · Sólo dentro de Rosario.
--   · Pedido de $ 50.000 o más: envío sin cargo; menos: $ 5.000.
--   · Desde $ 200.000 se puede mandar en 2 partes (primero lo que hay).
--   · Lo que el afiliado tenga que abonar se transfiere ANTES del envío a la
--     cuenta de Mercado Pago de pago (alias, CVU, titular).
-- ---------------------------------------------------------------------
alter table public.medicyn_wsp_config
  add column if not exists envio jsonb not null default '{"zona": "Rosario", "gratis_desde": 50000, "costo": 5000, "partes_desde": 200000}'::jsonb,
  add column if not exists pago  jsonb not null default '{}'::jsonb;   -- {"medio": "Mercado Pago", "alias": …, "cvu": …, "titular": …}
