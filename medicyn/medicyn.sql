-- =====================================================================
-- Medycin · afiliados crónicos IPAM (Anexo II C)
-- Módulo independiente del Core. Este archivo tiene SÓLO la estructura:
-- los datos de los afiliados (nombres, diagnósticos) son datos de salud y
-- NUNCA van al repo, que es público. Se cargan aparte, directo en Supabase.
--
-- Regla de equivalencia (no se negocia): un reemplazo es la MISMA droga, en
-- la MISMA concentración; sólo puede cambiar el laboratorio. Lo que no se
-- puede afirmar con datos exactos se muestra aparte, marcado "verificar",
-- y nunca se mezcla con los equivalentes exactos.
-- =====================================================================

-- El cruce producto de Odoo → presentación ANMAT va por odoo_product_id.
create index if not exists vademecum_presentacion_odoo_idx
  on public.vademecum_presentacion (odoo_product_id) where odoo_product_id is not null;
create index if not exists vademecum_alfabeta_odoo_odoo_idx
  on public.vademecum_alfabeta_odoo (odoo_product_id) where odoo_product_id is not null;

-- ---------------------------------------------------------------------
-- Quién puede ver el módulo. Un solo lugar: para sumar un rol, se cambia acá.
-- ---------------------------------------------------------------------
create or replace function public.medicyn_puede() returns boolean
language sql stable security definer set search_path = public as $$
  select coalesce(public.core_rol() = any (array['admin','direccion']), false)
$$;

-- Lo mismo, o una conexión DIRECTA a la base (mantenimiento: carga y recálculo).
-- Ojo: session_user y no current_user, que dentro de una función security
-- definer es siempre el dueño. Por la API, session_user es "authenticator".
create or replace function public.medicyn__ok() returns boolean
language sql stable security definer set search_path = public as $$
  select public.medicyn_puede() or session_user in ('postgres', 'supabase_admin')
$$;

-- ---------------------------------------------------------------------
-- Tablas
-- ---------------------------------------------------------------------
-- Una fila por renglón del Anexo II C, con la cobertura escrita a mano.
create table if not exists public.medicyn_padron (
  fila             int primary key,          -- renglón del Anexo (1..1224)
  hoja             int,
  nro_afiliado     text,
  afiliado         text not null,
  diagnostico      text,
  producto_texto   text,                     -- tal cual figura en el Anexo
  dosis_mensual    numeric,
  fecha_desde      date,
  fecha_hasta      date,
  cobertura        smallint check (cobertura in (40, 100)),
  cobertura_estado text not null,            -- OK / TACHADO / DUDA / SIN ANOTACION / NO COINCIDE CON LEYENDA ...
  regla_leyenda    text,                     -- lo que diría la leyenda de la hoja 1
  observacion      text,
  fuente           text not null,
  cargado_en       timestamptz not null default now()
);

-- Una fila por producto distinto del Anexo: con qué producto de Odoo se ata.
-- Sólo se ata solo lo que coincide EXACTO por nombre; el resto queda
-- "a_confirmar" con candidatos, y lo confirma una persona.
create table if not exists public.medicyn_producto (
  producto_texto text primary key,
  catalogo_id    bigint,                     -- = catalogo.id (product.product de Odoo)
  estado         text not null check (estado in ('vinculado','a_confirmar','sin_vinculo')),
  metodo         text,                       -- nombre_exacto | confirmado_a_mano
  candidatos     jsonb not null default '[]'::jsonb,
  revisado_por   text,
  revisado_en    timestamptz,
  nota           text
);

alter table public.medicyn_padron   enable row level security;
alter table public.medicyn_producto enable row level security;
drop policy if exists "medicyn: solo autorizados" on public.medicyn_padron;
create policy "medicyn: solo autorizados" on public.medicyn_padron
  for select using (public.medicyn_puede());
drop policy if exists "medicyn: solo autorizados" on public.medicyn_producto;
create policy "medicyn: solo autorizados" on public.medicyn_producto
  for select using (public.medicyn_puede());
-- Sin políticas de escritura: se escribe sólo por medicyn_vincular().

-- ---------------------------------------------------------------------
-- Normalizadores
-- ---------------------------------------------------------------------
create or replace function public.medicyn_norm(t text) returns text
language sql immutable set search_path = public as $$
  select nullif(btrim(regexp_replace(upper(unaccent_simple(coalesce(t,''))), '\s+', ' ', 'g')), '')
$$;

-- Concentración de UN componente de la fórmula ANMAT, en forma canónica:
--   "50 MG/COMPRIMIDO" → 50000MCG     "100 MG / 5 ML" → 20000MCG/ML
--   "20 MG/ML"         → 20000MCG/ML  "4 MG / 24 HS"  → 166.666667MCG/H
-- Lo que no se puede leer con certeza vuelve como "TXT:<texto>": sólo es
-- igual a otro texto idéntico (nunca se adivina una equivalencia).
create or replace function public.medicyn_conc(q text) returns text
language plpgsql immutable set search_path = public as $$
declare t text; m text[]; v numeric; u text; d numeric; du text; suf text := '';
begin
  t := medicyn_norm(q);
  if t is null then return null; end if;
  t := replace(t, ',', '.');
  t := regexp_replace(t, '\s*/\s*', '/', 'g');
  m := regexp_match(t,
    '^([0-9]+(?:\.[0-9]+)?)\s*(MCG|MG|GR|G|UI|U|ML|%)(\s*%)?(?:/([0-9]+(?:\.[0-9]+)?)?\s*([A-Z][A-Z. ]*))?$');
  if m is null then return 'TXT:' || t; end if;
  -- "40.000 UI": en unidades el punto es de miles. En masa ("2.500 MG") es
  -- ambiguo (¿2,5 o 2500?): no se interpreta, queda como texto.
  if m[1] ~ '^[1-9][0-9]{0,2}(\.[0-9]{3})+$' then
    if m[2] in ('UI','U') then m[1] := replace(m[1], '.', '');
    else return 'TXT:' || t; end if;
  end if;
  v := m[1]::numeric; u := m[2];
  if    u = 'MG'        then v := v * 1000;    u := 'MCG';
  elsif u in ('G','GR')   then v := v * 1000000; u := 'MCG';
  elsif u = 'U'           then u := 'UI';
  elsif u = '%'           then u := 'PCT';
  end if;
  if m[3] is not null then suf := '%'; end if;
  if m[5] is not null then
    d  := coalesce(m[4]::numeric, 1);
    du := btrim(m[5]);
    if d = 0 then return 'TXT:' || t; end if;
    if    du = 'ML'                                   then v := v / d; suf := suf || '/ML';
    elsif du in ('G','GR')                            then v := v / d; suf := suf || '/G';
    elsif du in ('H','HS','HORA','HORAS')             then v := v / d; suf := suf || '/H';
    elsif du in ('DOSIS','PULSACION','PULSACIONES','INHALACION','DISPARO','APLICACION')
                                                      then v := v / d; suf := suf || '/DOSIS';
    elsif d = 1 and du ~ '^(COMPRIMIDO|COMP\.?|CAPSULA|CAP\.?|CAPS\.?|SOBRE|AMP\.?|AMPOLLA|FRASCO AMPOLLA|FCO\.? AMP\.?|VIAL|UNIDAD|SUPOSITORIO|OVULO|PARCHE|GRAGEA|TABLETA)$'
                                                      then null;  -- "por unidad": es lo mismo que sin denominador
    else return 'TXT:' || t;
    end if;
  end if;
  return trim_scale(round(v, 6))::text || u || suf;
end $$;

