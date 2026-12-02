-- 등록 도면(카탈로그)의 공개 이미지 버전 하나를 여러 공유 프로젝트가 참조한다.
-- 적용 순서: 20261129000000(image_path NULL 허용)이 먼저 적용되어야 한다. 아래 1)은 같은 변경을 반복해 순서가 뒤바뀌어도 안전하다.
-- 카탈로그 이미지 경로(catalog-floor-plans 버킷)는 불변 버전이다. 새 버전은 다른 경로로 올린다.

-- 1) 프로젝트 도면 출처. 비공개 업로드(image_path)와 카탈로그 참조(catalog_image_path)는 동시에 가질 수 없다.
-- 기존 행과 비공개 업로드는 그대로 둔다.
alter table public.shared_projects alter column image_path drop not null;
alter table public.shared_projects add column catalog_image_path text check (
  catalog_image_path ~ '^([A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+[.](png|jpg|jpeg|webp|gif)$'
);
alter table public.shared_projects add constraint shared_projects_one_image_source
  check (image_path is null or catalog_image_path is null);
-- 삭제 RPC, 정리 목록, 저장소 정책이 경로로 역조회한다. 값이 있는 행만 담는다.
create index shared_projects_catalog_image_path_idx on public.shared_projects (catalog_image_path)
  where catalog_image_path is not null;

-- 2) 새 참조 검증. 서비스 역할(Edge Function)만 이 테이블에 쓸 수 있고, 트리거는 그 위에 한 번 더 막는다.
-- 새 참조(INSERT 또는 경로 변경)만 검증한다. 바뀌지 않은 참조는 퇴역된 경로여도 자동 저장을 계속 허용한다.
-- 카탈로그를 SHARE 모드로 잠가 삭제 RPC(SHARE ROW EXCLUSIVE)·카탈로그 쓰기와 직렬화한다. 참조 추가끼리는 동시에 진행된다.
-- 실패 코드 PC001: 게시 중인 도면의 현재 이미지가 아니거나 Storage 객체가 없다.
create function public.guard_shared_project_catalog_image()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  claimed text;
  plan_id uuid;
begin
  -- 참조를 놓는 쪽(삭제, 또는 NULL로 바꾸는 갱신)도 카탈로그 삭제 RPC와 직렬화한다.
  -- 반환값 OLD로 삭제를 그대로 진행하고, 이 트리거는 검증하지 않는다.
  if tg_op = 'DELETE' then
    if old.catalog_image_path is not null then
      lock table public.floor_plan_catalog in share mode;
    end if;
    return old;
  end if;
  if new.catalog_image_path is null then
    if tg_op = 'UPDATE' and old.catalog_image_path is not null then
      lock table public.floor_plan_catalog in share mode;
    end if;
    return new;
  end if;
  if tg_op = 'UPDATE' and old.catalog_image_path is not distinct from new.catalog_image_path then
    return new;
  end if;
  if pg_catalog.current_setting('role', true) in ('anon', 'authenticated') then
    raise insufficient_privilege;
  end if;

  lock table public.floor_plan_catalog in share mode;

  claimed := new.layout ->> 'catalogPlanId';
  if claimed ~* '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$' then
    plan_id := claimed::uuid;
  end if;

  if plan_id is null
    or not exists (
      select 1 from public.floor_plan_catalog as plan
      where plan.id = plan_id and plan.image_path = new.catalog_image_path
    )
    or exists (
      select 1 from public.floor_plan_catalog_retired_images as retired
      where retired.image_path = new.catalog_image_path
    )
    or not exists (
      select 1 from storage.objects as stored
      where stored.bucket_id = 'catalog-floor-plans' and stored.name = new.catalog_image_path
    ) then
    raise exception 'catalog image reference is unavailable' using errcode = 'PC001';
  end if;
  return new;
end;
$$;

revoke all on function public.guard_shared_project_catalog_image() from public, anon, authenticated;

create trigger shared_projects_catalog_image_guard
  before insert or update of catalog_image_path or delete on public.shared_projects
  for each row execute function public.guard_shared_project_catalog_image();

-- 3) 카탈로그 행의 image_path를 특권 경로로 바꾸는 경우: 새 경로는 퇴역된 경로일 수 없고,
-- 더 이상 어떤 도면도 쓰지 않는 옛 경로는 퇴역시킨다. 기존 프로젝트의 참조는 바꾸지 않는다.
create function public.guard_floor_plan_catalog_image_update()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if exists (
    select 1 from public.floor_plan_catalog_retired_images as retired
    where retired.image_path = new.image_path
  ) then
    raise exception 'image path was retired by a deletion' using errcode = 'P0003', column = 'image_path';
  end if;
  return new;
