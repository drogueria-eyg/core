-- ============================================================================
-- Medy · pedidos cotizados y lista de compra conjunta (23/12/26)
-- Decisión de Diego: si falta stock, variante exacta (misma droga, dosis y forma)
-- si hay; si no, se junta lo que falta de todos los pedidos en una lista de
-- compra; al afiliado se le avisa recién cuando está todo.
-- Un pedido abierto por charla: guardar de nuevo lo actualiza.
-- ============================================================================
create table if not exists public.medicyn_cot_pedido (
  id           bigint generated always as identity primary key,
  telefono     text not null,
  nro_afiliado text,
  afiliado     text,
  contacto     text,
  items        jsonb not null default '[]',   -- [{linea, id, tmpl, nombre, conc, unidades, cajas, alts:[{tmpl,nombre,unidades}]}]
  estado       text not null default 'abierto' check (estado in ('abierto', 'avisado', 'entregado', 'anulado')),
  creado_por   text, creado_en timestamptz not null default now(),
  actualizado_por text, actualizado_en timestamptz not null default now()
);
create unique index if not exists medicyn_cot_pedido_abierto on public.medicyn_cot_pedido (telefono) where estado = 'abierto';
alter table public.medicyn_cot_pedido enable row level security;
revoke all on public.medicyn_cot_pedido from anon, authenticated;

create or replace function public.medicyn_cot_pedido_guardar(p_tel text, p_nro text, p_afiliado text, p_contacto text, p_items jsonb)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_id bigint; v_u text := public.medicyn__usuario();
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  if jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) = 0 then raise exception 'El pedido no tiene renglones'; end if;
  update public.medicyn_cot_pedido set nro_afiliado = nullif(p_nro, ''), afiliado = nullif(p_afiliado, ''), contacto = nullif(p_contacto, ''),
         items = p_items, actualizado_por = v_u, actualizado_en = now()
   where telefono = p_tel and estado = 'abierto' returning id into v_id;
  if v_id is null then
    insert into public.medicyn_cot_pedido (telefono, nro_afiliado, afiliado, contacto, items, creado_por, actualizado_por)
    values (p_tel, nullif(p_nro, ''), nullif(p_afiliado, ''), nullif(p_contacto, ''), p_items, v_u, v_u) returning id into v_id;
  end if;
  return jsonb_build_object('ok', true, 'id', v_id);
end $$;

create or replace function public.medicyn_cot_pedidos() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  return coalesce((select jsonb_agg(to_jsonb(p) order by p.creado_en) from public.medicyn_cot_pedido p
                    where p.estado in ('abierto', 'avisado')), '[]');
end $$;

create or replace function public.medicyn_cot_pedido_estado(p_id bigint, p_estado text) returns jsonb
language plpgsql security definer set search_path = public as $$
begin
  if not public.medicyn__medy_staff() then raise exception 'Sólo Administración o Dirección'; end if;
  if p_estado not in ('abierto', 'avisado', 'entregado', 'anulado') then raise exception 'Estado inválido'; end if;
  update public.medicyn_cot_pedido set estado = p_estado, actualizado_por = public.medicyn__usuario(), actualizado_en = now() where id = p_id;
  if not found then raise exception 'No existe ese pedido'; end if;
  return jsonb_build_object('ok', true);
end $$;

revoke all on function public.medicyn_cot_pedido_guardar(text, text, text, text, jsonb), public.medicyn_cot_pedidos(),
  public.medicyn_cot_pedido_estado(bigint, text) from public, anon;
grant execute on function public.medicyn_cot_pedido_guardar(text, text, text, text, jsonb), public.medicyn_cot_pedidos(),
  public.medicyn_cot_pedido_estado(bigint, text) to authenticated;