-- Fórmula ANMAT completa en clave comparable. Devuelve dos claves:
--   completa: cada droga con su sal tal cual la declara el registro + concentración
--   base:     la misma, con la sal quitada (sirve para mostrar "sal distinta, verificar")
-- Si la fórmula está cortada ("...") o algún componente no se puede leer, no hay clave.
create or replace function public.medicyn_formula(g text)
returns table(completa text, base text, componentes int)
language sql stable set search_path = public as $$
  with p as (
    select btrim(coalesce(substring(x from '^(.*?)\s+[0-9]'), x)) as crudo,
           btrim(substring(x from '^.*?\s+([0-9].*)$'))            as cant
      from unnest(regexp_split_to_array(coalesce(g,''), '\s*\+\s*')) as x
     where btrim(x) <> ''
  ), n as (
    select coalesce((select medicyn_norm(a.hacia) from vademecum_alias_droga a
                      where a.desde = medicyn_norm(p.crudo) and a.estado <> 'rechazado'),
                    medicyn_norm(p.crudo)) as nom,
           medicyn_conc(p.cant) as conc
      from p
  )
  select case when g is null or g ~ '\.\.\.' or count(*) = 0
                or bool_or(nom is null or conc is null) then null
              else string_agg(nom || ' ' || conc, ' + ' order by nom, conc) end,
         case when g is null or g ~ '\.\.\.' or count(*) = 0
                or bool_or(nom is null or conc is null) then null
              else string_agg(coalesce(medicyn_norm(vademecum_nombre_para_buscar(nom)), nom) || ' ' || conc,
                              ' + ' order by coalesce(medicyn_norm(vademecum_nombre_para_buscar(nom)), nom), conc) end,
         count(*)::int
    from n
$$;

-- Familia de la forma farmacéutica: se le quitan SÓLO palabras cosméticas
-- (recubierto, ranurado, dura/blanda...). Todo lo que cambia cómo se libera la
-- droga (liberación prolongada, gastrorresistente, sublingual, efervescente...)
-- se conserva, así nunca se cruza un "AP" con uno común.
create or replace function public.medicyn_forma_familia(f text) returns text
language sql immutable set search_path = public as $$
  select nullif(btrim(regexp_replace(regexp_replace(medicyn_norm(f),
    '\y(RECUBIERT[OA]S?|CON CUBIERTA PELICULAR|PELICULAR|RANURAD[OA]S?|BIRRANURAD[OA]S?|TRIRRANURAD[OA]S?|DURAS?|BLANDAS?|OBLONG[OA]S?)\y',
    '', 'g'), '\s+', ' ', 'g')), '')
$$;

-- AlfaBeta: concentración tal cual figura en el nombre ("850 mg", "50/12.5 mg").
create or replace function public.medicyn_conc_ab(envase text) returns text
language sql immutable set search_path = public as $$
  select regexp_replace(replace(lower((regexp_match(coalesce(envase,''),
    '^\s*([0-9][0-9.,]*(?:\s*/\s*[0-9][0-9.,]*)*\s*(?:mcg|mg|g|ui|u|%|ml)(?:\s*/\s*[0-9.,]*\s*(?:ml|g|h|hs|dosis))?)',
    'i'))[1]), ',', '.'), '\s+', '', 'g')
$$;

-- AlfaBeta: la forma abreviada ("comp.rec.", "caps.", "comp.lib.prol.").
create or replace function public.medicyn_abbr_ab(envase text) returns text
language sql immutable set search_path = public as $$
  select nullif(regexp_replace(lower(regexp_replace(
           regexp_replace(coalesce(envase,''),
             '^\s*[0-9][0-9.,]*(?:\s*/\s*[0-9][0-9.,]*)*\s*(?:mcg|mg|g|ui|u|%|ml)(?:\s*/\s*[0-9.,]*\s*(?:ml|g|h|hs|dosis))?', '', 'i'),
           '\s*x\s*[0-9].*$', '', 'i')), '\s+', '', 'g'), '')
$$;

-- AlfaBeta: ¿el nombre dice liberación modificada? (AP, LP, MR, XR, Retard, Cronos...)
create or replace function public.medicyn_lib_ab(nombre text) returns boolean
language sql immutable set search_path = public as $$
  -- Sólo palabras enteras: "lib" dentro de una marca (EMGLIBER, SIGLIBER) no cuenta.
  select coalesce(nombre,'') ~* '(\y(AP|LP|LM|LC|LS|MR|XR|SR|CR|XL|ER|ZOK|RETARD|OROS|CRONOS|DEPOT|PROLONGADA|PROLONGADO)\y|\yA\.P\.|\yL\.P\.|\ylib\.|\yli\.p\.|\yliberaci|\yprol\.|\ymodif|\ycont\.)'
$$;

-- Los números que aparecen en un texto (para comparar concentraciones).
create or replace function public.medicyn_nums(t text) returns numeric[]
language sql immutable as $$
  select coalesce(array_agg(distinct trim_scale(x[1]::numeric)), '{}')
    from regexp_matches(replace(coalesce(t,''), ',', '.'), '([0-9]+(?:\.[0-9]+)?)', 'g') as x
$$;

-- ¿La ficha ANMAT atada a este producto es de verdad la suya? Se contrasta con
-- lo que dice su propio nombre comercial (AlfaBeta). Devuelve el problema, o
-- null si no hay nada que objetar. Un producto con problema NO se usa para
-- declarar equivalencias por ANMAT (p.ej. CARTAN 100 mg atado a un registro de
-- 50 mg, o UROKIT sobres atado a comprimidos de liberación prolongada).
create or replace function public.medicyn_anmat_problema(conc_ab text, abbr_ab text, lib_ab boolean,
                                                         generico text, forma text) returns text
language sql immutable set search_path = public as $$
  select case
    when generico is null then null
    when conc_ab is not null and not (medicyn_nums(conc_ab) <@ medicyn_nums(generico))
      then 'El nombre dice ' || conc_ab || ' y la ficha ANMAT atada dice ' || generico
    when abbr_ab ~* '^comp' and medicyn_norm(forma) !~ '(COMPRIMIDO|TABLETA|GRAGEA)'
      then 'El nombre dice comprimidos y la ficha ANMAT atada dice ' || coalesce(forma,'?')
    when abbr_ab ~* '^(caps|cáps|cps|cap\.)' and medicyn_norm(forma) !~ 'CAPSULA'
      then 'El nombre dice cápsulas y la ficha ANMAT atada dice ' || coalesce(forma,'?')
    when abbr_ab ~* '^sob' and medicyn_norm(forma) ~ '(COMPRIMIDO|CAPSULA)'
      then 'El nombre dice sobres y la ficha ANMAT atada dice ' || coalesce(forma,'?')
    when lib_ab and medicyn_norm(forma) !~ '(LIBERACION|ACCION PROLONGADA|PROLONGAD|MODIFICAD|CONTROLAD|RETARD|SOSTENID|EXTENDID|TRANSDERM)'
      then 'El nombre indica liberación modificada y la ficha ANMAT atada dice ' || coalesce(forma,'?')
  end
$$;

-- ¿La ficha ANMAT es de la misma marca? Las palabras propias del nombre (sin la
-- droga, el laboratorio ni palabras genéricas) tienen que aparecer en el nombre
-- comercial ANMAT, o al revés. Atrapa fichas atadas a OTRO producto aunque la
-- concentración no figure en el nombre: MERIDIAN 20 (escitalopram) atado a
-- MERITAL (memantina), TIADYL atado a BLOPRESS, COPIRON a SINDOLITO.
-- Si alguna de las dos no tiene palabras propias (genéricos) no se juzga.
create or replace function public.medicyn_marca_palabras(t text, excluir text) returns text[]
language sql immutable set search_path = public as $$
  select coalesce(array_agg(distinct w), '{}') from unnest(regexp_split_to_array(
           lower(unaccent_simple(coalesce(t, ''))), '[^a-z0-9]+')) w
   where length(w) >= 3 and w !~ '^[0-9]+$'
     and w not in ('forte','plus','duo','retard','max','mini','mg','mcg','gramo','gramos','comp','caps','iny',
                   'gel','crema','spray','nasal','oral','pediatrico','infantil','junior','sol','gotas','jbe',
                   'susp','ran','rec','lab','laboratorio','richet','gador','elea','roemmers','bago','casasco',
                   'raffo','teva','sandoz','klonal','denver','farm','pharma','argentina','vannier','microsules',
                   'lazar','eczane','genomma')
     and w <> all (regexp_split_to_array(lower(unaccent_simple(coalesce(excluir, ''))), '[^a-z0-9]+'))
