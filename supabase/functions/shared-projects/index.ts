import { createClient } from 'npm:@supabase/supabase-js@2.112.3';
import { createSharedProjectsHandler } from './handler.ts';
import type { ProjectStore, StoredProject, StoredRevision } from './handler.ts';

const bucket = 'shared-floor-plans';
const columns = 'id, layout, image_path, version, updated_at';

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

  return {
    async findByCodeHash(codeHash) {
      const { data, error } = await projects().select(columns).eq('code_hash', codeHash).maybeSingle<StoredProject>();
      if (error) throw error;
      return data;
    },
    async insert(row) {
      const { data, error } = await projects().insert(row).select('version, updated_at').single<StoredRevision>();
      if (error?.code === '23505') return null;
      if (error || !data) throw error ?? new Error('Created project missing');
      return data;
    },
    async update(id, expectedVersion, row) {
      const { data, error } = await projects().update(row).eq('id', id).eq('version', expectedVersion)
        .select('version, updated_at').maybeSingle<StoredRevision>();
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
  };
}

Deno.serve(createSharedProjectsHandler(createStore));
