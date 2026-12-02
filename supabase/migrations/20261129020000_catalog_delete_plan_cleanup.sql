-- 1) 퇴역 경로의 Storage 정리 완료 표식. NULL이면 정리 대기다(이전 마이그레이션에서 퇴역된 경로 포함).
alter table public.floor_plan_catalog_retired_images add column cleanup_completed_at timestamptz;

-- 2) 도면 한 장 삭제: Edge Function이 운영자 JWT를 확인한 뒤 service_role로만 호출한다.
-- 옛 이름/주소는 저장된 값과 정확히 비교한다. 지정한 도면 하나만 지우고, 더 이상 참조되지 않는 경로만 퇴역시킨다.
-- 결과 형식은 delete_floor_plan_complex와 같다. 실제 파일 삭제는 Storage API가 맡는다.
create function public.delete_floor_plan(plan_id uuid, old_name text, old_address text)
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

  -- 삽입과 직렬화해 새로 참조된 경로를 고아로 오판하지 않는다.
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
    orphan_paths := array[removed_path];
    insert into public.floor_plan_catalog_retired_images (image_path)
    values (removed_path)
    on conflict (image_path) do nothing;
  end if;

  return jsonb_build_object('deleted_count', 1, 'orphan_paths', to_jsonb(orphan_paths));
end;
$$;

revoke all on function public.delete_floor_plan(uuid, text, text) from public, anon, authenticated;
grant execute on function public.delete_floor_plan(uuid, text, text) to service_role;

-- 3) 정리 대기 경로 조회. 아직 완료 표식이 없고 어떤 도면도 참조하지 않는 퇴역 경로를 경로순으로 돌려준다.
-- after_path보다 큰 경로만 반환해 멈춰 있는 항목 때문에 뒤쪽 항목이 굶지 않게 한다. 한 번에 최대 50개.
create function public.list_pending_catalog_file_cleanup(batch_limit integer default 20, after_path text default null)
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
    order by retired.image_path
    limit greatest(1, least(coalesce(batch_limit, 20), 50))
  ) as pending;
$$;

revoke all on function public.list_pending_catalog_file_cleanup(integer, text) from public, anon, authenticated;
grant execute on function public.list_pending_catalog_file_cleanup(integer, text) to service_role;

-- 4) 정리 확인 기록. Storage 메타데이터(storage.objects)에 객체가 없고 참조도 없는 퇴역 경로에만 완료 표식을 남긴다.
-- storage.objects는 읽기만 한다. 아직 남은(또는 확인되지 않은) 경로를 돌려준다.
create function public.record_catalog_file_cleanup(paths text[])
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

revoke all on function public.record_catalog_file_cleanup(text[]) from public, anon, authenticated;
grant execute on function public.record_catalog_file_cleanup(text[]) to service_role;

-- 5) 퇴역 경로로의 업로드 차단. 기존 permissive 정책은 그대로 두고, 카탈로그 버킷에만 제한 정책을 더한다.
-- 정책 평가를 위한 최소 helper: 퇴역 여부(boolean)만 알려 주며 목록은 노출하지 않는다.
create function public.is_retired_catalog_image(image_name text)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select exists (
    select 1 from public.floor_plan_catalog_retired_images as retired
    where retired.image_path = image_name
  );
$$;

revoke all on function public.is_retired_catalog_image(text) from public, anon, authenticated;
grant execute on function public.is_retired_catalog_image(text) to authenticated, service_role;

create policy "Retired catalog image paths cannot be uploaded"
  on storage.objects as restrictive for insert to authenticated
  with check (
    bucket_id <> 'catalog-floor-plans'
    or not public.is_retired_catalog_image(name)
  );