$$;

create or replace function public.medicyn_marca_problema(marca text, nombre_anmat text, excluir text) returns text
language sql immutable set search_path = public as $$
  with p as (select medicyn_marca_palabras(marca, excluir) m, medicyn_marca_palabras(nombre_anmat, excluir) n)
  select case
    when nombre_anmat is null or cardinality(m) = 0 or cardinality(n) = 0 then null
    when m && n then null
    when position(array_to_string(m, '') in regexp_replace(lower(unaccent_simple(nombre_anmat)), '[^a-z0-9]', '', 'g')) > 0
      or position(array_to_string(n, '') in regexp_replace(lower(unaccent_simple(marca)), '[^a-z0-9]', '', 'g')) > 0
      then null
    else 'El nombre dice ' || marca || ' y la ficha ANMAT atada es de ' || nombre_anmat
  end from p
$$;

-- Unidades del envase, sólo cuando se pueden leer sin dudas ("comp.x 30" → 30).
create or replace function public.medicyn_unidades(envase text) returns int
language sql immutable as $$
  select nullif((regexp_match(coalesce(envase,''), 'x\s*([0-9]+)\s*$', 'i'))[1], '')::int
$$;

-- ---------------------------------------------------------------------
-- Unidades por envase, leídas del nombre COMPLETO del producto.
-- (Antes se leía sólo la segunda parte del nombre y fallaba con formatos
-- como "NEURYL 2 mg x 30 - BAGÓ" o "MIDAX - 10mg comp.x28 (Nac.)": quedaba
-- sin unidades y se calculaba 1 caja por mes aunque la dosis pidiera más.)
-- Los envases hospitalarios o de blísteres múltiples no se dispensan a un
-- afiliado: medicyn_envase_no_dispensable() los marca y quedan fuera.
-- ---------------------------------------------------------------------
create or replace function public.medicyn_envase_no_dispensable(nombre text) returns boolean
language sql immutable as $$
  select lower(regexp_replace(coalesce(nombre, ''), '\(precio.*$', '', 'i')) ~
    ('\(eh\)|\mhosp\M'
     || '|bl[ií]?s?t?\.?(er)?\s*x\s*[0-9]+\s*(x\s*[0-9]+|comp[a-z.]*\s*x\s*[0-9]+|c[aá]ps[a-z.]*\s*x\s*[0-9]+)'
     || '|x\s*[0-9]+\s*bl\.|bl\.\s*[0-9]+\s*x\s*[0-9]+')
$$;

create or replace function public.medicyn_unidades_nombre(nombre text) returns int
language plpgsql immutable as $$
declare
  t  text := lower(regexp_replace(coalesce(nombre, ''), '\(precio.*$', '', 'i'));
  f  text := '(comprimidos?|compr|comp|tabletas?|tabl|tab|c[aá]psulas?|c[aá]ps|caps|c ps|grageas?|grag|sobres?|sob|parches?|parch|[oó]vulos|ov\.vag|ov(?=[. ])|perlas|chicles?|a\.beb|amp\.beb)';
  m  text[];
  p1 text := split_part(t, ' - ', 1);
  p2 text := split_part(t, ' - ', 2);
begin
  if medicyn_envase_no_dispensable(nombre) then return null; end if;
  -- "eferv.1g 3 tub.x10 comp.": 3 tubos de 10 = 30
  m := regexp_match(t, '\m([0-9]+)\s*tub[a-z.]*\s*x\s*([0-9]+)');
  if m is not null then return m[1]::int * m[2]::int; end if;
  -- "comp.rec.x 30", "cáps.x28", "c ps.x 30" (no "x 5 ml" ni "x 120 dosis")
  m := regexp_match(t, '(?<![a-z])' || f || '[a-zñáéíóú. /]*?x\s*([0-9]+)(?![0-9]|\s*(ml|g\M|gr|mg|mcg|ds\M|dosis|u\M|ui\M))');
  if m is not null then return m[2]::int; end if;
  -- "x 30 comp.rec."
  m := regexp_match(t, '\mx\s*([0-9]+)\s*' || f);
  if m is not null then return m[1]::int; end if;
  -- "tubos x 3"
  m := regexp_match(t, '\mtubos?\s*x\s*([0-9]+)');
  if m is not null then return m[1]::int; end if;
  -- la segunda parte termina en "x N"
  m := regexp_match(p2, 'x\s*([0-9]+)\s*$');
  if m is not null then return m[1]::int; end if;
  -- "NEURYL 2 mg x 30 - BAGÓ", "GLIOSARTAN 40 x 28 TELMISARTÁN"
  m := regexp_match(p1, '\mx\s*([0-9]+)\s*($|[a-zñáéíóú]{4,})');
  if m is not null then return m[1]::int; end if;
  -- "x 30 dosis"
  m := regexp_match(t, 'x\s*([0-9]+)\s*(dosis|ds)\M');
  if m is not null then return m[1]::int; end if;
  return null;
end $$;

-- ---------------------------------------------------------------------
-- La clave de cada producto del catálogo (Odoo) para comparar.
-- ---------------------------------------------------------------------
create or replace view public.medicyn_clave_v as
select c.id, c.codigo, c.nombre, c.droga, c.lab, c.forma as forma_ab, c.stock, c.activo,
       btrim(split_part(c.nombre, ' - ', 1)) as marca,
       btrim(split_part(c.nombre, ' - ', 2)) as envase,
       pr.id as presentacion_id, coalesce(pr.via_anmat, pr.via) as via,
       r.id as registro_id, r.certificado, r.nombre_comercial, r.laboratorio as lab_anmat,
       coalesce(r.generico_completo, r.generico) as generico,
       r.forma as forma_anmat,
       -- la fórmula ANMAT sólo cuenta si la ficha atada coincide con el nombre
       case when chk.problema is null then f.completa end as formula,
       case when chk.problema is null then f.base end as formula_base,
       medicyn_norm(r.forma) as forma_n,
       medicyn_forma_familia(r.forma) as familia,
       ab.conc_ab, ab.abbr_ab, ab.lib_ab,
       medicyn_unidades_nombre(c.nombre) as unidades,
       chk.problema as anmat_problema
  from public.catalogo c
  cross join lateral (
    select medicyn_conc_ab(split_part(c.nombre, ' - ', 2)) as conc_ab,
           medicyn_abbr_ab(split_part(c.nombre, ' - ', 2)) as abbr_ab,
           medicyn_lib_ab(split_part(c.nombre, ' - ', 1) || ' ' || split_part(c.nombre, ' - ', 2)) as lib_ab
  ) ab
  left join lateral (
    select x.* from (
      select x1.*, 1 as pri from public.vademecum_presentacion x1
       where x1.odoo_product_id = c.id and x1.estado <> 'rechazado' and x1.registro_id is not null
      union all
      select x2.*, 2 from public.vademecum_alfabeta_odoo a
        join public.vademecum_presentacion x2 on x2.id = a.presentacion_id
       where a.odoo_product_id = c.id and x2.estado <> 'rechazado' and x2.registro_id is not null
    ) x order by x.pri, (x.contraste = 'coincide') desc nulls last, x.id limit 1
  ) pr on true
  left join public.vademecum_registro r on r.id = pr.registro_id
  left join lateral public.medicyn_formula(coalesce(r.generico_completo, r.generico)) f on true
  left join lateral (
    select coalesce(
             public.medicyn_anmat_problema(ab.conc_ab, ab.abbr_ab, ab.lib_ab,
                                           coalesce(r.generico_completo, r.generico), r.forma),
             public.medicyn_marca_problema(btrim(split_part(c.nombre, ' - ', 1)), r.nombre_comercial,
                                           coalesce(c.droga, '') || ' ' || coalesce(r.generico_completo, r.generico, ''))
           ) as problema
  ) chk on true;

