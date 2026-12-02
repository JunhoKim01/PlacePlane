-- Run after applying the catalog migrations. All fixtures roll back.
begin;

do $$
declare
  anchor uuid := gen_random_uuid();
  sibling uuid := gen_random_uuid();
  other uuid := gen_random_uuid();
  conflict uuid := gen_random_uuid();
  old_name text := '단지 수정 검증 ' || anchor::text;
  old_address text := '검증 주소 ' || anchor::text;
  new_name text := '수정한 ' || old_name;
  new_address text := '수정한 ' || old_address;
  other_address text := '별도 ' || old_address;
  conflict_name text := '충돌 ' || old_name;
begin
  insert into public.floor_plan_catalog (id, complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
  values
    (anchor, old_name, old_address, '84A', 84.123456, 'test/anchor.png', 6000),
    (sibling, old_name, old_address, '84B', 84.123457, 'test/sibling.png', 7000),
    (other, old_name, other_address, '84A', 84.123456, 'test/other.png', 8000),
    (conflict, conflict_name, new_address, '59', 59.11, 'test/conflict.png', 5000);
  -- 신규 insert는 너비가 필수이므로, 너비가 없는 기존 행은 UPDATE로 재현한다.
  update public.floor_plan_catalog set real_width_mm = null where id = sibling;

  if has_table_privilege('authenticated', 'public.floor_plan_catalog', 'UPDATE') then
    raise exception 'Authenticated users have direct table update access';
  end if;

  set local role anon;
  begin
    perform public.update_floor_plan_complex(anchor, old_name, old_address, new_name, new_address);
    raise exception 'Anonymous users could edit a complex';
  exception when insufficient_privilege then null;
  end;

  reset role;
  set local role authenticated;
  perform set_config('request.jwt.claims', '{"user_metadata":{"catalog_operator":true}}', true);
  begin
    perform public.update_floor_plan_complex(anchor, old_name, old_address, new_name, new_address);
    raise exception 'User-controlled metadata was accepted';
  exception when insufficient_privilege then null;
  end;

  perform set_config('request.jwt.claims', '{"app_metadata":{"catalog_operator":true}}', true);
  begin
    perform public.update_floor_plan_complex(anchor, old_name, old_address, conflict_name, new_address);
    raise exception 'An existing destination complex was merged';
  exception when unique_violation then null;
  end;
  if (select count(*) from public.floor_plan_catalog where (complex_name, address) = (old_name, old_address)) <> 2 then
    raise exception 'Source group changed after a conflict';
  end if;

  begin
    perform public.update_floor_plan_complex(anchor, old_name, old_address, ' ', new_address);
    raise exception 'An empty name was accepted';
  exception when invalid_parameter_value then null;
  end;

  if public.update_floor_plan_complex(anchor, old_name, old_address, ' ' || new_name, new_address || ' ') <> 2 then
    raise exception 'The edit did not update exactly two plans';
  end if;
  if public.update_floor_plan_complex(anchor, old_name, old_address, new_name, new_address) <> 2 then
    raise exception 'Retry did not confirm the previous edit';
  end if;
  begin
    perform public.update_floor_plan_complex(anchor, old_name, old_address, conflict_name, old_address);
    raise exception 'A stale source was edited';
  exception when no_data_found then null;
  end;

  reset role;
  set local role anon;
  if not exists (select 1 from public.search_floor_plan_catalog(new_name) where id = anchor
    and address = new_address and plan_type = '84A' and exclusive_area_m2 = 84.123456
    and image_path = 'test/anchor.png' and real_width_mm = 6000)
    or not exists (select 1 from public.floor_plan_catalog where id = sibling and complex_name = new_name and address = new_address
      and plan_type = '84B' and exclusive_area_m2 = 84.123457 and image_path = 'test/sibling.png' and real_width_mm is null)
    or not exists (select 1 from public.floor_plan_catalog where id = other and complex_name = old_name and address = other_address)
    or not exists (select 1 from public.floor_plan_catalog where id = conflict and complex_name = conflict_name and address = new_address) then
    raise exception 'Unexpected changes to plan metadata or another complex';
  end if;
end;
$$;

rollback;
