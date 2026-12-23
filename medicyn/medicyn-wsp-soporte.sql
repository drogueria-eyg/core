-- ============================================================================
-- Medy · mensaje ya escrito para el soporte de IPAM Salud (23/12/26)
-- El botón de la tarjeta de soporte abre el chat del soporte con este texto,
-- así el afiliado sólo toca "enviar": quién es, su n.º y qué necesita.
-- p_detalle: con motivo no_autorizado, lo que pidió y no figura en su autorización
-- (lo bajo receta no se dispensa sin autorización de IPAM).
-- Sólo lo usa la función medicyn-wsp (service_role).
-- ============================================================================
drop function if exists public.medicyn_wsp_soporte_texto(text, text);
create or replace function public.medicyn_wsp_soporte_texto(p_tel text, p_motivo text, p_detalle text default null) returns text
language plpgsql stable security definer set search_path = public as $$
declare
  v_nro text; v_nombre text; v_venc text; v_hasta date; v_pedido text;
  v_det text := nullif(btrim(left(coalesce(p_detalle, ''), 400)), '');
  v_que text := case p_motivo
    when 'autorizacion_vencida' then 'renovar la autorización de mis medicamentos'
    when 'no_autorizado' then 'sumar a mi autorización ' || coalesce(v_det, 'medicamentos que me recetaron')
    when 'verificacion' then 'verificar mis datos de afiliado/a'
    when 'pide_persona' then 'hablar con una persona del equipo'
    when 'reclamo' then 'hacer un reclamo'
    else 'hacer una consulta' end;
begin
  select v.nro_afiliado into v_nro from medicyn_wsp_vinculo v
   where right(v.telefono, 10) = right(regexp_replace(coalesce(p_tel, ''), '\D', '', 'g'), 10)
   order by v.verificado_en desc limit 1;
  if v_nro is null then
    return 'Hola, soy afiliado/a de IPAM Salud y necesito ' || v_que || '. Mi n.º de afiliado es: ';
  end if;
  select initcap(lower(a.apellido_nombres)) into v_nombre from medicyn_afiliado a where a.nro_afiliado = v_nro;
  if p_motivo in ('autorizacion_vencida', 'no_autorizado') then
    select string_agg(t.producto, ', ' order by t.producto), max(t.hasta) into v_venc, v_hasta
      from medicyn__tratamientos() t where t.nro = v_nro and t.hasta < current_date;
  end if;
  v_pedido := case
    when p_motivo = 'no_autorizado' then
      'Me recetaron y no figura en mi autorización: ' || coalesce(v_det, '(detallo abajo)') || '. ¿Cómo lo gestiono?'
      || case when v_venc is not null then ' Además necesito renovar: ' || v_venc || ' (venció el ' || to_char(v_hasta, 'DD/MM/YYYY') || ').' else '' end
    when v_venc is not null then
      'Necesito renovar la autorización de: ' || v_venc || ' (venció el ' || to_char(v_hasta, 'DD/MM/YYYY') || ').'
    else 'Necesito ' || v_que || '.' end;
  return 'Hola, soy ' || coalesce(v_nombre, 'afiliado/a') || ', afiliado/a de IPAM Salud n.º ' || v_nro || '. '
    || v_pedido || ' Me derivó Medy, el asistente de IPAM Salud.';
end $$;
revoke all on function public.medicyn_wsp_soporte_texto(text, text, text) from public, anon, authenticated;
grant execute on function public.medicyn_wsp_soporte_texto(text, text, text) to service_role;
