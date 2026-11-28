grant insert on public.floor_plan_catalog to authenticated;

create policy "Catalog operators can upload their own images"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'catalog-floor-plans'
    and (select auth.jwt() -> 'app_metadata' -> 'catalog_operator') = 'true'::jsonb
    and (storage.foldername(name)) = array['admin']
  );

create policy "Catalog operators can see their own image objects"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'catalog-floor-plans'
    and (select auth.jwt() -> 'app_metadata' -> 'catalog_operator') = 'true'::jsonb
    and owner_id = (select auth.uid()::text)
  );

create policy "Catalog operators can register their own uploaded images"
  on public.floor_plan_catalog for insert to authenticated
  with check (
    (select auth.jwt() -> 'app_metadata' -> 'catalog_operator') = 'true'::jsonb
    and exists (
      select 1 from storage.objects as image
      where image.bucket_id = 'catalog-floor-plans'
        and image.name = floor_plan_catalog.image_path
        and image.owner_id = (select auth.uid()::text)
    )
  );

create policy "Catalog operators can remove their unused images"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'catalog-floor-plans'
    and (select auth.jwt() -> 'app_metadata' -> 'catalog_operator') = 'true'::jsonb
    and owner_id = (select auth.uid()::text)
    and not exists (
      select 1 from public.floor_plan_catalog as plan
      where plan.image_path = objects.name
    )
  );
