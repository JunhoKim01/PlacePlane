-- Run after applying the catalog migrations (through 20261129020000). All fixtures roll back.
-- storage.objects 픽스처 행은 이 롤백 트랜잭션 안에서만 만든다(마이그레이션과 함수는 storage.objects를 쓰지 않는다).
begin;

do $$
declare
  p1 uuid := gen_random_uuid();   -- 같은 이름, 주소 없음
  p2 uuid := gen_random_uuid();   -- 같은 이름, 다른 주소
  p3 uuid := gen_random_uuid();   -- 같은 이름/주소의 다른 면적: 삭제 대상 아님
  s1 uuid := gen_random_uuid();   -- 공유 이미지 쌍
  s2 uuid := gen_random_uuid();
  nm text := '도면삭제 검증 ' || p1::text;
  result jsonb;
  remaining text[];
begin
  insert into public.floor_plan_catalog (id, complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
  values (p1, nm, null, '84A', 84.5, 'test/pc-1.png', 6000),
         (p2, nm, '다른 주소', '84A', 84.5, 'test/pc-2.png', 6000),
         (p3, nm, null, '59', 59.5, 'test/pc-3.png', 5000),
         (s1, nm || ' 공유', '공유', '59', 59.5, 'test/pc-shared.png', 5000),
         (s2, nm || ' 공유', '공유', '74', 74.5, 'test/pc-shared.png', 5000);

  -- 권한: service_role만
  if has_function_privilege('anon', 'public.delete_floor_plan(uuid, text, text)', 'execute')
    or has_function_privilege('authenticated', 'public.delete_floor_plan(uuid, text, text)', 'execute')
    or not has_function_privilege('service_role', 'public.delete_floor_plan(uuid, text, text)', 'execute')
    or has_function_privilege('anon', 'public.list_pending_catalog_file_cleanup(integer, text)', 'execute')
    or has_function_privilege('authenticated', 'public.list_pending_catalog_file_cleanup(integer, text)', 'execute')
    or not has_function_privilege('service_role', 'public.list_pending_catalog_file_cleanup(integer, text)', 'execute')
    or has_function_privilege('anon', 'public.record_catalog_file_cleanup(text[])', 'execute')
    or has_function_privilege('authenticated', 'public.record_catalog_file_cleanup(text[])', 'execute')
    or not has_function_privilege('service_role', 'public.record_catalog_file_cleanup(text[])', 'execute') then
    raise exception 'Plan delete and cleanup functions must be service_role only';
  end if;

  -- 옛 이름/주소가 다르면 아무것도 지우지 않는다
  begin
    perform public.delete_floor_plan(p1, nm, '다른 주소');
    raise exception 'A stale address deleted a plan';
  exception when no_data_found then null;
  end;
  begin
    perform public.delete_floor_plan(p2, nm, null);
    raise exception 'A different-address plan matched a no-address identity';
  exception when no_data_found then null;
  end;
  if (select count(*) from public.floor_plan_catalog where id in (p1, p2, p3)) <> 3 then
    raise exception 'A rejected delete changed rows';
  end if;

  -- 같은 이름/주소의 다른 도면은 남기고 지정한 한 장만 지운다
  result := public.delete_floor_plan(p1, nm, null);
  if (result ->> 'deleted_count')::int <> 1 or result -> 'orphan_paths' <> '["test/pc-1.png"]'::jsonb then
    raise exception 'Unexpected plan delete result: %', result;
  end if;
  if exists (select 1 from public.floor_plan_catalog where id = p1)
    or (select count(*) from public.floor_plan_catalog where id in (p2, p3)) <> 2 then
    raise exception 'Plan delete touched the wrong rows';
  end if;
  -- 이미 지운 도면은 다시 지울 수 없다
  begin
    perform public.delete_floor_plan(p1, nm, null);
    raise exception 'A deleted plan was deleted twice';
  exception when no_data_found then null;
  end;

  -- 공유 이미지: 한 장을 지워도 경로는 퇴역되지 않고, 마지막 한 장을 지우면 퇴역된다
  result := public.delete_floor_plan(s1, nm || ' 공유', '공유');
  if result -> 'orphan_paths' <> '[]'::jsonb
    or exists (select 1 from public.floor_plan_catalog_retired_images where image_path = 'test/pc-shared.png') then
    raise exception 'A still-referenced shared path was retired';
  end if;
  result := public.delete_floor_plan(s2, nm || ' 공유', '공유');
  if result -> 'orphan_paths' <> '["test/pc-shared.png"]'::jsonb then
    raise exception 'The last shared file was not reported: %', result;
  end if;

  -- 정리 대기 목록: 방금 퇴역된 경로가 들어 있고 완료 표식은 NULL이다
  if not ('test/pc-1.png' = any(public.list_pending_catalog_file_cleanup(50, null))) then
    raise exception 'A retired path was not pending';
  end if;
  -- 커서: 큰 경로만 나온다
  if 'test/pc-1.png' = any(public.list_pending_catalog_file_cleanup(50, 'test/pc-1.png')) then
    raise exception 'The cursor did not skip earlier paths';
  end if;
  -- 한 번에 50개로 제한된다
  if cardinality(public.list_pending_catalog_file_cleanup(1000, null)) > 50 then
    raise exception 'The batch limit was not bounded';
  end if;

  -- storage.objects에 객체가 남아 있으면 완료로 기록하지 않는다
  insert into storage.objects (bucket_id, name) values ('catalog-floor-plans', 'test/pc-1.png');
  remaining := public.record_catalog_file_cleanup(array['test/pc-1.png', 'test/pc-shared.png']);
  if remaining <> array['test/pc-1.png'] then
    raise exception 'Unexpected remaining paths: %', remaining;
  end if;
  if (select cleanup_completed_at from public.floor_plan_catalog_retired_images where image_path = 'test/pc-1.png') is not null
    or (select cleanup_completed_at from public.floor_plan_catalog_retired_images where image_path = 'test/pc-shared.png') is null then
    raise exception 'Completion markers do not match the storage metadata';
  end if;
  -- 다른 버킷의 같은 이름 객체는 영향을 주지 않는다
  delete from storage.objects where bucket_id = 'catalog-floor-plans' and name = 'test/pc-1.png';
  insert into storage.objects (bucket_id, name) values ('shared-floor-plans', 'test/pc-1.png');
  if cardinality(public.record_catalog_file_cleanup(array['test/pc-1.png'])) <> 0 then
    raise exception 'Another bucket blocked cleanup confirmation';
  end if;
  if 'test/pc-1.png' = any(public.list_pending_catalog_file_cleanup(50, null)) then
    raise exception 'A completed path is still pending';
  end if;
  -- 완료 후에도 퇴역은 유지되어 재등록할 수 없다
  begin
    insert into public.floor_plan_catalog (complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
    values (nm, '재등록', '59', 59.5, 'test/pc-1.png', 5000);
    raise exception 'A completed retired path was reused';
  exception when sqlstate 'P0003' then null;
  end;
  -- 다시 기록해도 안전하고, 퇴역되지 않은 경로는 영향이 없다
  if cardinality(public.record_catalog_file_cleanup(array['test/pc-1.png', 'test/never-retired.png'])) <> 0 then
    raise exception 'Re-recording was not idempotent';
  end if;
  begin
    perform public.record_catalog_file_cleanup(array_fill('x'::text, array[51]));
    raise exception 'An oversized record batch was accepted';
  exception when invalid_parameter_value then null;
  end;

  -- 업로드 차단 helper와 제한 정책
  if not public.is_retired_catalog_image('test/pc-1.png') or public.is_retired_catalog_image('test/pc-2.png') then
    raise exception 'The retired path helper is wrong';
  end if;
  if has_function_privilege('anon', 'public.is_retired_catalog_image(text)', 'execute')
    or not has_function_privilege('authenticated', 'public.is_retired_catalog_image(text)', 'execute') then
    raise exception 'Unexpected helper privileges';
  end if;
  if not exists (
    select 1 from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname = 'Retired catalog image paths cannot be uploaded'
      and permissive = 'RESTRICTIVE' and cmd = 'INSERT'
  ) or not exists (
    select 1 from pg_policies
    where schemaname = 'storage' and tablename = 'objects'
      and policyname = 'Catalog operators can upload their own images' and permissive = 'PERMISSIVE'
  ) then
    raise exception 'Storage upload policies are not as expected';
  end if;
end;
$$;

rollback;
