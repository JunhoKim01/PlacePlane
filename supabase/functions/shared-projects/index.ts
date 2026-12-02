import { createClient } from 'npm:@supabase/supabase-js@2.112.3';
import { CatalogImageUnavailableError, createSharedProjectsHandler } from './handler.ts';
import type { ProjectStore, StoredProject, StoredRevision } from './handler.ts';

const bucket = 'shared-floor-plans';
const catalogBucket = 'catalog-floor-plans';
const columns = 'id, layout, image_path, catalog_image_path, version, updated_at';
// guard_shared_project_catalog_image 트리거가 던지는 SQLSTATE.
const CATALOG_IMAGE_UNAVAILABLE = 'PC001';

function createStore(): ProjectStore | null {
  const url = Deno.env.get('SUPABASE_URL');
  const secretKeys = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}');
  const serverKey = secretKeys.default ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
  if (!url || !serverKey) return null;
  const supabase = createClient(url, serverKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
  const projects = () => supabase.from('shared_projects');
  const storage = supabase.storage.from(bucket);
  const catalogStorage = supabase.storage.from(catalogBucket);

  return {
    async findByCodeHash(codeHash) {
      const { data, error } = await projects().select(columns).eq('code_hash', codeHash).maybeSingle<StoredProject>();
      if (error) throw error;
      return data;
    },
    async insert(row) {
      const { data, error } = await projects().insert(row).select('version, updated_at').single<StoredRevision>();
      if (error?.code === '23505') return null;
      if (error?.code === CATALOG_IMAGE_UNAVAILABLE) throw new CatalogImageUnavailableError();
      if (error || !data) throw error ?? new Error('Created project missing');
      return data;
    },
    async update(id, expectedVersion, row) {
      const { data, error } = await projects().update(row).eq('id', id).eq('version', expectedVersion)
        .select('version, updated_at').maybeSingle<StoredRevision>();
      if (error?.code === CATALOG_IMAGE_UNAVAILABLE) throw new CatalogImageUnavailableError();
      if (error) throw error;
      return data;
    },
    async delete(id, expectedVersion) {
      const { data, error } = await projects().delete().eq('id', id).eq('version', expectedVersion)
        .select('id').maybeSingle();
      if (error) throw error;
      return Boolean(data);
    },
    async isImageReferenced(path) {
      const { data, error } = await projects().select('id').eq('image_path', path).limit(1);
      if (error) throw error;
      return (data ?? []).length > 0;
    },
    async uploadImage(path, image) {
      const { error } = await storage.upload(path, image, { contentType: image.type, cacheControl: '0' });
      if (error) throw error;
    },
    async downloadImage(path) {
      const { data, error } = await storage.download(path);
      if (error || !data) throw error ?? new Error('Floor plan image missing');
      return data;
    },
    async removeImage(path) {
      const { error } = await storage.remove([path]);
      if (error) throw error;
    },
    async downloadCatalogImage(path) {
      const { data, error } = await catalogStorage.download(path);
      if (error || !data) throw error ?? new Error('Catalog floor plan image missing');
      return data;
    },
    async isCatalogImageCleanupCandidate(path) {
      const { data, error } = await supabase.rpc('catalog_image_cleanup_candidate', { image_path: path });
      if (error) throw error;
      return data === true;
    },
    async removeCatalogImage(path) {
      const { error } = await catalogStorage.remove([path]);
      if (error) throw error;
    },
    async recordCatalogImageCleanup(path) {
      const { data, error } = await supabase.rpc('record_catalog_file_cleanup', { paths: [path] });
      if (error) throw error;
      return Array.isArray(data) && data.length === 0;
    },
  };
}

Deno.serve(createSharedProjectsHandler(createStore));
