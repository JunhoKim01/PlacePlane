import { handleCatalogDelete, runCatalogDelete } from './handler.ts';

function equal(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected value: ${JSON.stringify(actual)}`);
  }
}

const anchorId = '11111111-1111-4111-8111-111111111111';
const fastConfig = { cleanupDeadlineMs: 12_000 };

Deno.test('catalog delete checks operators, passes exact identities and reports pending cleanup', async () => {
  const env = {
    SUPABASE_URL: 'https://project.example.test',
    SUPABASE_PUBLISHABLE_KEYS: '{"default":"fixture-publishable"}',
    SUPABASE_SERVICE_ROLE_KEY: 'fixture-service',
  };
  const originalEnv = Object.keys(env).map(key => [key, Deno.env.get(key)] as const);
  Object.entries(env).forEach(([key, val]) => Deno.env.set(key, val));
  const fetchBefore = globalThis.fetch;
  let operator = false;
  let rpcResult: { status: number; body: unknown } = { status: 200, body: null };
  let storageOk = true;
  let publicStatus: number | 'hang' = 404;
  let heads = 0;
  let inFlight = 0;
  let maxInFlight = 0;
  let rpcBodies: unknown[] = [];
  let removed: unknown[] = [];
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/auth/v1/user') {
      equal((init?.headers as Record<string, string>).apikey, 'fixture-publishable');
      return Response.json({ app_metadata: { catalog_operator: operator } });
    }
    if (url.pathname.startsWith('/storage/v1/object/public/catalog-floor-plans/')) {
      // 공개 URL 확인은 서비스 키를 보내지 않는다.
      heads++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      try {
        if (publicStatus === 'hang') {
          await new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('timeout'))));
        }
        return new Response(null, { status: publicStatus === 'hang' ? 404 : publicStatus });
      } finally {
        inFlight--;
      }
    }
    equal((init?.headers as Record<string, string>).Authorization, 'Bearer fixture-service');
    if (url.pathname === '/rest/v1/rpc/delete_floor_plan_complex') {
      rpcBodies.push(JSON.parse(String(init?.body)));
      return Response.json(rpcResult.body, { status: rpcResult.status });
    }
    if (url.pathname === '/storage/v1/object/catalog-floor-plans' && init?.method === 'DELETE') {
      removed.push(JSON.parse(String(init.body)));
      return storageOk ? Response.json([]) : new Response(null, { status: 500 });
    }
    throw new Error(`Unexpected request: ${url}`);
  };
  const call = (body: unknown, config = fastConfig, token = true) => runCatalogDelete(
    new Request('https://edge.example.test/catalog-delete', {
      method: 'POST',
      headers: token ? { Authorization: 'Bearer fixture-token' } : {},
      body: JSON.stringify(body),
    }),
    config,
  );
  const reset = () => { rpcBodies = []; removed = []; heads = 0; maxInFlight = 0; };

  try {
    equal(typeof handleCatalogDelete, 'function');
    equal((await call({ anchorId, name: '테스트 단지' }, fastConfig, false)).status, 401);
    equal((await call({ anchorId, name: '테스트 단지' })).status, 403);
    equal(rpcBodies.length, 0);

    operator = true;
    for (const bad of [
      { anchorId: 'x', name: '테스트 단지' },
      { anchorId, name: ' ' },
      { anchorId, name: '테스트 단지', address: 3 },
    ]) {
      equal((await call(bad)).status, 400);
    }
    equal(rpcBodies.length, 0);

    // 이름은 앞뒤 공백까지 저장된 값 그대로 보내고, 공백만 있는 주소는 없음(null)으로 보낸다.
    reset();
    rpcResult = { status: 200, body: { deleted_count: 3, orphan_paths: ['admin/a.png', 'seed/b.jpg'] } };
    equal(await (await call({ anchorId, name: ' 테스트 단지 ', address: '  ' })).json(), { deletedCount: 3 });
    equal(rpcBodies, [{ anchor_id: anchorId, old_name: ' 테스트 단지 ', old_address: null }]);
    equal(removed, [{ prefixes: ['admin/a.png', 'seed/b.jpg'] }]);

    // 주소 뒤 공백도 옛 값과 정확히 같아야 하므로 trim하지 않는다.
    reset();
    rpcResult = { status: 200, body: { deleted_count: 1, orphan_paths: [] } };
    equal(await (await call({ anchorId, name: '테스트 단지', address: '서울 1 ' })).json(), { deletedCount: 1 });
    equal(rpcBodies, [{ anchor_id: anchorId, old_name: '테스트 단지', old_address: '서울 1 ' }]);
    equal(removed, []);

    reset();
    rpcResult = { status: 200, body: { deleted_count: 2, orphan_paths: ['admin/a.png'] } };
    storageOk = false;
    equal(await (await call({ anchorId, name: '테스트 단지' })).json(), { deletedCount: 2, cleanupPending: true });
    storageOk = true;

    // 공개 URL이 404가 아니면(200, 400 모두) 정리 완료로 보지 않는다.
    for (const status of [200, 400] as const) {
      publicStatus = status;
      equal(await (await call({ anchorId, name: '테스트 단지' })).json(), { deletedCount: 2, cleanupPending: true });
    }
    publicStatus = 404;

    // 형식에 맞지 않는 경로는 Storage에 보내지 않고 정리 대기로 알린다.
    reset();
    rpcResult = { status: 200, body: { deleted_count: 1, orphan_paths: ['../x.png'] } };
    equal(await (await call({ anchorId, name: '테스트 단지' })).json(), { deletedCount: 1, cleanupPending: true });
    equal(removed, []);

    // 많은 경로도 4개씩 나눠 확인하며, 모두 404이면 정리 완료다.
    reset();
    const many = Array.from({ length: 10 }, (_, index) => `admin/many-${index}.png`);
    rpcResult = { status: 200, body: { deleted_count: 10, orphan_paths: many } };
    equal(await (await call({ anchorId, name: '테스트 단지' })).json(), { deletedCount: 10 });
    equal(heads, 10);
    equal(maxInFlight <= 4, true);

    // 확인 요청이 멈춰도 전체 마감 시각 안에 정리 대기로 응답한다.
    reset();
    publicStatus = 'hang';
    rpcResult = { status: 200, body: { deleted_count: 1, orphan_paths: ['admin/hang.png'] } };
    const started = Date.now();
    equal(await (await call({ anchorId, name: '테스트 단지' }, { cleanupDeadlineMs: 300 })).json(), {
      deletedCount: 1, cleanupPending: true,
    });
    equal(Date.now() - started < 3000, true);
    publicStatus = 404;

    rpcResult = { status: 404, body: { code: 'P0002' } };
    equal((await call({ anchorId, name: '테스트 단지' })).status, 404);
    rpcResult = { status: 500, body: { code: 'XX000' } };
    equal((await call({ anchorId, name: '테스트 단지' })).status, 502);
  } finally {
    globalThis.fetch = fetchBefore;
    originalEnv.forEach(([key, val]) => val === undefined ? Deno.env.delete(key) : Deno.env.set(key, val));
  }
});