revoke all on public.medicyn_clave_v from anon, authenticated;
revoke all on public.medicyn_padron, public.medicyn_producto from anon;

-- ---------------------------------------------------------------------
-- Alternativas de un producto. Niveles:
--   exacta    misma fórmula ANMAT (drogas + sal + concentración) y misma forma
--   forma     misma fórmula, forma con diferencia cosmética (p.ej. comp. vs comp.rec.) → verificar
--   sal       misma droga y concentración, la sal declarada difiere → verificar
--   alfabeta  sin fórmula ANMAT de un lado: coincide droga AlfaBeta + concentración
--             del nombre + forma + tipo de liberación → verificar
-- ---------------------------------------------------------------------
create or replace function public.medicyn__alternativas(p_id bigint) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare b record; res jsonb; pal text;
begin
  select * into b from medicyn_clave_v where id = p_id;
  if not found then return jsonb_build_object('error', 'producto inexistente'); end if;
  -- primer componente de la fórmula, para buscar por ANMAT además de por AlfaBeta
  pal := nullif(split_part(split_part(coalesce(b.formula_base,''), ' + ', 1), ' ', 1), '');

  with ids as (
    select c.id from catalogo c
     where c.activo and c.id <> b.id and b.droga is not null and lower(c.droga) = lower(b.droga)
    union
    select x.odoo_product_id from vademecum_presentacion x
     where pal is not null and length(pal) >= 4
       and upper(unaccent_simple(x.generico)) like '%' || pal || '%'
       and x.odoo_product_id is not null and x.odoo_product_id <> b.id
  ),
  v as (
    select k.* from medicyn_clave_v k join ids on ids.id = k.id where k.activo
  ),
  cl as (
    select v.*,
      (b.via is null or v.via is null or medicyn_norm(b.via) = medicyn_norm(v.via)) as via_ok,
      case
        when b.formula is not null and v.formula = b.formula and v.forma_n = b.forma_n then 'exacta'
        when b.formula is not null and v.formula = b.formula and v.familia = b.familia then 'forma'
        when b.formula_base is not null and v.formula_base = b.formula_base
             and v.formula is distinct from b.formula and v.familia = b.familia then 'sal'
        when (b.formula is null or v.formula is null)
             and b.droga is not null and lower(v.droga) = lower(b.droga)
             and b.conc_ab is not null and v.conc_ab = b.conc_ab
             and v.forma_ab is not distinct from b.forma_ab
             and v.lib_ab = b.lib_ab
             and v.abbr_ab is not distinct from b.abbr_ab then 'alfabeta'
      end as nivel0
    from v
  ),
  -- ANMAT los da por iguales pero los nombres comerciales no cierran: uno dice
  -- liberación modificada y el otro no, o dicen dosis distintas (p.ej. jeringas de
  -- metotrexato 15 mg/0,6 ml y 20 mg/0,8 ml: misma concentración por ml, OTRA dosis
  -- por unidad). No se ofrece como exacto: va aparte, para verificar.
  cl2 as (
    select cl.*,
      (cl.lib_ab <> b.lib_ab) as choca_lib,
      (b.conc_ab is not null and cl.conc_ab is not null
       and not (medicyn_nums(b.conc_ab) <@ medicyn_nums(cl.conc_ab)
                or medicyn_nums(cl.conc_ab) <@ medicyn_nums(b.conc_ab))) as choca_dosis,
      -- Misma fórmula ANMAT pero algo del envase cambia lo que recibe el paciente:
      case
        -- por ml: otro volumen por envase o ampolla (halopidol 1 ml / 3 ml)
        when b.formula ~* '/(ML|DOSIS)'
             and (regexp_match(lower(b.nombre), '([0-9]+(?:[.,][0-9]+)?)\s*ml'))[1]
                 is distinct from (regexp_match(lower(cl.nombre), '([0-9]+(?:[.,][0-9]+)?)\s*ml'))[1]
          then 'Otro volumen: ' || b.envase || ' / ' || cl.envase || ' (cambia la cantidad a entregar)'
        -- coenvase de dos comprimidos distintos (30+30)
        when (b.nombre || ' ' || cl.nombre) ~ '\(\s*[0-9]+\s*\+\s*[0-9]+\s*\)'
          then 'Uno es un coenvase de comprimidos distintos: verificar composición de cada uno'
        -- micronizado en uno solo
        when (b.nombre ~* 'microniz') <> (cl.nombre ~* 'microniz')
          then 'Uno dice micronizado y el otro no'
        -- parches de otra marca: la ficha no informa la velocidad de liberación
        when coalesce(b.forma_anmat, '') ~* '(TRANSDERM|PARCHE)' and lower(cl.marca) <> lower(b.marca)
          then 'Parche de otra marca: la ficha ANMAT no informa velocidad ni duración de liberación'
      end as choca_envase
    from cl
  ),
  cl3 as (
    select cl2.*, case when cl2.nivel0 in ('exacta','forma','sal') and (cl2.choca_lib or cl2.choca_dosis or cl2.choca_envase is not null)
                       then 'conflicto' else cl2.nivel0 end as nivel
      from cl2
  ),
  ok as (
    select cl.*,
      array_remove(array[
        case when cl.nivel = 'conflicto' and cl.choca_lib then 'ANMAT los da como iguales, pero el nombre de uno indica liberación modificada y el del otro no' end,
        case when cl.nivel = 'conflicto' then cl.choca_envase end,
        case when cl.nivel = 'conflicto' and cl.choca_dosis then 'ANMAT los da como iguales, pero los nombres dicen dosis distintas: ' || b.conc_ab || ' / ' || cl.conc_ab end,
        case when cl.anmat_problema is not null then 'Su ficha ANMAT no coincide con su nombre, no se usó: ' || cl.anmat_problema end,
        case when not cl.via_ok then 'Vía distinta: ' || coalesce(b.via,'?') || ' / ' || coalesce(cl.via,'?') end,
        case when cl.nivel in ('exacta','forma','sal') and (b.via is null or cl.via is null)
             then 'Vía no informada en ANMAT' end,
        case when cl.nivel = 'forma' then 'Forma: ' || coalesce(b.forma_anmat,'?') || ' → ' || coalesce(cl.forma_anmat,'?') end,
        case when cl.nivel = 'sal' then 'Fórmula declarada: ' || coalesce(cl.generico,'?') end,
        case when cl.nivel = 'alfabeta' then 'Sin fórmula ANMAT para comparar: coincide sólo por AlfaBeta' end,
        case when cl.nivel in ('exacta','forma','sal') and lower(coalesce(cl.droga,'')) <> lower(coalesce(b.droga,''))
             then 'AlfaBeta le asigna otra droga: ' || coalesce(cl.droga,'(sin droga)') end,
        case when cl.nivel in ('exacta','forma','sal') and b.conc_ab is not null and cl.conc_ab is not null
                  and medicyn_nums(cl.conc_ab) <> medicyn_nums(b.conc_ab)
             then 'El nombre comercial dice ' || cl.conc_ab || ' y el original ' || b.conc_ab end
      ], null) as avisos
    from cl3 cl where cl.nivel is not null and cl.via_ok
  )
  select jsonb_build_object(
    'base', jsonb_build_object(
       'id', b.id, 'codigo', b.codigo, 'marca', b.marca, 'envase', b.envase, 'lab', b.lab,
       'stock', b.stock, 'activo', b.activo, 'droga', b.droga, 'forma_ab', b.forma_ab,
       'generico', case when b.anmat_problema is null then b.generico end,
       'forma_anmat', case when b.anmat_problema is null then b.forma_anmat end,
       'certificado', case when b.anmat_problema is null then b.certificado end,
       'via', b.via, 'formula', b.formula, 'unidades', b.unidades,
       'avisos', array_remove(array[
          case when b.anmat_problema is not null then 'La ficha ANMAT atada a este producto no coincide con su nombre, así que no se usa: ' || b.anmat_problema || '. Sólo se compara por AlfaBeta.'
               when b.formula is null then 'Este producto no tiene fórmula ANMAT legible: sólo se puede comparar por AlfaBeta' end,
          case when not b.activo then 'Producto archivado en Odoo' end], null)),
    'alternativas', coalesce(jsonb_agg(jsonb_build_object(
       'id', ok.id, 'codigo', ok.codigo, 'marca', ok.marca, 'envase', ok.envase, 'lab', ok.lab,
       'stock', ok.stock, 'droga', ok.droga,
       'generico', case when ok.anmat_problema is null then ok.generico end,
       'forma_anmat', case when ok.anmat_problema is null then ok.forma_anmat end,
       'forma_ab', ok.forma_ab,
       'certificado', case when ok.anmat_problema is null then ok.certificado end,
       'unidades', ok.unidades,
       'nivel', ok.nivel, 'avisos', to_jsonb(ok.avisos))
       order by array_position(array['exacta','forma','sal','conflicto','alfabeta'], ok.nivel),
                (ok.stock > 0) desc, ok.stock desc, ok.marca, ok.envase), '[]'::jsonb))
  into res from ok;
  return res;
