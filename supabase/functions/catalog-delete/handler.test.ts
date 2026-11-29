import { handleCatalogDelete, runCatalogDelete } from './handler.ts';

function equal(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Unexpected value: ${JSON.stringify(actual)}`);
  }
}

const anchorId = '11111111-1111-4111-8111-111111111111';
const planId = '22222222-2222-4222-8222-222222222222';
const fastConfig = { cleanupDeadlineMs: 12_000 };

Deno.test('catalog delete scopes, storage-metadata cleanup verification and retry', async () => {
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
  // Storage 시뮬레이션: stored는 storage.objects, retired는 퇴역 테이블(done이면 완료 표식).
  let stored = new Set<string>();
  let retired = new Map<string, boolean>();
  let deleteBehavior: 'ok' | 'uncertain' | 'fail' | 'failOnce' | 'hang' = 'ok';
  let deleteRemovesObjects = true;
  let recordFails = false;
  let rpcBodies: Array<{ name: string; body: unknown }> = [];
  let removed: string[][] = [];
  let deleteCalls = 0;
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname === '/auth/v1/user') {
      equal((init?.headers as Record<string, string>).apikey, 'fixture-publishable');
      return Response.json({ app_metadata: { catalog_operator: operator } });
    }
    equal((init?.headers as Record<string, string>).Authorization, 'Bearer fixture-service');
    const rpcName = url.pathname.replace('/rest/v1/rpc/', '');
    if (rpcName === 'delete_floor_plan_complex' || rpcName === 'delete_floor_plan') {
      rpcBodies.push({ name: rpcName, body: JSON.parse(String(init?.body)) });
      const body = rpcResult.body as { orphan_paths?: string[] } | null;
      body?.orphan_paths?.forEach(path => retired.set(path, false));
      return Response.json(rpcResult.body, { status: rpcResult.status });
    }
    if (rpcName === 'record_catalog_file_cleanup') {
      if (recordFails) return new Response(null, { status: 500 });
      const { paths } = JSON.parse(String(init?.body)) as { paths: string[] };
      rpcBodies.push({ name: rpcName, body: { paths } });
      paths.forEach(path => { if (retired.has(path) && !stored.has(path)) retired.set(path, true); });
      return Response.json(paths.filter(path => retired.get(path) === false));
    }
    if (rpcName === 'list_pending_catalog_file_cleanup') {
      const { batch_limit, after_path } = JSON.parse(String(init?.body)) as { batch_limit: number; after_path: string | null };
      rpcBodies.push({ name: rpcName, body: { batch_limit, after_path } });
      return Response.json([...retired].filter(([path, done]) => !done && (after_path === null || path > after_path))
        .map(([path]) => path).sort().slice(0, batch_limit));
    }
    if (url.pathname === '/storage/v1/object/catalog-floor-plans' && init?.method === 'DELETE') {
      deleteCalls++;
      const prefixes = (JSON.parse(String(init.body)) as { prefixes: string[] }).prefixes;
      removed.push(prefixes);
      if (deleteBehavior === 'hang') {
        await new Promise((_, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('timeout'))));
      }
      if (deleteBehavior === 'fail' || (deleteBehavior === 'failOnce' && deleteCalls === 1)) {
        return new Response(null, { status: 500 });
      }
      if (deleteRemovesObjects) prefixes.forEach(path => stored.delete(path));
      // 'uncertain': 객체는 지워졌지만 HTTP 응답은 오류다.
      return deleteBehavior === 'uncertain' ? new Response(null, { status: 502 }) : Response.json([]);
    }
    // 공개 URL(HEAD) 등 나머지 요청은 쓰지 않는다.
    throw new Error(`Unexpected request: ${url}`);
  };
  const call = (body: unknown, config: { cleanupDeadlineMs: number; retryDelayMs?: number } = fastConfig, token = true) =>
    runCatalogDelete(
      new Request('https://edge.example.test/catalog-delete', {
        method: 'POST',
        headers: token ? { Authorization: 'Bearer fixture-token' } : {},
        body: JSON.stringify(body),
      }),
      config,
    );
  const reset = (...paths: string[]) => {
    rpcBodies = []; removed = []; deleteCalls = 0; deleteBehavior = 'ok'; deleteRemovesObjects = true; recordFails = false;
    stored = new Set(paths); retired = new Map();
  };
  const names = (name: string) => rpcBodies.filter(entry => entry.name === name);

  try {
    equal(typeof handleCatalogDelete, 'function');
    equal((await call({ anchorId, name: '테스트 단지' }, fastConfig, false)).status, 401);
    equal((await call({ anchorId, name: '테스트 단지' })).status, 403);
    equal((await call({ scope: 'cleanup' })).status, 403);
    equal(rpcBodies.length, 0);

    operator = true;
    for (const bad of [
      { anchorId: 'x', name: '테스트 단지' },
      { anchorId, name: ' ' },
      { anchorId, name: '테스트 단지', address: 3 },
      { scope: 'plan', anchorId, name: '테스트 단지' }, // planId가 없다
      { scope: 'plan', planId: 'x', name: '테스트 단지' },
      { scope: 'plan', planId, name: ' ' },
      { scope: 'complex', planId, name: '테스트 단지' }, // anchorId가 없다
      { scope: 'everything', anchorId, name: '테스트 단지' },
      { scope: 7, anchorId, name: '테스트 단지' },
    ]) {
      equal((await call(bad)).status, 400);
    }
    equal(rpcBodies.length, 0);

    // 단지 삭제(scope 생략 = complex). 이름은 저장된 값 그대로, 공백만 있는 주소는 null이다.
    reset('admin/a.png', 'seed/b.jpg');
    rpcResult = { status: 200, body: { deleted_count: 3, orphan_paths: ['admin/a.png', 'seed/b.jpg'] } };
    equal(await (await call({ anchorId, name: ' 테스트 단지 ', address: '  ' })).json(), { deletedCount: 3 });
    equal(names('delete_floor_plan_complex'), [{
      name: 'delete_floor_plan_complex', body: { anchor_id: anchorId, old_name: ' 테스트 단지 ', old_address: null },
    }]);
    equal(removed, [['admin/a.png', 'seed/b.jpg']]);

    // 도면 한 장 삭제: 주소는 trim하지 않고 정확히 보낸다. 같은 이름/다른 주소 단지는 건드리지 않는다.
    reset('admin/p.png');
    rpcResult = { status: 200, body: { deleted_count: 1, orphan_paths: ['admin/p.png'] } };
    equal(await (await call({ scope: 'plan', planId, name: '테스트 단지', address: '서울 1 ' })).json(), { deletedCount: 1 });
    equal(names('delete_floor_plan'), [{
      name: 'delete_floor_plan', body: { plan_id: planId, old_name: '테스트 단지', old_address: '서울 1 ' },
    }]);
    equal(names('delete_floor_plan_complex'), []);

    // 도면 한 장만 지우고 이미지가 공유 중이면(orphan 없음) Storage를 호출하지 않는다
    reset('admin/shared.png');
    rpcResult = { status: 200, body: { deleted_count: 1, orphan_paths: [] } };
    equal(await (await call({ scope: 'plan', planId, name: '테스트 단지' })).json(), { deletedCount: 1 });
    equal(removed, []);
    equal([...stored], ['admin/shared.png']);

    // 마지막 공유 파일이 빠지는 삭제: 고아 경로만 지워진다
    reset('admin/last.png', 'admin/other.png');
    rpcResult = { status: 200, body: { deleted_count: 1, orphan_paths: ['admin/last.png'] } };
    equal(await (await call({ scope: 'plan', planId, name: '테스트 단지' })).json(), { deletedCount: 1 });
    equal([...stored], ['admin/other.png']);

    // 삭제 응답이 불확실(502)해도 메타데이터상 부재가 확인되면 경고 없이 성공이다. 공개 HEAD는 필요 없다.
    reset('admin/u.png');
    deleteBehavior = 'uncertain';
    rpcResult = { status: 200, body: { deleted_count: 1, orphan_paths: ['admin/u.png'] } };
    equal(await (await call({ anchorId, name: '테스트 단지' })).json(), { deletedCount: 1 });
    equal(deleteCalls, 1);

    // 일시 실패는 마감 안에서 한 번 재시도해 성공한다
    reset('admin/t.png');
    deleteBehavior = 'failOnce';
    rpcResult = { status: 200, body: { deleted_count: 1, orphan_paths: ['admin/t.png'] } };
    equal(await (await call({ anchorId, name: '테스트 단지' })).json(), { deletedCount: 1 });
    equal(deleteCalls, 2);
    equal(retired.get('admin/t.png'), true);

    // 재시도 후에도 실패하면 삭제는 성공으로 두고 정리 대기가 남는다(재시도 횟수도 한정)
    reset('admin/f.png');
    deleteBehavior = 'fail';
    rpcResult = { status: 200, body: { deleted_count: 2, orphan_paths: ['admin/f.png'] } };
    equal(await (await call({ anchorId, name: '테스트 단지' })).json(), { deletedCount: 2, cleanupPending: true });
    equal(deleteCalls, 2);
    equal(retired.get('admin/f.png'), false);

    // 삭제 응답은 성공이지만 객체가 남아 있으면 완료로 보지 않는다
    reset('admin/stuck.png');
    deleteRemovesObjects = false;
    rpcResult = { status: 200, body: { deleted_count: 2, orphan_paths: ['admin/stuck.png'] } };
    equal(await (await call({ anchorId, name: '테스트 단지' })).json(), { deletedCount: 2, cleanupPending: true });

    // 기록 RPC를 쓸 수 없으면 확인 불가이므로 정리 대기다
    reset('admin/r.png');
    recordFails = true;
    rpcResult = { status: 200, body: { deleted_count: 2, orphan_paths: ['admin/r.png'] } };
    equal(await (await call({ anchorId, name: '테스트 단지' })).json(), { deletedCount: 2, cleanupPending: true });

    // 형식에 맞지 않는 경로는 Storage에 보내지 않고 정리 대기로 알린다
    reset();
    rpcResult = { status: 200, body: { deleted_count: 1, orphan_paths: ['../x.png'] } };
    equal(await (await call({ anchorId, name: '테스트 단지' })).json(), { deletedCount: 1, cleanupPending: true });
    equal(removed, []);

    // 많은 경로는 50개씩 나눠 지우고 기록한다
    const many = Array.from({ length: 120 }, (_, index) => `admin/many-${String(index).padStart(3, '0')}.png`);
    reset(...many);
    rpcResult = { status: 200, body: { deleted_count: 120, orphan_paths: many } };
    equal(await (await call({ anchorId, name: '테스트 단지' })).json(), { deletedCount: 120 });
    equal(removed.map(paths => paths.length), [50, 50, 20]);

    // 삭제 요청이 멈춰도 전체 마감 시각 안에 정리 대기로 응답한다
    reset('admin/hang.png');
    deleteBehavior = 'hang';
    rpcResult = { status: 200, body: { deleted_count: 1, orphan_paths: ['admin/hang.png'] } };
    const started = Date.now();
    equal(await (await call({ anchorId, name: '테스트 단지' }, { cleanupDeadlineMs: 300 })).json(), {
      deletedCount: 1, cleanupPending: true,
    });
    equal(Date.now() - started < 3000, true);

    // 오류 매핑: 도면/단지 모두 P0002는 404, 그 밖의 RPC 실패는 502
    reset();
    for (const body of [{ anchorId, name: '테스트 단지' }, { scope: 'plan', planId, name: '테스트 단지' }]) {
      rpcResult = { status: 404, body: { code: 'P0002' } };
      equal((await call(body)).status, 404);
      rpcResult = { status: 500, body: { code: 'XX000' } };
      equal((await call(body)).status, 502);
    }

    // 정리 재시도 scope: 클라이언트 경로 없이 DB의 대기 목록만 처리한다
    reset('admin/c1.png', 'admin/c2.png');
    retired = new Map([['admin/c1.png', false], ['admin/c2.png', false], ['admin/gone.png', false]]);
    equal(await (await call({ scope: 'cleanup', paths: ['admin/other.png'], name: 'ignored' })).json(), { cleanupPending: false });
    equal(removed, [['admin/c1.png', 'admin/c2.png', 'admin/gone.png']]);
    equal([...stored], []);
    equal([...retired.values()], [true, true, true]);
    // 대기가 없으면 Storage를 호출하지 않는다
    removed = [];
    equal(await (await call({ scope: 'cleanup' })).json(), { cleanupPending: false });
    equal(removed, []);

    // 실패가 계속되면 대기가 남고, 다른 경로를 굶기지 않으며 묶음 수는 한정된다
    const backlog = Array.from({ length: 200 }, (_, index) => `admin/b-${String(index).padStart(3, '0')}.png`);
    reset(...backlog);
    retired = new Map(backlog.map(path => [path, false]));
    deleteBehavior = 'fail';
    equal(await (await call({ scope: 'cleanup' })).json(), { cleanupPending: true });
    equal(names('list_pending_catalog_file_cleanup').filter(entry => (entry.body as { batch_limit: number }).batch_limit === 20).length <= 5, true);
    // 이후 Storage가 회복되면 같은 호출로 이어서 정리한다(요청당 5묶음 x 20개)
    deleteBehavior = 'ok';
    rpcBodies = []; removed = [];
    equal(await (await call({ scope: 'cleanup' })).json(), { cleanupPending: true });
    equal(removed.flat().length, 100);
    // 요청마다 최대 100개씩 처리하므로 한 번 더 호출하면 모두 정리된다
    equal(await (await call({ scope: 'cleanup' })).json(), { cleanupPending: false });
    equal([...retired.values()].every(Boolean), true);

    // 정리 목록 조회가 실패하면 대기로 알린다
    reset();
    retired = new Map([['admin/x.png', false]]);
    recordFails = true;
    equal(await (await call({ scope: 'cleanup' })).json(), { cleanupPending: true });
  } finally {
    globalThis.fetch = fetchBefore;
    originalEnv.forEach(([key, val]) => val === undefined ? Deno.env.delete(key) : Deno.env.set(key, val));
  }
});
