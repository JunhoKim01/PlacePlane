-- Run after applying the catalog migrations. All fixtures roll back.
begin;

do $$
declare
  a1 uuid := gen_random_uuid();   -- 주소 없는 단지, 이미지 공유 쌍
  a2 uuid := gen_random_uuid();
  a3 uuid := gen_random_uuid();   -- 같은 이름, 다른 주소
  keep uuid := gen_random_uuid(); -- 삭제 단지의 이미지를 계속 참조하는 다른 단지
  nm text := '주소선택 검증 ' || a1::text;
  result jsonb;

  legacy_plan uuid := gen_random_uuid();
  legacy_trim uuid := gen_random_uuid();
  legacy_name text := '레거시 검증 ' || legacy_plan::text;

  spaced_plan uuid := gen_random_uuid();
  spaced_sibling uuid := gen_random_uuid();
  spaced_name text := '공백 삭제 검증 ' || spaced_plan::text;

  retired_plan uuid := gen_random_uuid();
  retired_name text := '퇴역 검증 ' || retired_plan::text;
begin
  -- 신규 insert: 빈 주소는 NULL, 너비 필수
  insert into public.floor_plan_catalog (id, complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
  values (a1, nm, '   ', '84A', 84.5, 'test/n1.png', 6000),
         (a2, nm, null, '59', 59.5, 'test/shared.png', 5000),
         (a3, nm, '다른 주소', '84A', 84.5, 'test/n3.png', 6000),
         (keep, nm || ' 보호', '보호 주소', '59', 59.5, 'test/shared.png', 5000);
  if (select address from public.floor_plan_catalog where id = a1) is not null then
    raise exception 'A blank address was not normalized to NULL';
  end if;
  begin
    insert into public.floor_plan_catalog (complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
    values (nm, null, '84A', 84.5, 'test/dup.png', 6000);
    raise exception 'A duplicate plan without an address was accepted';
  exception when unique_violation then null;
  end;
  begin
    insert into public.floor_plan_catalog (complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
    values (nm, null, '74', 74.5, 'test/nowidth.png', null);
    raise exception 'A new plan without a width was accepted';
  exception when not_null_violation then null;
  end;

  -- 검색: NULL 주소도 단지명으로 나온다
  if not exists (select 1 from public.search_floor_plan_catalog(nm) where id = a1) then
    raise exception 'A plan without an address was not searchable by name';
  end if;

  -- 삭제 RPC 권한: service_role만
  if has_function_privilege('anon', 'public.delete_floor_plan_complex(uuid, text, text)', 'execute')
    or has_function_privilege('authenticated', 'public.delete_floor_plan_complex(uuid, text, text)', 'execute')
    or not has_function_privilege('service_role', 'public.delete_floor_plan_complex(uuid, text, text)', 'execute') then
    raise exception 'Only service_role may delete complexes';
  end if;

  -- 퇴역 목록은 API 역할에 노출되지 않는다. 가드는 security definer여야 authenticated insert가 동작한다.
  if has_table_privilege('anon', 'public.floor_plan_catalog_retired_images', 'select, insert, update, delete')
    or has_table_privilege('authenticated', 'public.floor_plan_catalog_retired_images', 'select, insert, update, delete') then
    raise exception 'Retired image paths must not be exposed to API roles';
  end if;
  if not (select prosecdef from pg_proc where oid = 'public.guard_floor_plan_catalog_insert()'::regprocedure) then
    raise exception 'The insert guard must be security definer';
  end if;

  -- 주소/이름이 맞지 않으면 아무것도 지우지 않는다
  begin
    perform public.delete_floor_plan_complex(a1, nm, '다른 주소');
    raise exception 'A stale identity deleted rows';
  exception when no_data_found then null;
  end;

  -- 주소 없는 단지만 지우고, 같은 이름/다른 주소와 공유 이미지를 쓰는 다른 단지는 남긴다
  result := public.delete_floor_plan_complex(a1, nm, null);
  if (result ->> 'deleted_count')::int <> 2 then raise exception 'Expected two deleted plans'; end if;
  if result -> 'orphan_paths' <> '["test/n1.png"]'::jsonb then
    raise exception 'Unexpected orphan paths: %', result -> 'orphan_paths';
  end if;
  if exists (select 1 from public.floor_plan_catalog where id in (a1, a2))
    or (select count(*) from public.floor_plan_catalog where id in (a3, keep)) <> 2 then
    raise exception 'Delete touched the wrong rows';
  end if;
  -- 여전히 참조되는 공유 경로는 퇴역되지 않는다
  if exists (select 1 from public.floor_plan_catalog_retired_images where image_path = 'test/shared.png') then
    raise exception 'A still-referenced shared path was retired';
  end if;
  -- 퇴역된 경로(n1)는 같은 경로로 다시 등록할 수 없다
  if not exists (select 1 from public.floor_plan_catalog_retired_images where image_path = 'test/n1.png') then
    raise exception 'An orphaned path was not retired by the deletion';
  end if;
  begin
    insert into public.floor_plan_catalog (complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
    values (nm, null, '84A', 84.5, 'test/n1.png', 6000);
    raise exception 'A retired image path was reused';
  exception when sqlstate 'P0003' then null;
  end;
  -- 참조가 남은 공유 경로는 여전히 새 행에 쓸 수 있다
  insert into public.floor_plan_catalog (complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
  values (nm || ' 공유', '공유 주소', '59', 59.5, 'test/shared.png', 5000);

  -- 레거시 공백 정체성: 트리거는 insert만 정규화하므로 update로 과거 값을 재현한다.
  insert into public.floor_plan_catalog (id, complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
  values (legacy_plan, legacy_name, '레거시 주소', '84A', 84.5, 'test/legacy.png', 6000);
  update public.floor_plan_catalog set address = ' 레거시 주소 ' where id = legacy_plan;
  -- 공백 없는 같은 주소는 다른 정체성이므로 허용된다(기존 제약과 같은 구분)
  insert into public.floor_plan_catalog (id, complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
  values (legacy_trim, legacy_name, '레거시 주소', '84A', 84.5, 'test/legacy-trim.png', 6000);
  -- 신규 입력의 앞뒤 공백은 정규화되어 공백 없는 정체성과 충돌한다
  begin
    insert into public.floor_plan_catalog (complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
    values (legacy_name, ' 레거시 주소 ', '84A', 84.5, 'test/legacy-dup.png', 6000);
    raise exception 'Trimmed new input did not collide with the trimmed identity';
  exception when unique_violation then null;
  end;

  perform set_config('request.jwt.claims', '{"app_metadata":{"catalog_operator":true}}', true);
  -- 공백 없는 옛 값은 공백 포함 저장값과 일치하지 않으므로 거부된다
  begin
    perform public.update_floor_plan_complex(legacy_plan, legacy_name, '레거시 주소', legacy_name, '새 주소');
    raise exception 'A trimmed old address matched a legacy spaced identity';
  exception when no_data_found then null;
  end;
  -- 정확한 옛 값으로만 한 행이 수정되고, 새 입력은 정규화된다
  if public.update_floor_plan_complex(legacy_plan, legacy_name, ' 레거시 주소 ', legacy_name, ' 새 주소 ') <> 1 then
    raise exception 'Exact legacy identity did not update exactly one plan';
  end if;
  if not exists (select 1 from public.floor_plan_catalog where id = legacy_plan and address = '새 주소') then
    raise exception 'The edited address was not normalized';
  end if;
  if not exists (select 1 from public.floor_plan_catalog where id = legacy_trim and address = '레거시 주소') then
    raise exception 'The trimmed sibling identity changed';
  end if;

  -- 공백 포함 정체성 삭제: 공백 없는 옛 값으로는 지우지 않고, 정확한 값으로만 지운다
  insert into public.floor_plan_catalog (id, complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
  values (spaced_plan, spaced_name, '공백', '84A', 84.5, 'test/spaced.png', 6000);
  update public.floor_plan_catalog set address = '  공백  ' where id = spaced_plan;
  insert into public.floor_plan_catalog (id, complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
  values (spaced_sibling, spaced_name, '공백', '59', 59.5, 'test/spaced-sibling.png', 5000);
  begin
    perform public.delete_floor_plan_complex(spaced_plan, spaced_name, '공백');
    raise exception 'A trimmed old address deleted a legacy spaced identity';
  exception when no_data_found then null;
  end;
  result := public.delete_floor_plan_complex(spaced_sibling, spaced_name, '공백');
  if (result ->> 'deleted_count')::int <> 1 then raise exception 'The trimmed sibling was not deleted once'; end if;
  if not exists (select 1 from public.floor_plan_catalog where id = spaced_plan) then
    raise exception 'The spaced legacy identity was removed with its trimmed sibling';
  end if;
  result := public.delete_floor_plan_complex(spaced_plan, spaced_name, '  공백  ');
  if (result ->> 'deleted_count')::int <> 1 then raise exception 'The exact spaced identity was not deleted'; end if;

  -- 퇴역 경로 검증: 삭제 후 같은 경로 insert는 P0003으로 거부된다
  insert into public.floor_plan_catalog (id, complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
  values (retired_plan, retired_name, '퇴역 주소', '59', 59.5, 'test/retired-only.png', 5000);
  result := public.delete_floor_plan_complex(retired_plan, retired_name, '퇴역 주소');
  if not exists (select 1 from public.floor_plan_catalog_retired_images where image_path = 'test/retired-only.png') then
    raise exception 'The removed path was not retired in the same transaction';
  end if;
  begin
    insert into public.floor_plan_catalog (complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
    values (retired_name, '퇴역 주소', '59', 59.5, 'test/retired-only.png', 5000);
    raise exception 'A retired image path was reused after deletion';
  exception when sqlstate 'P0003' then null;
  end;
end;
$$;

rollback;
