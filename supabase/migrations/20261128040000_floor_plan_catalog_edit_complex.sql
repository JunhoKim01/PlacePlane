create function public.update_floor_plan_complex(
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
  new_address := pg_catalog.btrim(new_address);
  if anchor_id is null or old_name is null or old_address is null
    or new_name is null or pg_catalog.char_length(new_name) not between 1 and 120
    or new_address is null or pg_catalog.char_length(new_address) not between 1 and 200 then
    raise invalid_parameter_value;
  end if;

  -- Serialize catalog writes while checking whether the source and destination exist.
  lock table public.floor_plan_catalog in share row exclusive mode;

  select plan.complex_name, plan.address into current_name, current_address
  from public.floor_plan_catalog as plan where plan.id = anchor_id;
  if not found then raise no_data_found; end if;

  if (current_name, current_address) = (new_name, new_address) and (
    (old_name, old_address) = (new_name, new_address) or not exists (
      select 1 from public.floor_plan_catalog as plan
      where (plan.complex_name, plan.address) = (old_name, old_address)
    )
  ) then
    select count(*) into updated_count from public.floor_plan_catalog as plan
    where (plan.complex_name, plan.address) = (new_name, new_address);
    return updated_count;
  end if;

  if (current_name, current_address) <> (old_name, old_address) then
    raise no_data_found;
  end if;

  if exists (
    select 1 from public.floor_plan_catalog as plan
    where (plan.complex_name, plan.address) = (new_name, new_address)
  ) then
    raise unique_violation;
  end if;

  update public.floor_plan_catalog as plan
  set complex_name = new_name, address = new_address
  where (plan.complex_name, plan.address) = (old_name, old_address);
  get diagnostics updated_count = row_count;
  return updated_count;
end;
$$;

revoke all on function public.update_floor_plan_complex(uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.update_floor_plan_complex(uuid, text, text, text, text) to authenticated;
