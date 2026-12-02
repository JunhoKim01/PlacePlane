-- apartment directory migration
create or replace function public.apartment_norm(value text)
returns text
language sql
immutable
set search_path = ''
as $$ select regexp_replace(lower(coalesce(value, '')), '\s+', '', 'g') $$;

revoke all on function public.apartment_norm(text) from public;

create table if not exists public.apartment_directory (
  id text primary key check (id ~ '^[0-9]{8,20}$'),
  name text not null check (length(btrim(name)) > 0),
  address_legal text,
  road_address text,
  aliases text[] not null default '{}',
  source text not null default 'manual' check (source in ('manual', 'reb'))
);

create table if not exists public.apartment_directory_types (
  apartment_id text not null references public.apartment_directory (id) on delete cascade,
  name text not null check (name = upper(name) and length(btrim(name)) > 0),
  area numeric(11,6) not null check (area > 0),
  source text not null check (source in ('manual', 'LH')),
  primary key (apartment_id, name, area)
);

alter table public.apartment_directory enable row level security;
alter table public.apartment_directory_types enable row level security;
revoke all on public.apartment_directory, public.apartment_directory_types from public, anon, authenticated;

-- A catalog plan links only when name/alias and legal/road address match exactly one apartment.
-- Addressless plans never link.
create or replace view public.apartment_directory_plan_links as
with candidates as (
  select fp.id as plan_id, d.id as apartment_id
  from public.floor_plan_catalog fp
  join public.apartment_directory d
    on (public.apartment_norm(d.name) = public.apartment_norm(fp.complex_name)
        or exists (
          select 1 from unnest(d.aliases) as a
          where public.apartment_norm(a) = public.apartment_norm(fp.complex_name)))
   and public.apartment_norm(fp.address) in (
          public.apartment_norm(d.address_legal),
          public.apartment_norm(d.road_address))
  where btrim(coalesce(fp.address, '')) <> ''
)
select plan_id, min(apartment_id) as apartment_id
from candidates
group by plan_id
having count(distinct apartment_id) = 1;

revoke all on public.apartment_directory_plan_links from public, anon, authenticated;

create or replace function public.apartment_directory_search(term text)
returns table (id text, name text, address text)
language sql
stable
security definer
set search_path = ''
as $$
  with q as (
    select
      public.apartment_norm(btrim(term)) as nterm,
      array(
        select public.apartment_norm(t)
        from regexp_split_to_table(lower(btrim(term)), '\s+') as t
        where t ~ '[가-힣A-Za-z0-9]'
      ) as toks
    from (select 1) as v
    where char_length(btrim(term)) between 1 and 100
      and length(regexp_replace(btrim(term), '[^가-힣A-Za-z0-9]', '', 'g')) >= 2
  ),
  h as (
    select
      d.id, d.name, d.address_legal, d.road_address,
      public.apartment_norm(concat_ws(' ', d.name, d.address_legal, d.road_address, array_to_string(d.aliases, ' '))) as hay_all,
      public.apartment_norm(d.name) as nname,
      public.apartment_norm(d.address_legal) as nlegal,
      public.apartment_norm(d.road_address) as nroad
    from public.apartment_directory d
  )
  select h.id, h.name, coalesce(h.address_legal, h.road_address) as address
  from h
  cross join q
  where position(q.nterm in h.hay_all) > 0
     or (cardinality(q.toks) > 0 and not exists (
          select 1 from unnest(q.toks) as t
          where position(t in h.hay_all) = 0))
  order by
    (h.nname = q.nterm) desc,
    coalesce(h.nlegal = q.nterm or h.nroad = q.nterm, false) desc,
    h.name, h.id
  limit 31;
$$;

create or replace function public.apartment_directory_types_for(target_id text)
returns table (name text, area text, plans jsonb)
language sql
stable
security definer
set search_path = ''
as $$
  with matched as (
    select
      upper(btrim(fp.plan_type)) as type_name,
      fp.exclusive_area_m2 as area,
      fp.id as plan_id,
      jsonb_build_object(
        'id', fp.id,
        'complex_name', fp.complex_name,
        'address', fp.address,
        'plan_type', fp.plan_type,
        'exclusive_area_m2', fp.exclusive_area_m2,
        'image_path', fp.image_path,
        'real_width_mm', fp.real_width_mm
      ) as rec
    from public.floor_plan_catalog fp
    join public.apartment_directory_plan_links l on l.plan_id = fp.id
    where l.apartment_id = target_id
  ),
  keys as (
    select t.name, t.area
    from public.apartment_directory_types t
    where t.apartment_id = target_id
    union
    select m.type_name, m.area
    from matched m
    where m.type_name <> '' and m.area is not null
  )
  select
    k.name,
    trim_scale(k.area)::text as area,
    coalesce((
      select jsonb_agg(m.rec order by m.plan_id)
      from matched m
      where m.type_name = k.name
        and m.area = k.area
        and m.rec ->> 'image_path' is not null
    ), '[]'::jsonb) as plans
  from keys k
  order by k.area, k.name;
$$;

revoke all on function public.apartment_directory_search(text) from public;
revoke all on function public.apartment_directory_types_for(text) from public;
grant execute on function public.apartment_directory_search(text) to anon, authenticated;
grant execute on function public.apartment_directory_types_for(text) to anon, authenticated;
