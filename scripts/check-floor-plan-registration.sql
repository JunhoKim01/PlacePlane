-- Run after applying both catalog migrations. All fixtures roll back.
begin;

do $$
declare
  operator_id uuid := gen_random_uuid();
  plan_id uuid := gen_random_uuid();
  image_name text := 'admin/' || plan_id || '.png';
  spare_name text := 'admin/' || gen_random_uuid() || '.png';
begin
  if has_table_privilege('anon', 'public.floor_plan_catalog', 'INSERT,UPDATE,DELETE')
    or has_table_privilege('authenticated', 'public.floor_plan_catalog', 'UPDATE,DELETE') then
    raise exception 'Registration must not grant catalog editing or anonymous inserts';
  end if;

  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', operator_id, 'user_metadata', jsonb_build_object('catalog_operator', true)
  )::text, true);
  set local role authenticated;
  begin
    insert into storage.objects (bucket_id, name, owner_id)
    values ('catalog-floor-plans', image_name, operator_id::text);
    raise exception 'A user-controlled metadata claim allowed upload';
  exception when insufficient_privilege then
    null;
  end;

  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', operator_id, 'app_metadata', jsonb_build_object('catalog_operator', true)
  )::text, true);
  begin
    insert into public.floor_plan_catalog (id, complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
    values (plan_id, '검증 단지', plan_id::text, '84A', 84.35, image_name, 6000);
    raise exception 'The operator registered a missing image';
  exception when insufficient_privilege then
    null;
  end;
  insert into storage.objects (bucket_id, name, owner_id) values
    ('catalog-floor-plans', image_name, operator_id::text),
    ('catalog-floor-plans', spare_name, operator_id::text);

  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', gen_random_uuid(), 'app_metadata', jsonb_build_object('catalog_operator', true)
  )::text, true);
  begin
    insert into public.floor_plan_catalog (id, complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
    values (plan_id, '검증 단지', plan_id::text, '84A', 84.35, image_name, 6000);
    raise exception 'An operator registered another operator''s image';
  exception when insufficient_privilege then
    null;
  end;
  perform set_config('request.jwt.claims', jsonb_build_object(
    'sub', operator_id, 'app_metadata', jsonb_build_object('catalog_operator', true)
  )::text, true);
  begin
    insert into public.floor_plan_catalog (id, complex_name, address, plan_type, exclusive_area_m2, image_path)
    values (plan_id, '검증 단지', plan_id::text, '84A', 84.35, image_name);
    raise exception 'A plan without a measured width was registered';
  exception when not_null_violation then
    null;
  end;
  insert into public.floor_plan_catalog (id, complex_name, address, plan_type, exclusive_area_m2, image_path, real_width_mm)
  values (plan_id, '검증 단지', plan_id::text, '84A', 84.35, image_name, 6000);

  if exists (
    select 1 from pg_trigger
    where tgrelid = 'storage.objects'::regclass
      and tgfoid = to_regprocedure('storage.protect_delete()')
      and tgenabled <> 'D'
  ) then
    raise notice 'Storage blocks direct SQL deletes. Verify object removal through the Storage API.';
  else
    delete from storage.objects where bucket_id = 'catalog-floor-plans' and name = spare_name;
    if not found then raise exception 'An unused operator image could not be removed'; end if;
    delete from storage.objects where bucket_id = 'catalog-floor-plans' and name = image_name;
    if found then raise exception 'A registered image could be removed'; end if;
  end if;

  reset role;
  set local role anon;
  if not exists (select 1 from public.floor_plan_catalog where id = plan_id) then
    raise exception 'A registered plan was not visible to anonymous readers';
  end if;
end;
$$;

rollback;
