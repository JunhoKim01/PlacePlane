import { createClient } from 'npm:@supabase/supabase-js@2.112.3';
import {
  isProjectLayout, isProjectVersion, MAX_IMAGE_BYTES, PROJECT_CODE, PROJECT_IMAGE_TYPES,
} from '../_shared/projectData.ts';
import type { ProjectLayout } from '../_shared/projectData.ts';

const bucket = 'shared-floor-plans';
const allowedOrigins = new Set([
  'https://junhokim01.github.io',
  'http://127.0.0.1:5173',
  'http://localhost:5173',
]);
const columns = 'id, layout, image_path, version, updated_at';
type Project = { id: string; layout: ProjectLayout; image_path: string; version: number; updated_at: string };

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function hash(code: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code))));
}

Deno.serve(async request => {
  const origin = request.headers.get('origin');
  const headers = new Headers({ 'Cache-Control': 'no-store', Vary: 'Origin' });
  const json = (data: object, status = 200) => Response.json(data, { status, headers });
  const fail = (status: number, error: string) => json({ error }, status);
  if (origin && !allowedOrigins.has(origin)) return fail(403, '허용되지 않은 접속 주소입니다.');
  if (origin) headers.set('Access-Control-Allow-Origin', origin);
  headers.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
  headers.set('Access-Control-Allow-Headers', 'apikey, content-type, x-project-code, x-project-version');
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(request.method)) return fail(405, '지원하지 않는 요청입니다.');

  try {
    const url = Deno.env.get('SUPABASE_URL');
    const secretKeys = JSON.parse(Deno.env.get('SUPABASE_SECRET_KEYS') ?? '{}');
    const serverKey = secretKeys.default ?? Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!url || !serverKey) return fail(503, '공유 프로젝트 서버가 연결되지 않았습니다.');
    const supabase = createClient(url, serverKey, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    const projects = supabase.from('shared_projects');
    const storage = supabase.storage.from(bucket);

    let current: Project | null = null;
    if (request.method !== 'POST') {
      const code = request.headers.get('x-project-code') ?? '';
      if (!PROJECT_CODE.test(code)) return fail(404, '공유 프로젝트를 찾을 수 없습니다.');
      const { data, error } = await projects.select(columns).eq('code_hash', await hash(code)).maybeSingle<Project>();
      if (error) throw error;
      if (!data) return fail(404, '공유 프로젝트를 찾을 수 없습니다.');
      current = data;
    }

    const removeImage = async (path: string) => {
      const { error } = await storage.remove([path]);
      if (error) console.error('공유 도면 파일 정리 실패', path);
    };
    const conflict = () => fail(409, '다른 사람이 먼저 저장하거나 삭제했어요. 최신 버전을 확인해주세요.');

    if (request.method === 'GET' && current) {
      if (new URL(request.url).searchParams.get('image') === '1') {
        const version = Number(request.headers.get('x-project-version'));
        if (!isProjectVersion(version)) return fail(400, '도면 버전이 올바르지 않습니다.');
        if (current.version !== version) return conflict();
        const { data: image, error } = await storage.download(current.image_path);
        if (error || !image) throw error ?? new Error('Floor plan image missing');
        headers.set('Content-Type', image.type);
        headers.set('X-Content-Type-Options', 'nosniff');
        return new Response(image, { headers });
      }
      return json({ layout: current.layout, version: current.version, updatedAt: current.updated_at });
    }

    if (current) {
      const version = Number(request.headers.get('x-project-version'));
      if (!isProjectVersion(version)) return fail(400, '저장 버전이 올바르지 않습니다.');
      if (current.version !== version) return conflict();
      if (request.method === 'DELETE') {
        const { data, error } = await projects.delete().eq('id', current.id).eq('version', version)
          .select('id').maybeSingle();
        if (error) throw error;
        if (!data) return conflict();
        await removeImage(current.image_path);
        return new Response(null, { status: 204, headers });
      }
    }

    if (Number(request.headers.get('content-length')) > MAX_IMAGE_BYTES + 1024 * 1024) {
      return fail(413, '도면은 20MB 이하로 올려주세요.');
    }

    let form: FormData;
    let layout: unknown;
    try {
      form = await request.formData();
      const value = form.get('layout');
      if (typeof value !== 'string' || value.length > 300_000) return fail(400, '배치 데이터가 올바르지 않습니다.');
      layout = JSON.parse(value);
    } catch {
      return fail(400, '저장 요청을 읽을 수 없습니다.');
    }
    if (!isProjectLayout(layout)) return fail(400, '프로젝트 이름, 도면 너비, 가구 데이터를 확인해주세요.');
    const image = form.get('image');
    if (!current && !image) return fail(400, '공유할 도면을 먼저 추가해주세요.');
    if (image !== null && (!(image instanceof File) || !PROJECT_IMAGE_TYPES.includes(image.type)
      || image.size === 0 || image.size > MAX_IMAGE_BYTES)) {
      return fail(400, '20MB 이하의 PNG, JPG, WebP, GIF 도면을 사용해주세요.');
    }

    const id = current?.id ?? crypto.randomUUID();
    let imagePath = current?.image_path ?? '';
    if (image instanceof File) {
      imagePath = `${id}/${crypto.randomUUID()}`;
      const { error } = await storage.upload(imagePath, image, { contentType: image.type, cacheControl: '0' });
      if (error) throw error;
    }

    if (!current) {
      const code = hex(crypto.getRandomValues(new Uint8Array(24)));
      const { data, error } = await projects.insert({
        id, code_hash: await hash(code), layout, image_path: imagePath,
      }).select('version, updated_at').single();
      if (error || !data) throw error ?? new Error('Created project missing');
      return json({ code, version: data.version, updatedAt: data.updated_at }, 201);
    }

    const { data, error } = await projects.update({
      layout, image_path: imagePath, version: current.version + 1, updated_at: new Date().toISOString(),
    }).eq('id', id).eq('version', current.version).select('version, updated_at').maybeSingle();
    if (error) throw error;
    if (!data) {
      if (imagePath !== current.image_path) await removeImage(imagePath);
      return conflict();
    }
    if (imagePath !== current.image_path) await removeImage(current.image_path);
    return json({ version: data.version, updatedAt: data.updated_at });
  } catch {
    return fail(502, '공유 프로젝트를 처리하지 못했습니다. 잠시 후 다시 시도해주세요.');
  }
});