end $$;

-- Lo que llama la pantalla: el mismo cálculo, con control de permiso.
create or replace function public.medicyn_alternativas(p_id bigint) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  return medicyn__alternativas(p_id);
end $$;

-- Equivalencias ya calculadas para los productos del Anexo. La equivalencia
-- (qué es igual a qué) cambia poco; el STOCK se lee siempre en vivo del catálogo.
-- La ventana de alternativas NO usa esta tabla: calcula todo en el momento.
create table if not exists public.medicyn_equivalencia (
  catalogo_id  bigint not null,
  alt_id       bigint not null,
  nivel        text   not null,
  calculado_en timestamptz not null default now(),
  primary key (catalogo_id, alt_id)
);
alter table public.medicyn_equivalencia drop constraint if exists medicyn_equivalencia_nivel_check;
alter table public.medicyn_equivalencia add constraint medicyn_equivalencia_nivel_check
  check (nivel in ('exacta','forma','sal','conflicto','alfabeta'));
create table if not exists public.medicyn_equivalencia_estado (
  catalogo_id  bigint primary key,
  calculado_en timestamptz not null default now(),
  sin_anmat    boolean not null default false
);
alter table public.medicyn_equivalencia        enable row level security;
alter table public.medicyn_equivalencia_estado enable row level security;
revoke all on public.medicyn_equivalencia, public.medicyn_equivalencia_estado from anon;

create or replace function public.medicyn__guardar_equivalencias(p_id bigint) returns int
language plpgsql security definer set search_path = public as $$
declare a jsonb; n int;
begin
  a := medicyn__alternativas(p_id);
  delete from medicyn_equivalencia where catalogo_id = p_id;
  insert into medicyn_equivalencia (catalogo_id, alt_id, nivel)
  select p_id, (e->>'id')::bigint, e->>'nivel'
    from jsonb_array_elements(coalesce(a->'alternativas','[]'::jsonb)) e
  on conflict do nothing;
  get diagnostics n = row_count;
  insert into medicyn_equivalencia_estado (catalogo_id, calculado_en, sin_anmat)
  values (p_id, now(), (a->'base'->>'formula') is null)
  on conflict (catalogo_id) do update set calculado_en = now(), sin_anmat = excluded.sin_anmat;
  return n;
end $$;

-- Recalcula por tandas (cada producto tarda ~0,5 s). p_todo = true rehace todo
-- desde el más viejo; si no, sólo los que nunca se calcularon.
create or replace function public.medicyn_recalcular(p_max int default 40, p_todo boolean default false)
returns jsonb language plpgsql security definer set search_path = public as $$
declare i bigint; hechos int := 0; desde timestamptz := now();
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  for i in
    select distinct mp.catalogo_id from medicyn_producto mp
      left join medicyn_equivalencia_estado s on s.catalogo_id = mp.catalogo_id
     where mp.catalogo_id is not null
       and (s.catalogo_id is null or (p_todo and s.calculado_en < desde))
     order by mp.catalogo_id limit greatest(p_max, 1)
  loop
    perform medicyn__guardar_equivalencias(i);
    hechos := hechos + 1;
  end loop;
  return jsonb_build_object('hechos', hechos,
    'faltan', (select count(distinct mp.catalogo_id) from medicyn_producto mp
                 left join medicyn_equivalencia_estado s on s.catalogo_id = mp.catalogo_id
                where mp.catalogo_id is not null and s.catalogo_id is null));
end $$;

-- El listado completo: renglones del Anexo + vínculo + producto + stock.
create or replace function public.medicyn_listado() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  return (
    select jsonb_build_object(
      'filas', coalesce(jsonb_agg(jsonb_build_object(
        'fila', p.fila, 'hoja', p.hoja, 'nro', p.nro_afiliado, 'afiliado', p.afiliado,
        'diagnostico', p.diagnostico, 'producto', p.producto_texto, 'dosis', p.dosis_mensual,
        'desde', p.fecha_desde, 'hasta', p.fecha_hasta, 'cobertura', p.cobertura,
        'cob_estado', p.cobertura_estado, 'regla', p.regla_leyenda, 'obs', p.observacion,
        'vinculo', mp.estado, 'metodo', mp.metodo, 'catalogo_id', mp.catalogo_id,
        'codigo', c.codigo, 'nombre', c.nombre, 'droga', c.droga, 'lab', c.lab,
        'stock', c.stock, 'activo', c.activo,
        'alt_calculado', eq.calculado_en, 'sin_anmat', eq.sin_anmat,
        'exactas', eq.exactas, 'exactas_stock', eq.exactas_stock,
        'verificar', eq.verificar, 'verificar_stock', eq.verificar_stock,
        -- para el desglose por droga: qué presentación exacta es (concentración y forma)
        'conc_ab', kk.conc_ab, 'abbr_ab', kk.abbr_ab, 'lib_ab', kk.lib_ab, 'familia', kk.familia,
        'formula', kk.formula, 'unid_envase', kk.unidades, 'anmat_problema', kk.anmat_problema)
        order by p.fila), '[]'::jsonb),
      'fuente', (select min(fuente) from medicyn_padron),
      'armado', now())
    from medicyn_padron p
    left join medicyn_producto mp on mp.producto_texto = p.producto_texto
    left join catalogo c on c.id = mp.catalogo_id
    left join (
      -- la clave de cada producto vinculado, una sola vez por producto
      select k.id, k.conc_ab, k.abbr_ab, k.lib_ab, k.familia, k.formula, k.unidades, k.anmat_problema
        from medicyn_clave_v k
       where k.id in (select catalogo_id from medicyn_producto where catalogo_id is not null)
    ) kk on kk.id = mp.catalogo_id
    left join lateral (
      select s.calculado_en, s.sin_anmat,
             count(*) filter (where e.nivel = 'exacta')                        as exactas,
             count(*) filter (where e.nivel = 'exacta' and a.stock > 0 and a.activo)  as exactas_stock,
             count(*) filter (where e.nivel <> 'exacta')                       as verificar,
             count(*) filter (where e.nivel <> 'exacta' and a.stock > 0 and a.activo) as verificar_stock
        from medicyn_equivalencia_estado s
        left join medicyn_equivalencia e on e.catalogo_id = s.catalogo_id
        left join catalogo a on a.id = e.alt_id
       where s.catalogo_id = mp.catalogo_id
       group by s.calculado_en, s.sin_anmat
    ) eq on true
  );
end $$;

-- Los productos que una persona tiene que atar a mano, con sus candidatos.
create or replace function public.medicyn_pendientes() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object(
      'producto', mp.producto_texto, 'estado', mp.estado, 'catalogo_id', mp.catalogo_id,
      'candidatos', mp.candidatos, 'nota', mp.nota,
      'renglones', (select count(*) from medicyn_padron p where p.producto_texto = mp.producto_texto))
      order by mp.producto_texto)
    from medicyn_producto mp where mp.estado <> 'vinculado'), '[]'::jsonb);
