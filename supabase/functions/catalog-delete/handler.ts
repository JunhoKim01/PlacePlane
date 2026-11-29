const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'no-store',
};
const bucket = 'catalog-floor-plans';
// DB의 image_path check와 같은 형식만 Storage 삭제 대상으로 인정한다. 경로는 항상 DB가 정한다(클라이언트 입력 아님).
const imagePath = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:png|jpg|jpeg|webp|gif)$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const rpcTimeoutMs = 10_000;
const storageTimeoutMs = 10_000;
const chunkSize = 50; // record_catalog_file_cleanup 한도와 같다.
const sweepBatchSize = 20;
const sweepMaxBatches = 5;
const maxAttempts = 2;

export type CatalogDeleteConfig = { cleanupDeadlineMs: number; retryDelayMs?: number };
export const defaultCatalogDeleteConfig: CatalogDeleteConfig = { cleanupDeadlineMs: 12_000, retryDelayMs: 300 };

type Connection = { project: string; serviceKey: string };

function respond(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers });
}

function object(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function remainingMs(deadline: number): number {
  return deadline - Date.now();
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === 'string');
}

async function callRpc(
  connection: Connection, name: string, body: unknown, timeoutMs: number,
): Promise<{ ok: boolean; data: any }> {
  const response = await fetch(`${connection.project}/rest/v1/rpc/${name}`, {
    method: 'POST',
    headers: {
      apikey: connection.serviceKey, Authorization: `Bearer ${connection.serviceKey}`, 'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(timeoutMs),
    redirect: 'error',
  });
  return { ok: response.ok, data: await response.json().catch(() => null) };
}

// Storage 삭제 API 호출. 응답은 신뢰하지 않는다: 성공 여부는 SQL이 storage.objects로 판정한다.
async function requestStorageRemoval(connection: Connection, paths: string[], deadline: number): Promise<void> {
  const remaining = remainingMs(deadline);
  if (remaining <= 0) return;
  try {
    const removal = await fetch(`${connection.project}/storage/v1/object/${bucket}`, {
      method: 'DELETE',
      headers: {
        apikey: connection.serviceKey, Authorization: `Bearer ${connection.serviceKey}`, 'Content-Type': 'application/json',
      },
      body: JSON.stringify({ prefixes: paths }),
      signal: AbortSignal.timeout(Math.min(remaining, storageTimeoutMs)),
      redirect: 'error',
    });
    await removal.body?.cancel();
  } catch {
    // 전송 실패여도 아래 기록 단계가 실제 상태를 판정한다.
  }
}

// 기록 RPC는 Storage 메타데이터상 사라진 경로에만 완료 표식을 남기고 아직 남은 경로를 돌려준다. 실패하면 null.
async function recordCleanup(connection: Connection, paths: string[], deadline: number): Promise<string[] | null> {
  const remaining = remainingMs(deadline);
  if (remaining <= 0) return null;
  try {
    const result = await callRpc(connection, 'record_catalog_file_cleanup', { paths }, Math.min(remaining, rpcTimeoutMs));
    return result.ok && isStringArray(result.data) ? result.data : null;
  } catch {
    return null;
  }
}

async function pause(ms: number, deadline: number): Promise<void> {
  const wait = Math.min(ms, remainingMs(deadline));
  if (wait > 0) await new Promise(resolve => setTimeout(resolve, wait));
}

// 퇴역 경로를 작은 묶음으로 지우고, 일시 실패는 마감 안에서 한 번 더 시도한다.
// 마지막 기록 결과가 "남은 경로 없음"으로 확인된 경우에만 true다(기록 실패는 확인 불가).
async function cleanupPathsChecked(
  connection: Connection, paths: string[], deadline: number, retryDelayMs: number,
): Promise<boolean> {
  if (paths.length === 0) return true;
  if (!paths.every(path => imagePath.test(path))) return false;
  let allDone = true;
  for (let start = 0; start < paths.length; start += chunkSize) {
    let left: string[] | null = null;
    let pending = paths.slice(start, start + chunkSize);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (remainingMs(deadline) <= 0) break;
      if (attempt > 0) await pause(retryDelayMs, deadline);
      await requestStorageRemoval(connection, pending, deadline);
      left = await recordCleanup(connection, pending, deadline);
      if (left === null) continue;
      if (left.length === 0) break;
      pending = left;
    }
    if (left === null || left.length > 0) allDone = false;
  }
  return allDone;
}

