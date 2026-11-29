-- 1) 주소 선택. 기존 행의 주소 값은 바꾸지 않는다(공백 포함 그대로). 신규 입력의 정규화는 트리거와 클라이언트가 맡는다.
alter table public.floor_plan_catalog drop constraint if exists floor_plan_catalog_address_check;
alter table public.floor_plan_catalog alter column address drop not null;
alter table public.floor_plan_catalog add constraint floor_plan_catalog_address_check
  check (address is null or char_length(btrim(address)) between 1 and 200);

-- 2) 원래 UNIQUE(complex_name, address, exclusive_area_m2, plan_type)만 제거한다.
-- 열 집합으로 찾고 정확히 하나일 때만 지운다. 다른 unique 제약은 건드리지 않는다.
do $$
declare
  found_names text[];
begin
  select coalesce(array_agg(con.conname::text), '{}') into found_names
  from pg_constraint as con
  where con.conrelid = 'public.floor_plan_catalog'::regclass
    and con.contype = 'u'
    and (
      select array_agg(att.attname::text order by att.attname::text)
      from pg_attribute as att
      where att.attrelid = con.conrelid and att.attnum = any(con.conkey)
    ) = array['address', 'complex_name', 'exclusive_area_m2', 'plan_type'];
  if cardinality(found_names) <> 1 then
    raise exception 'Expected exactly one original identity constraint, found %', cardinality(found_names);
  end if;
  execute format('alter table public.floor_plan_catalog drop constraint %I', found_names[1]);
end;
$$;

-- 3) 이름+주소(NULL 포함) 정체성. NULL 주소는 ''으로 비교한다.
-- 기존 값은 정규화하지 않으므로 공백이 다른 기존 행과 충돌하지 않는다(원래 제약과 같은 구분).
create unique index floor_plan_catalog_identity_key on public.floor_plan_catalog (
  complex_name, (coalesce(address, '')), exclusive_area_m2, plan_type
);

-- 4) 삭제로 더 이상 참조되지 않게 된 이미지 경로. Storage 제거가 끝나기 전후 모두 재사용을 막는다.
-- API 역할은 접근할 수 없고, RPC(security definer)와 트리거만 읽고 쓴다.
create table public.floor_plan_catalog_retired_images (
  image_path text primary key check (
    image_path ~ '^([A-Za-z0-9_-]+/)*[A-Za-z0-9_-]+[.](png|jpg|jpeg|webp|gif)$'
  ),
  retired_at timestamptz not null default now()
);
alter table public.floor_plan_catalog_retired_images enable row level security;
revoke all on public.floor_plan_catalog_retired_images from public, anon, authenticated;

-- 5) 신규 insert 가드. security definer라서 authenticated 운영자가 테이블 권한 없이도 insert할 수 있다.
-- 신규 도면은 실측 너비가 필수이고, 퇴역된 이미지 경로는 다시 쓸 수 없다. UPDATE에는 적용하지 않는다.
create function public.guard_floor_plan_catalog_insert()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  new.address := nullif(pg_catalog.btrim(new.address), '');
  if new.real_width_mm is null then
    raise exception 'real_width_mm is required for new floor plans' using errcode = '23502', column = 'real_width_mm';
  end if;
  if exists (
    select 1 from public.floor_plan_catalog_retired_images as retired
    where retired.image_path = new.image_path
  ) then
    raise exception 'image path was retired by a deletion' using errcode = 'P0003', column = 'image_path';
  end if;
  return new;
end;
$$;

create trigger floor_plan_catalog_insert_guard
  before insert on public.floor_plan_catalog
  for each row execute function public.guard_floor_plan_catalog_insert();

-- 6) 검색: 주소가 NULL이어도 단지명으로 찾는다.
create or replace function public.search_floor_plan_catalog(term text)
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
      pg_catalog.regexp_replace(
        pg_catalog.lower(plan.complex_name || ' ' || coalesce(plan.address, '')), '[[:space:]]+', '', 'g'
      ),
      query.value
    ) > 0
  order by plan.complex_name, plan.address nulls first, plan.exclusive_area_m2, plan.plan_type, plan.id
  limit 31;