end;
$$;

create trigger floor_plan_catalog_image_update_guard
  before update of image_path on public.floor_plan_catalog
  for each row
  when (old.image_path is distinct from new.image_path)
  execute function public.guard_floor_plan_catalog_image_update();

create function public.retire_replaced_catalog_image()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if not exists (
    select 1 from public.floor_plan_catalog as plan where plan.image_path = old.image_path
  ) then
    insert into public.floor_plan_catalog_retired_images (image_path)
    values (old.image_path)
    on conflict (image_path) do nothing;
  end if;
  return null;
end;
$$;

create trigger floor_plan_catalog_image_update_retire
  after update of image_path on public.floor_plan_catalog
  for each row
  when (old.image_path is distinct from new.image_path)
  execute function public.retire_replaced_catalog_image();

revoke all on function public.guard_floor_plan_catalog_image_update() from public, anon, authenticated;
revoke all on function public.retire_replaced_catalog_image() from public, anon, authenticated;

-- 4) 카탈로그 삭제 RPC. 경로 퇴역은 이전과 같이 같은 트랜잭션에서 하되,
-- Storage 자동 삭제 후보(orphan_paths)에는 카탈로그와 프로젝트 어디에서도 참조되지 않는 경로만 돌려준다.
-- 옛 catalog-delete 함수가 배포된 상태에서도 프로젝트가 참조하는 파일은 지워지지 않는다.
create or replace function public.delete_floor_plan(plan_id uuid, old_name text, old_address text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_name text;
  current_address text;
  removed_path text;
  orphan_paths text[] := '{}';
begin
  old_address := nullif(old_address, '');
  if plan_id is null or old_name is null then
    raise invalid_parameter_value;
  end if;

  -- 삽입·프로젝트 참조 추가와 직렬화해 새로 참조된 경로를 고아로 오판하지 않는다.
  lock table public.floor_plan_catalog in share row exclusive mode;

  select plan.complex_name, plan.address into current_name, current_address
  from public.floor_plan_catalog as plan where plan.id = plan_id;
  if not found
    or (current_name, current_address) is distinct from (old_name, old_address) then
    raise no_data_found;
  end if;

  delete from public.floor_plan_catalog as plan where plan.id = plan_id
  returning plan.image_path into removed_path;

  if not exists (
    select 1 from public.floor_plan_catalog as plan where plan.image_path = removed_path
  ) then
    -- 프로젝트가 참조해도 경로는 퇴역한다(새 참조·재등록 차단). 파일은 참조가 없을 때만 삭제 후보다.
    insert into public.floor_plan_catalog_retired_images (image_path)
    values (removed_path)
    on conflict (image_path) do nothing;
    if not exists (
      select 1 from public.shared_projects as project where project.catalog_image_path = removed_path
    ) then
      orphan_paths := array[removed_path];
    end if;
  end if;

  return jsonb_build_object('deleted_count', 1, 'orphan_paths', to_jsonb(orphan_paths));
end;
$$;

create or replace function public.delete_floor_plan_complex(anchor_id uuid, old_name text, old_address text)
returns jsonb
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_name text;
  current_address text;
  deleted_count integer;
  removed_paths text[];
  retired_paths text[];
  orphan_paths text[];
begin
  old_address := nullif(old_address, '');
  if anchor_id is null or old_name is null then
    raise invalid_parameter_value;
  end if;

  lock table public.floor_plan_catalog in share row exclusive mode;

  select plan.complex_name, plan.address into current_name, current_address
  from public.floor_plan_catalog as plan where plan.id = anchor_id;
  if not found
    or (current_name, current_address) is distinct from (old_name, old_address) then
    raise no_data_found;
  end if;

  with removed as (
    delete from public.floor_plan_catalog as plan
    where (plan.complex_name, plan.address) is not distinct from (old_name, old_address)
    returning plan.image_path
  )
  select count(*), coalesce(array_agg(distinct removed.image_path), '{}')
  into deleted_count, removed_paths from removed;

  select coalesce(array_agg(path), '{}') into retired_paths
  from unnest(removed_paths) as path
  where not exists (
    select 1 from public.floor_plan_catalog as plan where plan.image_path = path
  );

  insert into public.floor_plan_catalog_retired_images (image_path)
  select path from unnest(retired_paths) as path
  on conflict (image_path) do nothing;

  select coalesce(array_agg(path), '{}') into orphan_paths
  from unnest(retired_paths) as path
  where not exists (
    select 1 from public.shared_projects as project where project.catalog_image_path = path
  );

  return jsonb_build_object('deleted_count', deleted_count, 'orphan_paths', to_jsonb(orphan_paths));
end;
$$;

-- 5) 정리 대기 목록과 완료 기록도 카탈로그·프로젝트 참조가 없는 경로만 다룬다.
create or replace function public.list_pending_catalog_file_cleanup(batch_limit integer default 20, after_path text default null)
returns text[]
language sql
stable
security definer
set search_path = ''
as $$
  select coalesce(pg_catalog.array_agg(pending.image_path order by pending.image_path), '{}')
  from (
    select retired.image_path
    from public.floor_plan_catalog_retired_images as retired
    where retired.cleanup_completed_at is null
      and (after_path is null or retired.image_path > after_path)
      and not exists (
        select 1 from public.floor_plan_catalog as plan where plan.image_path = retired.image_path
      )
      and not exists (
        select 1 from public.shared_projects as project where project.catalog_image_path = retired.image_path
      )
    order by retired.image_path
    limit greatest(1, least(coalesce(batch_limit, 20), 50))
  ) as pending;