// 정리 대기 경로를 한정된 묶음 수만큼 처리하고, 남은 대기 여부는 SQL에서 다시 읽어 판정한다.
async function sweepPendingCleanup(connection: Connection, deadline: number, retryDelayMs: number): Promise<boolean> {
  let cursor: string | null = null;
  for (let batch = 0; batch < sweepMaxBatches && remainingMs(deadline) > 0; batch++) {
    const listing = await callRpc(
      connection, 'list_pending_catalog_file_cleanup', { batch_limit: sweepBatchSize, after_path: cursor },
      Math.min(remainingMs(deadline), rpcTimeoutMs),
    );
    if (!listing.ok || !isStringArray(listing.data)) return true;
    if (listing.data.length === 0) break;
    cursor = listing.data[listing.data.length - 1];
    await cleanupPathsChecked(connection, listing.data, deadline, retryDelayMs);
  }
  if (remainingMs(deadline) <= 0) return true;
  const check = await callRpc(
    connection, 'list_pending_catalog_file_cleanup', { batch_limit: 1, after_path: null },
    Math.min(remainingMs(deadline), rpcTimeoutMs),
  );
  return !check.ok || !isStringArray(check.data) || check.data.length > 0;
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
    const connection: Connection = { project, serviceKey };
    const retryDelayMs = config.retryDelayMs ?? 0;

    const auth = await fetch(`${project}/auth/v1/user`, {
      headers: { apikey: apiKey, Authorization: authorization },
      signal: AbortSignal.timeout(6000),
      redirect: 'error',
    });
    if (!auth.ok) return respond({ error: '운영자 로그인을 다시 확인해주세요.' }, auth.status >= 500 ? 503 : 401);
    const user = await auth.json();
    if (user?.app_metadata?.catalog_operator !== true) return respond({ error: '도면 삭제 권한이 필요합니다.' }, 403);

    const body = object(await request.json().catch(() => null));
    const scope = body?.scope === undefined ? 'complex' : body.scope;
    if (scope !== 'complex' && scope !== 'plan' && scope !== 'cleanup') {
      return respond({ error: '삭제 요청을 확인해주세요.' }, 400);
    }

    if (scope === 'cleanup') {
      const deadline = Date.now() + config.cleanupDeadlineMs;
      return respond({ cleanupPending: await sweepPendingCleanup(connection, deadline, retryDelayMs) });
    }

    const rawAddress = body?.address;
    // 공백만 있는 주소는 없음으로 본다. 그 밖의 값은 저장된 옛 값과 정확히 비교하도록 공백을 그대로 보낸다.
    const address: string | null | undefined = rawAddress === undefined || rawAddress === null ? null
      : typeof rawAddress === 'string' ? (rawAddress.trim() === '' ? null : rawAddress) : undefined;
    const name = body?.name;
    const targetId = scope === 'plan' ? body?.planId : body?.anchorId;
    if (typeof targetId !== 'string' || !uuid.test(targetId)
      || typeof name !== 'string' || name.trim() === '' || name.length > 120
      || address === undefined || (address !== null && address.length > 200)) {
      return respond({ error: scope === 'plan' ? '삭제할 도면 정보를 확인해주세요.' : '삭제할 단지 정보를 확인해주세요.' }, 400);
    }

    const rpc = scope === 'plan'
      ? await fetch(`${project}/rest/v1/rpc/delete_floor_plan`, {
        method: 'POST',
        headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan_id: targetId, old_name: name, old_address: address }),
        signal: AbortSignal.timeout(rpcTimeoutMs),
        redirect: 'error',
      })
      : await fetch(`${project}/rest/v1/rpc/delete_floor_plan_complex`, {
        method: 'POST',
        headers: { apikey: serviceKey, Authorization: `Bearer ${serviceKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ anchor_id: targetId, old_name: name, old_address: address }),
        signal: AbortSignal.timeout(rpcTimeoutMs),
        redirect: 'error',
      });
    const result = await rpc.json().catch(() => null);
    if (!rpc.ok) {
      if (result?.code === 'P0002') {
        return respond({ error: scope === 'plan' ? '도면 정보가 이미 변경되었거나 삭제되었습니다.' : '단지 정보가 이미 변경되었거나 삭제되었습니다.' }, 404);
      }
      return respond({ error: '도면 삭제에 실패했습니다. 잠시 후 다시 시도해주세요.' }, 502);
    }
    const deletedCount = result?.deleted_count;
    const orphanPaths: unknown = result?.orphan_paths;
    if (!Number.isInteger(deletedCount) || deletedCount < 1 || !isStringArray(orphanPaths)) {
      return respond({ error: '도면 삭제 결과를 확인하지 못했습니다. 새로고침 후 확인해주세요.' }, 502);
    }
    // 행은 이미 삭제되고 경로는 퇴역됐다. Storage 메타데이터로 부재가 확인되지 않으면 삭제는 성공으로 두고 정리 대기를 알린다.
    const deadline = Date.now() + config.cleanupDeadlineMs;
    const cleaned = await cleanupPathsChecked(connection, orphanPaths, deadline, retryDelayMs);
    return respond(cleaned ? { deletedCount } : { deletedCount, cleanupPending: true });
  } catch {
    return respond({ error: '도면 삭제 결과를 확인하지 못했습니다. 새로고침 후 확인해주세요.' }, 502);
  }
}