$$;

-- 7) 단지 수정. 옛 이름/주소는 저장된 값과 정확히 비교한다(공백 포함). 새 입력만 정규화한다.
create or replace function public.update_floor_plan_complex(
  anchor_id uuid,
  old_name text,
  old_address text,
  new_name text,
  new_address text
)
returns integer
language plpgsql
security definer
set search_path = ''
as $$
declare
  current_name text;
  current_address text;
  updated_count integer;
begin
  if (select auth.jwt() -> 'app_metadata' -> 'catalog_operator') is distinct from 'true'::jsonb then
    raise insufficient_privilege;
  end if;

  new_name := pg_catalog.btrim(new_name);
  new_address := nullif(pg_catalog.btrim(new_address), '');
  old_address := nullif(old_address, '');
  if anchor_id is null or old_name is null
    or new_name is null or pg_catalog.char_length(new_name) not between 1 and 120
    or (new_address is not null and pg_catalog.char_length(new_address) > 200) then
    raise invalid_parameter_value;
  end if;

  -- Serialize catalog writes while checking whether the source and destination exist.
  lock table public.floor_plan_catalog in share row exclusive mode;

  select plan.complex_name, plan.address into current_name, current_address
  from public.floor_plan_catalog as plan where plan.id = anchor_id;
  if not found then raise no_data_found; end if;

  if (current_name, current_address) is not distinct from (new_name, new_address) and (
    (old_name, old_address) is not distinct from (new_name, new_address) or not exists (
      select 1 from public.floor_plan_catalog as plan
      where (plan.complex_name, plan.address) is not distinct from (old_name, old_address)
    )
  ) then
    select count(*) into updated_count from public.floor_plan_catalog as plan
    where (plan.complex_name, plan.address) is not distinct from (new_name, new_address);
    return updated_count;
  end if;

  if (current_name, current_address) is distinct from (old_name, old_address) then
    raise no_data_found;
  end if;

  if exists (
    select 1 from public.floor_plan_catalog as plan
    where (plan.complex_name, plan.address) is not distinct from (new_name, new_address)
  ) then
    raise unique_violation;
  end if;

  update public.floor_plan_catalog as plan
  set complex_name = new_name, address = new_address
  where (plan.complex_name, plan.address) is not distinct from (old_name, old_address);
  get diagnostics updated_count = row_count;
  return updated_count;
end;
$$;

revoke all on function public.update_floor_plan_complex(uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.update_floor_plan_complex(uuid, text, text, text, text) to authenticated;

-- 8) 단지 삭제: Edge Function이 운영자 JWT를 확인한 뒤 service_role로만 호출한다.
-- 옛 이름/주소는 정확히 비교한다. 더 이상 참조되지 않는 경로는 같은 트랜잭션에서 퇴역 목록에 기록한 뒤 돌려준다.
-- 실제 파일 삭제는 Storage API가 맡는다(SQL로 storage.objects를 건드리지 않는다).
create function public.delete_floor_plan_complex(anchor_id uuid, old_name text, old_address text)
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

  select coalesce(array_agg(path), '{}') into orphan_paths
  from unnest(removed_paths) as path
  where not exists (
    select 1 from public.floor_plan_catalog as plan where plan.image_path = path
  );

  -- 행 삭제와 같은 트랜잭션에서 퇴역시킨다. 이후 insert 가드가 같은 경로를 거부한다.
  insert into public.floor_plan_catalog_retired_images (image_path)
  select path from unnest(orphan_paths) as path
  on conflict (image_path) do nothing;

  return jsonb_build_object('deleted_count', deleted_count, 'orphan_paths', to_jsonb(orphan_paths));
end;
$$;

revoke all on function public.delete_floor_plan_complex(uuid, text, text) from public, anon, authenticated;
grant execute on function public.delete_floor_plan_complex(uuid, text, text) to service_role;
