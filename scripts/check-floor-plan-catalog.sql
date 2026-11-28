-- Run after applying the catalog migration. The fixture is rolled back within this statement.
do $$
declare
  fixture_id uuid := gen_random_uuid();
  fixture_name text := 'PlacePlane 검증단지 ' || fixture_id;
  fixture_address text := '검증주소 ' || fixture_id;
begin
  begin
    insert into public.floor_plan_catalog (
      id, complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm
    ) values (
      fixture_id, fixture_name, fixture_address, '59A', 59.85, 'checks/test.png', 11000
    );

    if not exists (
      select from public.search_floor_plan_catalog(lower(replace(fixture_name, ' ', '')))
      where id = fixture_id and real_width_mm = 11000 and exclusive_area_m2 = 59.85
    ) or not exists (
      select from public.search_floor_plan_catalog(fixture_address) where id = fixture_id
    ) then
      raise exception 'Catalog search must match normalized names and addresses';
    end if;

    if exists (select from public.search_floor_plan_catalog('   '))
      or exists (select from public.search_floor_plan_catalog('%') where id = fixture_id) then
      raise exception 'Catalog search must ignore blank terms and treat percent literally';
    end if;

    if not has_function_privilege('anon', 'public.search_floor_plan_catalog(text)', 'execute')
      or has_table_privilege('anon', 'public.floor_plan_catalog', 'insert, update, delete') then
      raise exception 'Catalog search must be accessible without granting write access';
    end if;

    raise sqlstate 'P9000';
  exception when sqlstate 'P9000' then
    null;
  end;
end;
$$;
