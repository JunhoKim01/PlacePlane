-- Run after applying the migrations through 20261129030000. All fixtures roll back.
-- storage.objects 픽스처 행은 이 롤백 트랜잭션 안에서만 만든다(마이그레이션과 함수는 storage.objects를 쓰지 않는다).
begin;

do $$
declare
  a uuid := gen_random_uuid();   -- 두 프로젝트가 참조, 이후 단일 삭제
  b uuid := gen_random_uuid();   -- 다른 도면(경로 불일치 검사)
  c uuid := gen_random_uuid();   -- 단지 삭제: 참조되는 경로
  f uuid := gen_random_uuid();   -- 단지 삭제: 참조되지 않는 경로
  d uuid := gen_random_uuid();   -- 새 이미지 버전
  e uuid := gen_random_uuid();   -- Storage 객체 없음
  nm text := '프로젝트참조 검증 ' || a::text;
  p1 uuid;
  p2 uuid;
  p3 uuid;
  p4 uuid;
  v integer;
  result jsonb;
  remaining text[];
begin
  insert into public.floor_plan_catalog (id, complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
  values (a, nm, '주소', '84A', 84.5, 'test/pr-a.png', 6000),
         (b, nm, '주소', '59', 59.5, 'test/pr-b.png', 5000),
         (c, nm || ' 단독', '주소', '84A', 84.5, 'test/pr-c.png', 6000),
         (f, nm || ' 단독', '주소', '59', 59.5, 'test/pr-f.png', 5000),
         (d, nm || ' 버전', '주소', '84A', 84.5, 'test/pr-d-v1.png', 6000),
         (e, nm || ' 객체없음', '주소', '84A', 84.5, 'test/pr-noobj.png', 6000);
  insert into storage.objects (bucket_id, name) values
    ('catalog-floor-plans', 'test/pr-a.png'), ('catalog-floor-plans', 'test/pr-b.png'),
    ('catalog-floor-plans', 'test/pr-c.png'), ('catalog-floor-plans', 'test/pr-f.png'),
    ('catalog-floor-plans', 'test/pr-d-v1.png');

  -- 1) 스키마와 권한
  if not exists (
    select 1 from information_schema.columns
    where table_schema = 'public' and table_name = 'shared_projects'
      and column_name = 'catalog_image_path' and is_nullable = 'YES'
  ) or (select is_nullable from information_schema.columns
        where table_schema = 'public' and table_name = 'shared_projects' and column_name = 'image_path') <> 'YES' then
    raise exception 'shared_projects image columns are not nullable as expected';
  end if;
  if not exists (
    select 1 from pg_indexes
    where schemaname = 'public' and tablename = 'shared_projects'
      and indexname = 'shared_projects_catalog_image_path_idx'
      and indexdef like '%(catalog_image_path)%' and indexdef like '%catalog_image_path IS NOT NULL%'
  ) then
    raise exception 'The partial catalog image index is missing';
  end if;
  if has_function_privilege('anon', 'public.catalog_image_cleanup_candidate(text)', 'execute')
    or has_function_privilege('authenticated', 'public.catalog_image_cleanup_candidate(text)', 'execute')
    or not has_function_privilege('service_role', 'public.catalog_image_cleanup_candidate(text)', 'execute')
    or has_function_privilege('anon', 'public.is_project_referenced_catalog_image(text)', 'execute')
    or not has_function_privilege('authenticated', 'public.is_project_referenced_catalog_image(text)', 'execute')
    or has_function_privilege('anon', 'public.guard_shared_project_catalog_image()', 'execute')
    or has_function_privilege('authenticated', 'public.guard_shared_project_catalog_image()', 'execute') then
    raise exception 'Unexpected function privileges';
  end if;
  if has_table_privilege('anon', 'public.shared_projects', 'select')
    or has_table_privilege('authenticated', 'public.shared_projects', 'insert') then
    raise exception 'shared_projects must stay service_role only';
  end if;
  if pg_get_functiondef('public.guard_shared_project_catalog_image()'::regprocedure) not like '%in share mode%' then
    raise exception 'The reference guard must lock the catalog against deletions';
  end if;
  if not exists (
    select 1 from pg_trigger as trg
    where trg.tgrelid = 'public.shared_projects'::regclass
      and trg.tgname = 'shared_projects_catalog_image_guard'
      and not trg.tgisinternal
      and (trg.tgtype::integer & 8) = 8  -- TRIGGER_TYPE_DELETE
  ) then
    raise exception 'The reference guard trigger must fire on DELETE as well as insert and update';
  end if;
  if (select count(*) from pg_policies
      where schemaname = 'storage' and tablename = 'objects' and permissive = 'RESTRICTIVE'
        and policyname in (
          'Project-referenced catalog images cannot be removed',
          'Project-referenced catalog images cannot be overwritten')) <> 2
    or not exists (
      select 1 from pg_policies
      where schemaname = 'storage' and tablename = 'objects'
        and policyname = 'Catalog operators can remove their unused images' and permissive = 'PERMISSIVE'
    ) then
    raise exception 'Storage protection policies are not as expected';
  end if;

  -- 2) 잘못된 새 참조는 PC001로 거절된다(행이 생기지 않는다)
  begin  -- 레이아웃에 도면 id 없음
    insert into public.shared_projects (code_hash, layout, catalog_image_path)
    values (md5(random()::text) || md5(random()::text), jsonb_build_object('name', 't'), 'test/pr-a.png');
    raise exception 'A reference without a layout plan id was accepted';
  exception when sqlstate 'PC001' then null;
  end;
  begin  -- 도면 id 형식 오류
    insert into public.shared_projects (code_hash, layout, catalog_image_path)
    values (md5(random()::text) || md5(random()::text),
            jsonb_build_object('name', 't', 'catalogPlanId', 'not-a-uuid'), 'test/pr-a.png');
    raise exception 'A malformed layout plan id was accepted';
  exception when sqlstate 'PC001' then null;
  end;
  begin  -- 다른 도면의 경로
    insert into public.shared_projects (code_hash, layout, catalog_image_path)
    values (md5(random()::text) || md5(random()::text),
            jsonb_build_object('name', 't', 'catalogPlanId', b::text), 'test/pr-a.png');
    raise exception 'A path from a different plan was accepted';
  exception when sqlstate 'PC001' then null;
  end;
  begin  -- 존재하지 않는 도면
    insert into public.shared_projects (code_hash, layout, catalog_image_path)
    values (md5(random()::text) || md5(random()::text),
            jsonb_build_object('name', 't', 'catalogPlanId', gen_random_uuid()::text), 'test/pr-a.png');
    raise exception 'An unknown plan was accepted';
  exception when sqlstate 'PC001' then null;
  end;
  begin  -- Storage 객체가 없는 경로
    insert into public.shared_projects (code_hash, layout, catalog_image_path)
    values (md5(random()::text) || md5(random()::text),
            jsonb_build_object('name', 't', 'catalogPlanId', e::text), 'test/pr-noobj.png');
    raise exception 'A path without a storage object was accepted';
  exception when sqlstate 'PC001' then null;
  end;
  begin  -- 비공개 업로드와 카탈로그 참조는 함께 가질 수 없다
    insert into public.shared_projects (code_hash, layout, image_path, catalog_image_path)
    values (md5(random()::text) || md5(random()::text),
            jsonb_build_object('name', 't', 'catalogPlanId', a::text), 'test/private-x', 'test/pr-a.png');
    raise exception 'Both image sources were accepted';
  exception when check_violation then null;
  end;
  begin  -- 경로 형식(트리거가 먼저 PC001로 거절하고, 어느 쪽이든 행이 생기지 않는다)
    insert into public.shared_projects (code_hash, layout, catalog_image_path)
    values (md5(random()::text) || md5(random()::text), jsonb_build_object('name', 't'), '../a.png');
    raise exception 'A malformed catalog path was accepted';
  exception when sqlstate 'PC001' or check_violation then null;
  end;
  if exists (select 1 from public.shared_projects where layout ->> 'name' = 't') then
    raise exception 'A rejected reference left a row';
  end if;

  -- 3) 같은 카탈로그 이미지를 비공개 업로드 없이 두 프로젝트가 참조한다. 기존 비공개 행은 그대로 쓸 수 있다.
  insert into public.shared_projects (code_hash, layout, catalog_image_path)
  values (md5(random()::text) || md5(random()::text), jsonb_build_object('name', 'one', 'catalogPlanId', a::text), 'test/pr-a.png')
  returning id into p1;
  insert into public.shared_projects (code_hash, layout, catalog_image_path)
  values (md5(random()::text) || md5(random()::text), jsonb_build_object('name', 'two', 'catalogPlanId', a::text), 'test/pr-a.png')
  returning id into p2;
  insert into public.shared_projects (code_hash, layout, image_path)
  values (md5(random()::text) || md5(random()::text), jsonb_build_object('name', 'private'), 'test/private-1')
  returning id into p3;
  if (select count(*) from public.shared_projects where catalog_image_path = 'test/pr-a.png') <> 2
    or (select image_path from public.shared_projects where id = p1) is not null
    or public.is_project_referenced_catalog_image('test/pr-a.png') is not true
    or public.is_project_referenced_catalog_image('test/pr-b.png') is not false then
    raise exception 'Shared references were not stored as expected';
  end if;

  -- 4) 오래된 참조로의 갱신은 실패하고 행(버전 포함)은 그대로다
  select version into v from public.shared_projects where id = p3;
  begin
    update public.shared_projects
    set catalog_image_path = 'test/pr-a.png', image_path = null,
        layout = jsonb_build_object('name', 'stale', 'catalogPlanId', b::text), version = version + 1
    where id = p3;
    raise exception 'A stale reference replaced a private image';
  exception when sqlstate 'PC001' then null;
  end;
  if (select (version, image_path, catalog_image_path, layout ->> 'name') from public.shared_projects where id = p3)
    is distinct from (v, 'test/private-1'::text, null::text, 'private'::text) then
    raise exception 'A rejected update changed the project';
  end if;

  -- 5) 단일 도면 삭제: 경로는 퇴역하지만 프로젝트 참조가 있으면 자동 삭제 후보에서 빠진다
  result := public.delete_floor_plan(a, nm, '주소');
  if (result ->> 'deleted_count')::int <> 1 or result -> 'orphan_paths' <> '[]'::jsonb then
    raise exception 'A project-referenced path was offered for deletion: %', result;
  end if;
  if not exists (select 1 from public.floor_plan_catalog_retired_images where image_path = 'test/pr-a.png') then
    raise exception 'The unlisted path was not retired';
  end if;
  if 'test/pr-a.png' = any(public.list_pending_catalog_file_cleanup(50, null))
    or public.catalog_image_cleanup_candidate('test/pr-a.png') then
    raise exception 'A referenced retired path was treated as a cleanup candidate';
  end if;
  -- 객체가 사라진 것처럼 보여도 프로젝트 참조가 있으면 완료로 기록하지 않는다
  delete from storage.objects where bucket_id = 'catalog-floor-plans' and name = 'test/pr-a.png';
  if public.record_catalog_file_cleanup(array['test/pr-a.png']) <> array['test/pr-a.png']
    or (select cleanup_completed_at from public.floor_plan_catalog_retired_images where image_path = 'test/pr-a.png') is not null then
    raise exception 'A referenced path was marked complete';
  end if;
  insert into storage.objects (bucket_id, name) values ('catalog-floor-plans', 'test/pr-a.png');

  -- 퇴역 후: 바뀌지 않은 참조의 자동 저장은 계속되고, 새 참조·다른 프로젝트로의 이전은 거절된다
  update public.shared_projects
  set layout = jsonb_build_object('name', 'one saved', 'catalogPlanId', a::text), version = version + 1
  where id = p1;
  begin
    insert into public.shared_projects (code_hash, layout, catalog_image_path)
    values (md5(random()::text) || md5(random()::text),
            jsonb_build_object('name', 'late', 'catalogPlanId', a::text), 'test/pr-a.png');
    raise exception 'A retired path was newly referenced';
  exception when sqlstate 'PC001' then null;
  end;
  begin
    update public.shared_projects
    set catalog_image_path = 'test/pr-a.png', image_path = null,
        layout = jsonb_build_object('name', 'late', 'catalogPlanId', a::text)
    where id = p3;
    raise exception 'A retired path was attached to a private project';
  exception when sqlstate 'PC001' then null;
  end;

  -- 하나를 놓아도 다른 참조가 있으면 후보가 아니고, 마지막을 놓으면 후보가 된다
  delete from public.shared_projects where id = p1;
  if public.catalog_image_cleanup_candidate('test/pr-a.png')
    or public.catalog_image_cleanup_candidate('test/pr-b.png') then
    raise exception 'Releasing one of two references made the path a candidate';
  end if;
  update public.shared_projects set catalog_image_path = null where id = p2;
  if not public.catalog_image_cleanup_candidate('test/pr-a.png')
    or not ('test/pr-a.png' = any(public.list_pending_catalog_file_cleanup(50, null))) then
    raise exception 'The last released retired path was not a cleanup candidate';
  end if;
  -- 객체가 남아 있으면 완료가 아니고, Storage API가 지운 뒤(픽스처로 흉내)에는 완료 표식을 남긴다
  if public.record_catalog_file_cleanup(array['test/pr-a.png']) <> array['test/pr-a.png'] then
    raise exception 'A path with a storage object was marked complete';
  end if;
  delete from storage.objects where bucket_id = 'catalog-floor-plans' and name = 'test/pr-a.png';
  -- 기록(VOLATILE)은 별도 문장으로 실행해 뒤의 후보 확인(STABLE)이 기록 결과를 보게 한다.
  remaining := public.record_catalog_file_cleanup(array['test/pr-a.png']);
  if cardinality(remaining) <> 0
    or public.catalog_image_cleanup_candidate('test/pr-a.png') then
    raise exception 'Cleanup completion was not recorded';
  end if;
  if public.catalog_image_cleanup_candidate('test/never-retired.png') then
    raise exception 'A never-retired path was a candidate';
  end if;

  -- 6) 단지 전체 삭제: 참조되는 경로는 퇴역만 하고 참조되지 않는 경로만 삭제 후보다
  insert into public.shared_projects (code_hash, layout, catalog_image_path)
  values (md5(random()::text) || md5(random()::text), jsonb_build_object('name', 'c', 'catalogPlanId', c::text), 'test/pr-c.png')
  returning id into p4;
  result := public.delete_floor_plan_complex(c, nm || ' 단독', '주소');
  if (result ->> 'deleted_count')::int <> 2 or result -> 'orphan_paths' <> '["test/pr-f.png"]'::jsonb then
    raise exception 'Complex deletion offered a referenced path: %', result;
  end if;
  if (select count(*) from public.floor_plan_catalog_retired_images where image_path in ('test/pr-c.png', 'test/pr-f.png')) <> 2
    or public.catalog_image_cleanup_candidate('test/pr-c.png') then
    raise exception 'Complex deletion did not retire both paths';
  end if;
  delete from public.shared_projects where id = p4;
  if not public.catalog_image_cleanup_candidate('test/pr-c.png') then
    raise exception 'The last project deletion did not release the retired path';
  end if;

  -- 7) 새 이미지 버전은 다른 경로다. 옛 경로는 퇴역하지만 기존 프로젝트의 참조는 바뀌지 않는다
  insert into public.shared_projects (code_hash, layout, catalog_image_path)
  values (md5(random()::text) || md5(random()::text), jsonb_build_object('name', 'd', 'catalogPlanId', d::text), 'test/pr-d-v1.png')
  returning id into p4;
  insert into storage.objects (bucket_id, name) values ('catalog-floor-plans', 'test/pr-d-v2.png');
  update public.floor_plan_catalog set image_path = 'test/pr-d-v2.png' where id = d;
  if not exists (select 1 from public.floor_plan_catalog_retired_images where image_path = 'test/pr-d-v1.png')
    or (select catalog_image_path from public.shared_projects where id = p4) <> 'test/pr-d-v1.png'
    or public.catalog_image_cleanup_candidate('test/pr-d-v1.png') then
    raise exception 'A new image version did not retire only the old path';
  end if;
  begin  -- 옛 버전 경로로의 새 참조는 거절
    insert into public.shared_projects (code_hash, layout, catalog_image_path)
    values (md5(random()::text) || md5(random()::text),
            jsonb_build_object('name', 'old', 'catalogPlanId', d::text), 'test/pr-d-v1.png');
    raise exception 'The previous image version was newly referenced';
  exception when sqlstate 'PC001' then null;
  end;
  insert into public.shared_projects (code_hash, layout, catalog_image_path)
  values (md5(random()::text) || md5(random()::text), jsonb_build_object('name', 'new', 'catalogPlanId', d::text), 'test/pr-d-v2.png');
  begin  -- 퇴역된 경로를 도면의 이미지로 되돌릴 수 없다
    update public.floor_plan_catalog set image_path = 'test/pr-d-v1.png' where id = d;
    raise exception 'A retired path was reassigned to a plan';
  exception when sqlstate 'P0003' then null;
  end;
  if (select image_path from public.floor_plan_catalog where id = d) <> 'test/pr-d-v2.png' then
    raise exception 'A rejected image update changed the plan';
  end if;
end;
$$;

rollback;
