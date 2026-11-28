create table public.floor_plan_catalog (
  id uuid primary key default gen_random_uuid(),
  complex_name text not null check (char_length(btrim(complex_name)) between 1 and 120),
  address text not null check (char_length(btrim(address)) between 1 and 200),
  plan_type text not null check (char_length(btrim(plan_type)) between 1 and 80),
  exclusive_area_m2 numeric(7, 2) not null check (exclusive_area_m2 between 0.01 and 99999.99),
  image_path text not null check (
    image_path ~ '^([A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+[.](png|jpg|jpeg|webp|gif)$'
  ),
  real_width_mm integer check (real_width_mm between 1 and 10000000),
  unique (complex_name, address, exclusive_area_m2, plan_type)
);

alter table public.floor_plan_catalog enable row level security;
revoke all on public.floor_plan_catalog from public, anon, authenticated;
grant select on public.floor_plan_catalog to anon, authenticated;
create policy "Read published floor plans" on public.floor_plan_catalog
  for select to anon, authenticated using (true);

create function public.search_floor_plan_catalog(term text)
returns setof public.floor_plan_catalog
language sql
stable
security invoker
set search_path = ''
as $$
  with query as (
    select pg_catalog.regexp_replace(pg_catalog.lower(term), '[[:space:]]+', '', 'g') as value
  )
  select plan.*
  from public.floor_plan_catalog as plan cross join query
  where pg_catalog.char_length(term) <= 80
    and pg_catalog.char_length(query.value) >= 1
    and pg_catalog.strpos(
      pg_catalog.regexp_replace(pg_catalog.lower(plan.complex_name || ' ' || plan.address), '[[:space:]]+', '', 'g'),
      query.value
    ) > 0
  order by plan.complex_name, plan.address, plan.exclusive_area_m2, plan.plan_type, plan.id
  limit 31;
$$;

revoke all on function public.search_floor_plan_catalog(text) from public, anon, authenticated;
grant execute on function public.search_floor_plan_catalog(text) to anon, authenticated;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'catalog-floor-plans', 'catalog-floor-plans', true, 20971520,
  array['image/png', 'image/jpeg', 'image/webp', 'image/gif']
);