end $$;

-- Atar (o desatar) un producto del Anexo con uno de Odoo. Queda quién y cuándo.
create or replace function public.medicyn_vincular(p_texto text, p_catalogo_id bigint, p_nota text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare quien text := coalesce(auth.jwt() ->> 'email', 'desconocido');
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  if p_catalogo_id is not null and not exists (select 1 from catalogo where id = p_catalogo_id) then
    raise exception 'el producto % no existe en el catálogo', p_catalogo_id;
  end if;
  update medicyn_producto set
    catalogo_id  = p_catalogo_id,
    estado       = case when p_catalogo_id is null then 'sin_vinculo' else 'vinculado' end,
    metodo       = case when p_catalogo_id is null then null else 'confirmado_a_mano' end,
    revisado_por = quien, revisado_en = now(),
    nota         = coalesce(p_nota, nota)
  where producto_texto = p_texto;
  if not found then raise exception 'producto del Anexo inexistente: %', p_texto; end if;
  if p_catalogo_id is not null then perform medicyn__guardar_equivalencias(p_catalogo_id); end if;
  return (select to_jsonb(mp) from medicyn_producto mp where producto_texto = p_texto);
end $$;

-- Buscar en el catálogo para atar a mano (por nombre, código o droga).
create or replace function public.medicyn_buscar_catalogo(q text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  return coalesce((
    select jsonb_agg(jsonb_build_object('id', id, 'codigo', codigo, 'nombre', nombre,
                     'droga', droga, 'stock', stock, 'activo', activo) order by activo desc, sim desc, nombre)
    from (
      select c.*, similarity(medicyn_norm(c.nombre), medicyn_norm(q)) as sim
        from catalogo c
       where length(btrim(coalesce(q,''))) >= 3
         and (c.codigo = upper(btrim(q))
              or medicyn_norm(c.nombre) like all (
                   select '%' || w || '%' from unnest(regexp_split_to_array(medicyn_norm(q), ' ')) w))
       order by c.activo desc, sim desc limit 40
    ) t), '[]'::jsonb);
end $$;

revoke all on function public.medicyn__alternativas(bigint), public.medicyn__guardar_equivalencias(bigint) from anon, authenticated, public;
revoke all on function public.medicyn_alternativas(bigint), public.medicyn_recalcular(int, boolean),
  public.medicyn_listado(), public.medicyn_pendientes(), public.medicyn_vincular(text, bigint, text),
  public.medicyn_buscar_catalogo(text) from anon, public;
grant execute on function public.medicyn_alternativas(bigint), public.medicyn_recalcular(int, boolean),
  public.medicyn_listado(), public.medicyn_pendientes(), public.medicyn_vincular(text, bigint, text),
  public.medicyn_buscar_catalogo(text) to authenticated;

-- =====================================================================
-- Abastecimiento y portal del afiliado
-- La droguería no entrega la marca que figura en el Anexo: entrega UN producto
-- por presentación exacta (droga + concentración + forma), el que trabaja o
-- consigue. El afiliado ve lo que le corresponde (por droga, no por marca), el
-- producto que va a retirar, dónde y cuándo, y cuánto paga.
-- =====================================================================

-- La presentación exacta de cada producto del Anexo. La calcula la pantalla
-- (las mismas reglas que se ven en «Por droga») y la guarda acá para que el
-- portal la use sin repetir la lógica.
alter table public.medicyn_producto
  add column if not exists pres_clave  text,
  add column if not exists pres_texto  text,
  add column if not exists droga_texto text;

-- El producto que la droguería pone a disposición para cada presentación.
create table if not exists public.medicyn_oferta (
  pres_clave     text primary key,
  pres_texto     text not null,
  catalogo_id    bigint not null,             -- = catalogo.id
  precio_pactado numeric check (precio_pactado is null or precio_pactado > 0),  -- si se acuerda con Medycin; si no, PVP AlfaBeta
  nota           text,
  elegido_por    text,
  elegido_en     timestamptz not null default now()
);

-- Puntos de entrega (farmacias o mostradores).
create table if not exists public.medicyn_punto (
  id        bigserial primary key,
  nombre    text not null unique,
  direccion text,
  localidad text,
  horario   text,
  activo    boolean not null default true
);

-- Un ciclo por mes: cuándo se retira y en qué punto, salvo que el afiliado
-- tenga otro asignado en medicyn_retiro.
create table if not exists public.medicyn_ciclo (
  periodo      date primary key check (extract(day from periodo) = 1),
  retiro_desde date,
  retiro_hasta date,
  punto_id     bigint references public.medicyn_punto (id),
  nota         text,
  check (retiro_hasta is null or retiro_desde is null or retiro_hasta >= retiro_desde)
);

-- El retiro de cada afiliado en cada ciclo (punto/fecha propios y estado).
create table if not exists public.medicyn_retiro (
  periodo      date not null references public.medicyn_ciclo (periodo),
  nro_afiliado text not null,
  punto_id     bigint references public.medicyn_punto (id),
  fecha        date,
  estado       text not null default 'programado' check (estado in ('programado','listo','retirado','no_retiro')),
  actualizado_por text,
  actualizado_en  timestamptz not null default now(),
  primary key (periodo, nro_afiliado)
);

alter table public.medicyn_oferta enable row level security;
alter table public.medicyn_punto  enable row level security;
alter table public.medicyn_ciclo  enable row level security;
alter table public.medicyn_retiro enable row level security;
do $$ declare t text; begin
  foreach t in array array['medicyn_oferta','medicyn_punto','medicyn_ciclo','medicyn_retiro'] loop
    execute format('drop policy if exists "medicyn: solo autorizados" on public.%I', t);
    execute format('create policy "medicyn: solo autorizados" on public.%I for select using (public.medicyn_puede())', t);
    execute format('revoke all on public.%I from anon', t);
  end loop;
end $$;
-- Sin políticas de escritura: se escribe sólo por las funciones de abajo.

-- Guarda la presentación de cada producto (sólo lo que cambió).
create or replace function public.medicyn_guardar_presentaciones(p jsonb)
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  update medicyn_producto mp set pres_clave = x.clave, pres_texto = x.texto, droga_texto = x.droga
  from jsonb_to_recordset(p) as x(producto text, clave text, texto text, droga text)
  where mp.producto_texto = x.producto
    and (mp.pres_clave, mp.pres_texto, mp.droga_texto) is distinct from (x.clave, x.texto, x.droga);
  get diagnostics n = row_count;
  return n;
end $$;

-- Precio de referencia de un producto: el pactado, o el PVP de AlfaBeta.
create or replace function public.medicyn__pvp(p_id bigint) returns numeric
language sql stable security definer set search_path = public as $$
  select a.precio from vademecum_alfabeta_odoo a
  where a.odoo_product_id = p_id and a.precio > 0
  order by a.activo desc nulls last, a.leido_en desc nulls last limit 1
$$;

-- Lo que la droguería ofrece hoy, por presentación.
create or replace function public.medicyn_ofertas() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object(
      'pres_clave', o.pres_clave, 'pres_texto', o.pres_texto, 'catalogo_id', o.catalogo_id,
      'codigo', c.codigo, 'nombre', c.nombre, 'lab', c.lab, 'stock', c.stock, 'activo', c.activo,
      'precio_pactado', o.precio_pactado, 'pvp', medicyn__pvp(o.catalogo_id),
      'nota', o.nota, 'elegido_por', o.elegido_por, 'elegido_en', o.elegido_en))
    from medicyn_oferta o left join catalogo c on c.id = o.catalogo_id), '[]'::jsonb);
end $$;