$$;

create or replace function public.record_catalog_file_cleanup(paths text[])
returns text[]
language plpgsql
security definer
set search_path = ''
as $$
begin
  if paths is null or pg_catalog.cardinality(paths) > 50 then
    raise invalid_parameter_value;
  end if;

  update public.floor_plan_catalog_retired_images as retired
  set cleanup_completed_at = pg_catalog.now()
  where retired.image_path = any(paths)
    and retired.cleanup_completed_at is null
    and not exists (
      select 1 from public.floor_plan_catalog as plan where plan.image_path = retired.image_path
    )
    and not exists (
      select 1 from public.shared_projects as project where project.catalog_image_path = retired.image_path
    )
    and not exists (
      select 1 from storage.objects as stored
      where stored.bucket_id = 'catalog-floor-plans' and stored.name = retired.image_path
    );

  return coalesce((
    select pg_catalog.array_agg(retired.image_path order by retired.image_path)
    from public.floor_plan_catalog_retired_images as retired
    where retired.image_path = any(paths) and retired.cleanup_completed_at is null
  ), '{}');
end;
$$;

-- 6) 프로젝트가 마지막 참조를 놓았을 때의 정리 후보 확인(서비스 전용).
-- 퇴역됐고 아직 정리 완료 표식이 없으며 카탈로그·프로젝트 참조가 모두 없을 때만 true다.
-- 실제 삭제는 Storage API가, 완료 확인은 record_catalog_file_cleanup이 맡는다. 실패하면 운영자 정리 대기열이 재시도한다.
create function public.catalog_image_cleanup_candidate(image_path text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.floor_plan_catalog_retired_images as retired
    where retired.image_path = catalog_image_cleanup_candidate.image_path
      and retired.cleanup_completed_at is null
      and not exists (
        select 1 from public.floor_plan_catalog as plan where plan.image_path = retired.image_path
      )
      and not exists (
        select 1 from public.shared_projects as project where project.catalog_image_path = retired.image_path
      )
  );
$$;

revoke all on function public.catalog_image_cleanup_candidate(text) from public, anon, authenticated;
grant execute on function public.catalog_image_cleanup_candidate(text) to service_role;

-- 7) 운영자 Storage 정책: 프로젝트가 참조하는 카탈로그 객체는 삭제·덮어쓰기·이름 변경을 할 수 없다.
-- 기존 정책은 그대로 두고 카탈로그 버킷에만 제한 정책을 더한다. 참조 여부(boolean)만 알려 주는 helper를 쓴다.
create function public.is_project_referenced_catalog_image(image_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.shared_projects as project where project.catalog_image_path = image_name
  );
$$;

revoke all on function public.is_project_referenced_catalog_image(text) from public, anon, authenticated;
grant execute on function public.is_project_referenced_catalog_image(text) to authenticated, service_role;

create policy "Project-referenced catalog images cannot be removed"
  on storage.objects as restrictive for delete to authenticated
  using (bucket_id <> 'catalog-floor-plans' or not public.is_project_referenced_catalog_image(name));

create policy "Project-referenced catalog images cannot be overwritten"
  on storage.objects as restrictive for update to authenticated
  using (bucket_id <> 'catalog-floor-plans' or not public.is_project_referenced_catalog_image(name))
  with check (bucket_id <> 'catalog-floor-plans' or not public.is_project_referenced_catalog_image(name));
