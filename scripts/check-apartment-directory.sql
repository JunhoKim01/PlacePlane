-- apartment directory fixture: run inside one transaction, then roll back
begin;

insert into public.apartment_directory (id, name, address_legal, road_address, aliases, source) values
  ('999999910001', '반포자이', '서울특별시 서초구 반포동 1', '서울특별시 서초구 신반포로 1', '{}', 'reb'),
  ('999999910002', '반포자이', '서울특별시 송파구 잠실동 2', '서울특별시 송파구 올림픽로 2', '{}', 'manual'),
  ('999999910003', '무유형자이', '서울특별시 강남구 역삼동 3', null, '{}', 'manual');

insert into public.apartment_directory_types (apartment_id, name, area, source) values
  ('999999910001', '59A1', 59.000000, 'LH'),
  ('999999910001', '59C', 59.000000, 'LH'),
  ('999999910001', '84A', 84.123456, 'manual'),
  ('999999910002', '59A', 59.000000, 'manual');

insert into public.floor_plan_catalog (complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm) values
  ('반포자이', '서울특별시 서초구 반포동 1', '59a1', 59.123456, 'fx/a1.png', 1000),
  ('반포자이', null, '59c', 59, 'fx/c.png', 1000),
  ('반포자이', '서울특별시 송파구 잠실동 2', '59a', 59.000000, 'fx/b.png', 1000);

do $$
declare
  n int;
  first_id text;
begin
  -- same name at different addresses stay separate rows
  select count(*) into n from public.apartment_directory_search('반포자이') where id in ('999999910001', '999999910002');
  if n <> 2 then raise exception 'search same name: expected 2, got %', n; end if;

  -- exact legal address ranks first
  select id into first_id from public.apartment_directory_search('서울특별시 서초구 반포동 1') limit 1;
  if first_id is distinct from '999999910001' then raise exception 'address rank: expected 999999910001, got %', first_id; end if;

  -- all tokens in name/address match
  select count(*) into n from public.apartment_directory_search('서울 반포자이') where id in ('999999910001', '999999910002');
  if n <> 2 then raise exception 'token search: expected 2, got %', n; end if;

  -- non-alnum-only or single alnum term returns nothing
  select count(*) into n from public.apartment_directory_search('-');
  if n <> 0 then raise exception 'non-alnum term: expected 0, got %', n; end if;
  select count(*) into n from public.apartment_directory_search('a');
  if n <> 0 then raise exception 'single alnum term: expected 0, got %', n; end if;

  -- equal area across two type names, six-decimal linked plan, addressless plan excluded
  select count(*) into n from public.apartment_directory_types_for('999999910001');
  if n <> 4 then raise exception '999999910001 types: expected 4 rows, got %', n; end if;

  select count(*) into n from public.apartment_directory_types_for('999999910001')
    where name = '59A1' and area = '59';
  if n <> 1 then raise exception 'equal area 59A1: expected 1, got %', n; end if;

  select count(*) into n from public.apartment_directory_types_for('999999910001')
    where name = '59C' and area = '59' and plans = '[]'::jsonb;
  if n <> 1 then raise exception 'equal area 59C without plans: expected 1, got %', n; end if;

  select count(*) into n from public.apartment_directory_types_for('999999910001')
    where name = '59A1' and area = '59.123456'
      and jsonb_array_length(plans) = 1 and plans -> 0 ->> 'exclusive_area_m2' = '59.123456';
  if n <> 1 then raise exception 'six-decimal linked plan: expected 1, got %', n; end if;

  -- same-name other apartment is not linked to 999999910001 plans
  select count(*) into n from public.apartment_directory_types_for('999999910002')
    where name = '59A' and area = '59' and jsonb_array_length(plans) = 1;
  if n <> 1 then raise exception '999999910002 link: expected 1, got %', n; end if;

  -- apartment without types returns no rows
  select count(*) into n from public.apartment_directory_types_for('999999910003');
  if n <> 0 then raise exception '999999910003 types: expected 0, got %', n; end if;

  -- anon has no direct table access; RPCs stay executable
  if has_table_privilege('anon', 'public.apartment_directory', 'select')
     or has_table_privilege('anon', 'public.apartment_directory_types', 'select')
     or has_table_privilege('anon', 'public.apartment_directory_plan_links', 'select') then
    raise exception 'anon direct table access must be denied';
  end if;
  if not has_function_privilege('anon', 'public.apartment_directory_search(text)', 'execute')
     or not has_function_privilege('anon', 'public.apartment_directory_types_for(text)', 'execute') then
    raise exception 'anon RPC execute missing';
  end if;
end $$;

rollback;