-- Elegir (o quitar, con p_catalogo_id null) el producto de una presentación.
create or replace function public.medicyn_ofrecer(p_clave text, p_texto text, p_catalogo_id bigint,
  p_precio numeric default null, p_nota text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare quien text := coalesce(auth.jwt() ->> 'email', session_user);
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  if coalesce(btrim(p_clave), '') = '' then raise exception 'falta la presentación'; end if;
  if p_catalogo_id is null then
    delete from medicyn_oferta where pres_clave = p_clave;
    return jsonb_build_object('quitado', p_clave);
  end if;
  if not exists (select 1 from catalogo where id = p_catalogo_id) then
    raise exception 'el producto % no existe en el catálogo', p_catalogo_id;
  end if;
  insert into medicyn_oferta (pres_clave, pres_texto, catalogo_id, precio_pactado, nota, elegido_por, elegido_en)
  values (p_clave, p_texto, p_catalogo_id, p_precio, p_nota, quien, now())
  on conflict (pres_clave) do update set pres_texto = excluded.pres_texto, catalogo_id = excluded.catalogo_id,
    precio_pactado = excluded.precio_pactado, nota = excluded.nota, elegido_por = quien, elegido_en = now();
  return (select to_jsonb(o) from medicyn_oferta o where pres_clave = p_clave);
end $$;

-- Ciclo de entrega del mes (y su punto, que se crea si no existe).
create or replace function public.medicyn_guardar_ciclo(p_periodo date, p_desde date, p_hasta date,
  p_punto text, p_direccion text default null, p_localidad text default null, p_horario text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare v_punto bigint; v_per date := date_trunc('month', p_periodo)::date;
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  if coalesce(btrim(p_punto), '') <> '' then
    insert into medicyn_punto (nombre, direccion, localidad, horario) values (btrim(p_punto), p_direccion, p_localidad, p_horario)
    on conflict (nombre) do update set direccion = coalesce(excluded.direccion, medicyn_punto.direccion),
      localidad = coalesce(excluded.localidad, medicyn_punto.localidad), horario = coalesce(excluded.horario, medicyn_punto.horario)
    returning id into v_punto;
  end if;
  insert into medicyn_ciclo (periodo, retiro_desde, retiro_hasta, punto_id) values (v_per, p_desde, p_hasta, v_punto)
  on conflict (periodo) do update set retiro_desde = excluded.retiro_desde, retiro_hasta = excluded.retiro_hasta,
    punto_id = coalesce(excluded.punto_id, medicyn_ciclo.punto_id);
  return (select to_jsonb(c) from medicyn_ciclo c where periodo = v_per);
end $$;

-- Lo que ve el afiliado: sus medicaciones (una por presentación exacta; si el
-- Anexo la repite, manda la autorización que vence última), el producto que
-- se le entrega, dónde y cuándo, y cuánto paga.
-- Hoy lo consulta sólo personal autorizado (simulación). Para abrirlo a los
-- afiliados hace falta su propio ingreso (N° de afiliado + DNI o clave) y que
-- esta función reciba la identidad del afiliado autenticado, no un número libre.
create or replace function public.medicyn_portal(p_nro text) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare v_nro text := btrim(p_nro); v_nombre text; v_ciclo jsonb; v_items jsonb;
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  select max(afiliado) into v_nombre from medicyn_padron where nro_afiliado = v_nro;
  if v_nombre is null then return jsonb_build_object('encontrado', false); end if;

  select jsonb_build_object('periodo', c.periodo, 'desde', coalesce(r.fecha, c.retiro_desde), 'hasta', case when r.fecha is null then c.retiro_hasta end,
           'estado', coalesce(r.estado, 'programado'),
           'punto', p.nombre, 'direccion', p.direccion, 'localidad', p.localidad, 'horario', p.horario)
    into v_ciclo
    from medicyn_ciclo c
    left join medicyn_retiro r on r.periodo = c.periodo and r.nro_afiliado = v_nro
    left join medicyn_punto p on p.id = coalesce(r.punto_id, c.punto_id)
   order by c.periodo = date_trunc('month', current_date)::date desc, c.periodo desc limit 1;

  with t as (
    select distinct on (coalesce(mp.pres_clave, 'txt:' || p.producto_texto))
           p.producto_texto, p.dosis_mensual, p.fecha_desde, p.fecha_hasta, p.cobertura, p.cobertura_estado,
           mp.pres_clave, mp.pres_texto, mp.droga_texto
      from medicyn_padron p left join medicyn_producto mp on mp.producto_texto = p.producto_texto
     where p.nro_afiliado = v_nro and p.producto_texto is not null
     order by coalesce(mp.pres_clave, 'txt:' || p.producto_texto), p.fecha_hasta desc nulls last, p.fila desc
  ), x as (
    select t.*, o.catalogo_id, c.codigo, c.nombre, c.lab, c.stock,
           medicyn_unidades_nombre(c.nombre) as unidades,
           coalesce(o.precio_pactado, medicyn__pvp(o.catalogo_id)) as precio,
           case when o.precio_pactado is not null then 'pactado' when o.catalogo_id is not null then 'PVP AlfaBeta' end as precio_fuente
      from t left join medicyn_oferta o on o.pres_clave = t.pres_clave
      left join catalogo c on c.id = o.catalogo_id
  ), y as (
    select x.*, case when x.unidades between 21 and 28 and x.droga_texto ~* '(etinilestradiol|estradiol|levonorgestrel|gestodeno|desogestrel|drospirenona|dienogest|norgestimato|nomegestrol|clormadinona|ciproterona)' then 1
                when x.unidades > 0 and x.dosis_mensual > 0 then greatest(1, ceil(x.dosis_mensual / x.unidades - 0.15))::int end as envases from x
  )
  select jsonb_agg(jsonb_build_object(
      'clave', y.pres_clave, 'pres', coalesce(y.pres_texto, y.producto_texto), 'pres_ok', y.pres_clave is not null, 'droga', y.droga_texto,
      'recetado', y.producto_texto, 'dosis', y.dosis_mensual, 'desde', y.fecha_desde, 'hasta', y.fecha_hasta,
      'vigente', y.fecha_hasta is null or y.fecha_hasta >= current_date,
      'cobertura', y.cobertura, 'cobertura_estado', y.cobertura_estado,
      'producto', case when y.catalogo_id is null then null else jsonb_build_object('codigo', y.codigo, 'nombre', y.nombre, 'lab', y.lab, 'unidades', y.unidades, 'hay_stock', coalesce(y.stock, 0) > 0) end,
      'envases', y.envases, 'precio', y.precio, 'precio_fuente', y.precio_fuente,
      'importe', case when y.envases is not null and y.precio is not null then round(y.envases * y.precio, 2) end,
      'paga', case when y.envases is not null and y.precio is not null and y.cobertura in (40, 100) and y.cobertura_estado = 'OK'
                   then round(y.envases * y.precio * (100 - y.cobertura) / 100.0, 2) end)
    order by coalesce(y.droga_texto, y.pres_texto, y.producto_texto)) into v_items
  from y;

  return jsonb_build_object('encontrado', true, 'nro', v_nro, 'nombre', v_nombre, 'ciclo', v_ciclo, 'items', coalesce(v_items, '[]'::jsonb));
end $$;

revoke all on function public.medicyn__pvp(bigint) from anon, authenticated, public;
revoke all on function public.medicyn_guardar_presentaciones(jsonb), public.medicyn_ofertas(),
  public.medicyn_ofrecer(text, text, bigint, numeric, text), public.medicyn_guardar_ciclo(date, date, date, text, text, text, text),
  public.medicyn_portal(text) from anon, public;
grant execute on function public.medicyn_guardar_presentaciones(jsonb), public.medicyn_ofertas(),
  public.medicyn_ofrecer(text, text, bigint, numeric, text), public.medicyn_guardar_ciclo(date, date, date, text, text, text, text),
  public.medicyn_portal(text) to authenticated;

-- ---------------------------------------------------------------------
-- Abastecimiento: con qué productos se cubre cada presentación y a quién
-- se le compra lo que falta.
-- ---------------------------------------------------------------------
alter table public.medicyn_oferta
  add column if not exists proveedor_id bigint,   -- res.partner de Odoo
  add column if not exists proveedor    text;

-- Los productos exactos de cada presentación: los del Anexo y sus equivalentes
-- exactos (misma droga, concentración y forma), con stock, unidades por caja y PVP.
create or replace function public.medicyn_abastecimiento() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  return coalesce((
    with cand as (
      select mp.pres_clave, mp.catalogo_id as id, true as anexo
        from medicyn_producto mp where mp.catalogo_id is not null and mp.pres_clave is not null
      union
      select mp.pres_clave, e.alt_id, false
        from medicyn_producto mp join medicyn_equivalencia e on e.catalogo_id = mp.catalogo_id and e.nivel = 'exacta'
       where mp.pres_clave is not null
    ), c as (
      select pres_clave, id, bool_or(anexo) as anexo from cand group by 1, 2
    )
    select jsonb_agg(jsonb_build_object(
        'pres', c.pres_clave, 'id', k.id, 'codigo', k.codigo, 'nombre', k.nombre,
        'lab', k.lab, 'stock', k.stock, 'activo', k.activo,
        'unidades', medicyn_unidades_nombre(k.nombre), 'pvp', medicyn__pvp(k.id), 'anexo', c.anexo))
      from c join catalogo k on k.id = c.id
     where (k.activo or c.anexo) and not medicyn_envase_no_dispensable(k.nombre)), '[]'::jsonb);
end $$;

-- Laboratorio y PVP (AlfaBeta, con su fecha) de productos: para medir el descuento sobre PVP que dan Dnm y Generia.
drop function if exists public.medicyn_labs(bigint[]);
create or replace function public.medicyn_lab_pvp(p_ids bigint[]) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  return coalesce((select jsonb_object_agg(c.id::text, jsonb_build_object('lab', c.lab, 'pvp', a.precio, 'leido', a.leido_en::date, 'nombre', c.nombre))
    from catalogo c left join lateral (select x.precio, x.leido_en from vademecum_alfabeta_odoo x where x.odoo_product_id = c.id and x.precio > 0 order by x.activo desc nulls last, x.leido_en desc nulls last limit 1) a on true
    where c.id = any (p_ids)), '{}'::jsonb);
end $$;

-- A qué proveedor se le compra el producto elegido para una presentación.
create or replace function public.medicyn_asignar_proveedor(p_clave text, p_proveedor_id bigint, p_proveedor text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare quien text := coalesce(auth.jwt() ->> 'email', session_user);
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  update medicyn_oferta set proveedor_id = p_proveedor_id, proveedor = nullif(btrim(p_proveedor), ''),
         elegido_por = quien, elegido_en = now()
   where pres_clave = p_clave;
  if not found then raise exception 'primero hay que elegir el producto de esa presentación'; end if;
  return (select to_jsonb(o) from medicyn_oferta o where pres_clave = p_clave);
end $$;

create or replace function public.medicyn_ofertas() returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  return coalesce((select jsonb_agg(jsonb_build_object(
      'pres_clave', o.pres_clave, 'pres_texto', o.pres_texto, 'catalogo_id', o.catalogo_id,
      'codigo', c.codigo, 'nombre', c.nombre, 'lab', c.lab, 'stock', c.stock, 'activo', c.activo,
      'precio_pactado', o.precio_pactado, 'pvp', medicyn__pvp(o.catalogo_id),
      'proveedor_id', o.proveedor_id, 'proveedor', o.proveedor,
      'nota', o.nota, 'elegido_por', o.elegido_por, 'elegido_en', o.elegido_en))
    from medicyn_oferta o left join catalogo c on c.id = o.catalogo_id), '[]'::jsonb);
end $$;

revoke all on function public.medicyn_abastecimiento(), public.medicyn_lab_pvp(bigint[]),
  public.medicyn_asignar_proveedor(text, bigint, text) from anon, public;
grant execute on function public.medicyn_abastecimiento(), public.medicyn_lab_pvp(bigint[]),
  public.medicyn_asignar_proveedor(text, bigint, text) to authenticated;

-- ---------------------------------------------------------------------
-- Registro de resoluciones: cada cobertura dudosa o vínculo que se
-- resolvió a mano queda anotado con lo que había antes, lo que quedó, el
-- criterio y quién lo aprobó. "consultar" = se aplicó pero Medycin tiene
-- que confirmarlo (por ejemplo, lo escrito contradice la leyenda).
-- ---------------------------------------------------------------------
create table if not exists public.medicyn_resolucion (
  id           bigserial primary key,
  tipo         text not null check (tipo in ('cobertura', 'vinculo')),
  clave        text not null,              -- fila del Anexo o producto_texto
  antes        jsonb not null,
  despues      jsonb not null,
  criterio     text not null,
  consultar    boolean not null default false,
  aprobado_por text not null,
  resuelto_en  timestamptz not null default now()
);
alter table public.medicyn_resolucion enable row level security;
revoke all on public.medicyn_resolucion from anon;
drop policy if exists "medicyn: solo autorizados" on public.medicyn_resolucion;
create policy "medicyn: solo autorizados" on public.medicyn_resolucion
  for select using (public.medicyn_puede());

-- Resolver la cobertura de un renglón: deja registro y lo marca OK.
create or replace function public.medicyn_resolver_cobertura(p_fila int, p_cobertura int, p_criterio text,
  p_consultar boolean default false, p_aprobado text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare a medicyn_padron; quien text := coalesce(p_aprobado, auth.jwt() ->> 'email', session_user);
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  if p_cobertura not in (40, 100) then raise exception 'cobertura inválida: %', p_cobertura; end if;
  select * into a from medicyn_padron where fila = p_fila;
  if not found then raise exception 'renglón inexistente: %', p_fila; end if;
  update medicyn_padron set cobertura = p_cobertura, cobertura_estado = 'OK',
    observacion = concat_ws(' · ', nullif(observacion, ''), 'Resuelto ' || to_char(now(), 'DD/MM/YYYY') || ': ' || p_criterio)
   where fila = p_fila;
  insert into medicyn_resolucion (tipo, clave, antes, despues, criterio, consultar, aprobado_por)
  values ('cobertura', p_fila::text, jsonb_build_object('cobertura', a.cobertura, 'estado', a.cobertura_estado),
          jsonb_build_object('cobertura', p_cobertura, 'estado', 'OK'), p_criterio, p_consultar, quien);
  return jsonb_build_object('fila', p_fila, 'cobertura', p_cobertura);
end $$;

-- Vincular (o revincular) un producto del Anexo dejando registro de lo que había.
create or replace function public.medicyn_resolver_vinculo(p_texto text, p_catalogo_id bigint, p_criterio text, p_aprobado text default null)
returns jsonb language plpgsql security definer set search_path = public as $$
declare a medicyn_producto; quien text := coalesce(p_aprobado, auth.jwt() ->> 'email', session_user);
begin
  if not medicyn__ok() then raise exception 'sin permiso'; end if;
  select * into a from medicyn_producto where producto_texto = p_texto;
  if not found then raise exception 'producto del Anexo inexistente: %', p_texto; end if;
  perform medicyn_vincular(p_texto, p_catalogo_id, p_criterio);
  update medicyn_producto set revisado_por = quien where producto_texto = p_texto;
  insert into medicyn_resolucion (tipo, clave, antes, despues, criterio, aprobado_por)
  values ('vinculo', p_texto, jsonb_build_object('catalogo_id', a.catalogo_id, 'estado', a.estado, 'metodo', a.metodo),
          jsonb_build_object('catalogo_id', p_catalogo_id, 'estado', 'vinculado', 'metodo', 'confirmado_a_mano'), p_criterio, quien);
  return jsonb_build_object('producto', p_texto, 'catalogo_id', p_catalogo_id);
end $$;

revoke all on function public.medicyn_resolver_cobertura(int, int, text, boolean, text),
  public.medicyn_resolver_vinculo(text, bigint, text, text) from anon, public;
grant execute on function public.medicyn_resolver_cobertura(int, int, text, boolean, text),
  public.medicyn_resolver_vinculo(text, bigint, text, text) to authenticated;
