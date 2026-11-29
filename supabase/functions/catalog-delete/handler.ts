const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'no-store',
};
const bucket = 'catalog-floor-plans';
// DB의 image_path check와 같은 형식만 Storage 삭제 대상으로 인정한다.
const imagePath = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:png|jpg|jpeg|webp|gif)$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const rpcTimeoutMs = 10_000;
const storageTimeoutMs = 10_000;
const headTimeoutMs = 6_000;
const headConcurrency = 4;

export type CatalogDeleteConfig = { cleanupDeadlineMs: number };
export const defaultCatalogDeleteConfig: CatalogDeleteConfig = { cleanupDeadlineMs: 12_000 };

function respond(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers });
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function remainingMs(deadline: number): number {
  return deadline - Date.now();
}

// 404만 정리 완료로 본다. 400 등 다른 응답은 공개 URL이 남아 있을 수 있으므로 불확실하게 취급한다.
async function isPublicObjectGone(project: string, path: string, deadline: number): Promise<boolean> {
  const remaining = remainingMs(deadline);
  if (remaining <= 0) return false;
  try {
    const check = await fetch(`${project}/storage/v1/object/public/${bucket}/${path}`, {
      method: 'HEAD',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(Math.min(remaining, headTimeoutMs)),
    });
    return check.status === 404;
  } catch {
    return false;
  }
}

// 작은 묶음으로 병렬 확인하며, 전체 마감 시각을 넘기면 남은 경로는 확인하지 못한 것으로 본다.
async function verifyPublicObjectsGone(project: string, paths: string[], deadline: number): Promise<boolean> {
  for (let start = 0; start < paths.length; start += headConcurrency) {
    const batch = paths.slice(start, start + headConcurrency);
    const results = await Promise.all(batch.map(path => isPublicObjectGone(project, path, deadline)));
    if (results.includes(false)) return false;
  }
  return true;
}

async function removeOrphanFiles(project: string, serviceKey: string, paths: string[], deadline: number): Promise<boolean> {
  if (paths.length === 0) return true;
  if (!paths.every(path => imagePath.test(path))) return false;
  const remaining = remainingMs(deadline);
  if (remaining <= 0) return false;
  try {
    const removal = await fetch(`${project}/storage/v1/object/${bucket}`, {
      method: 'DELETE',
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: paths }),
      signal: AbortSignal.timeout(Math.min(remaining, storageTimeoutMs)),
      redirect: 'error',
    });
    if (!removal.ok) return false;
  } catch {
    return false;
  }
  return verifyPublicObjectsGone(project, paths, deadline);
}

export function handleCatalogDelete(request: Request): Promise<Response> {
  return runCatalogDelete(request, defaultCatalogDeleteConfig);
}

export async function runCatalogDelete(request: Request, config: CatalogDeleteConfig): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'POST') return respond({ error: '지원하지 않는 요청입니다.' }, 405);
  const authorization = request.headers.get('Authorization');
  if (!authorization?.startsWith('Bearer ')) return respond({ error: '운영자 로그인이 필요합니다.' }, 401);
  try {
    const project = Deno.env.get('SUPABASE_URL');
    const publicKeys = JSON.parse(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS') ?? '{}');
    const apiKey = publicKeys.default ?? Deno.env.get('SUPABASE_ANON_KEY');
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY');
    if (!project || !apiKey || !serviceKey) return respond({ error: '삭제 서비스 설정을 확인해주세요.' }, 503);

    const auth = await fetch(`${project}/auth/v1/user`, {
      headers: { apikey: apiKey, Authorization: authorization },
      signal: AbortSignal.timeout(6000),
      redirect: 'error',
    });
    if (!auth.ok) return respond({ error: '운영자 로그인을 다시 확인해주세요.' }, auth.status >= 500 ? 503 : 401);
    const user = await auth.json();
    if (user?.app_metadata?.catalog_operator !== true) return respond({ error: '도면 삭제 권한이 필요합니다.' }, 403);

    const body = object(await request.json().catch(() => null));
    const rawAddress = body?.address;
    // 공백만 있는 주소는 없음으로 본다. 그 밖의 값은 저장된 옛 값과 정확히 비교하도록 공백을 그대로 보낸다.
    const address: string | null | undefined = rawAddress === undefined || rawAddress === null ? null
      : typeof rawAddress === 'string' ? (rawAddress.trim() === '' ? null : rawAddress) : undefined;
    const name = body?.name;
    if (typeof body?.anchorId !== 'string' || !uuid.test(body.anchorId)
      || typeof name !== 'string' || name.trim() === '' || name.length > 120
      || address === undefined || (address !== null && address.length > 200)) {
      return respond({ error: '삭제할 단지 정보를 확인해주세요.' }, 400);
    }

    const rpc = await fetch(`${project}/rest/v1/rpc/delete_floor_plan_complex`, {
      method: 'POST',
      headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ anchor_id: body.anchorId, old_name: name, old_address: address }),
      signal: AbortSignal.timeout(rpcTimeoutMs),
      redirect: 'error',
    });
    const result = await rpc.json().catch(() => null);
    if (!rpc.ok) {
      if (result?.code === 'P0002') return respond({ error: '단지 정보가 이미 변경되었거나 삭제되었습니다.' }, 404);
      return respond({ error: '도면 삭제에 실패했습니다. 잠시 후 다시 시도해주세요.' }, 502);
    }
    const deletedCount = result?.deleted_count;
    const orphanPaths: unknown = result?.orphan_paths;
    if (!Number.isInteger(deletedCount) || deletedCount < 1
      || !Array.isArray(orphanPaths) || !orphanPaths.every(path => typeof path === 'string')) {
      return respond({ error: '도면 삭제 결과를 확인하지 못했습니다. 새로고침 후 확인해주세요.' }, 502);
    }
    // 행은 이미 삭제되고 경로는 퇴역됐다. 파일 정리나 확인이 불확실하면 삭제는 성공으로 두고 정리 대기를 알린다.
    const deadline = Date.now() + config.cleanupDeadlineMs;
    const cleaned = await removeOrphanFiles(project, serviceKey, orphanPaths as string[], deadline);
    return respond(cleaned ? { deletedCount } : { deletedCount, cleanupPending: true });
  } catch {
    return respond({ error: '도면 삭제 결과를 확인하지 못했습니다. 새로고침 후 확인해주세요.' }, 502);
  }
}
