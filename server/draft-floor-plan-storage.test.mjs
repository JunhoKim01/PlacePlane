import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import {
  readDraftFloorPlan,
  writeDraftFloorPlan,
} from '../src/draftFloorPlanStorage.ts';

// 외부 의존성 없이 필요한 IndexedDB 일부만 흉내 낸다.
// - 트랜잭션은 setTimeout에서 순서대로 실행되고, 성공 시에만 committed에 반영된다(원자성).
// - failNextTx에 'abort' | 'error'를 넣으면 다음 트랜잭션이 실패한다.
// - mode: 'ok' | 'blocked' | 'openError'
function createFakeIndexedDB() {
  const committed = new Map();
  const failNextTx = [];
  const fake = {
    mode: 'ok',
    committed,
    failNextTx,
    hasStore: false,
    open() {
      const request = { result: undefined, error: null, onsuccess: null, onerror: null, onblocked: null, onupgradeneeded: null };
      setTimeout(() => {
        if (fake.mode === 'blocked') {
          request.onblocked?.();
          return;
        }
        if (fake.mode === 'openError') {
          request.error = new Error('open failed');
          request.onerror?.();
          return;
        }
        const db = createDb();
        request.result = db;
        if (!fake.hasStore) request.onupgradeneeded?.();
        request.onsuccess?.();
      }, 0);
      return request;
    },
  };

  function createDb() {
    const db = {
      closed: false,
      onversionchange: null,
      objectStoreNames: { contains: (name) => fake.hasStore && name === 'floorPlan' },
      createObjectStore() {
        fake.hasStore = true;
      },
      close() {
        db.closed = true;
      },
      transaction() {
        if (db.closed) throw new Error('connection closed');
        return createTx();
      },
    };
    return db;
  }

  function createTx() {
    const staged = new Map(committed);
    const steps = [];
    const failure = failNextTx.shift();
    const tx = { error: null, oncomplete: null, onerror: null, onabort: null, objectStore: () => store };
    const makeRequest = () => ({ result: undefined, error: null, onsuccess: null, onerror: null });
    const store = {
      get(key) {
        const request = makeRequest();
        steps.push(() => { request.result = staged.get(key); return request; });
        return request;
      },
      put(value, key) {
        const request = makeRequest();
        steps.push(() => { staged.set(key, value); request.result = key; return request; });
        return request;
      },
      delete(key) {
        const request = makeRequest();
        steps.push(() => { staged.delete(key); request.result = undefined; return request; });
        return request;
      },
    };
    setTimeout(() => {
      if (failure) {
        tx.error = new Error(`injected ${failure}`);
        if (failure === 'error') tx.onerror?.();
        tx.onabort?.();
        return;
      }
      for (const step of steps) step().onsuccess?.();
      committed.clear();
      for (const [key, value] of staged) committed.set(key, value);
      tx.oncomplete?.();
    }, 0);
    return tx;
  }

  return fake;
}

const realIndexedDB = Object.getOwnPropertyDescriptor(globalThis, 'indexedDB');

function useFake() {
  const fake = createFakeIndexedDB();
  Object.defineProperty(globalThis, 'indexedDB', { value: fake, configurable: true, writable: true });
  return fake;
}

afterEach(() => {
  if (realIndexedDB) Object.defineProperty(globalThis, 'indexedDB', realIndexedDB);
  else delete globalThis.indexedDB;
});

function png(text) {
  return new Blob([text], { type: 'image/png' });
}

async function bytesOf(blob) {
  return new TextDecoder().decode(await blob.arrayBuffer());
}

test('저장한 초안을 Blob 바이트·타입·catalogPlanId와 함께 복원한다', async () => {
  useFake();
  await writeDraftFloorPlan({ blob: png('plan-a'), catalogPlanId: 'plan-123' });
  const restored = await readDraftFloorPlan();
  assert.ok(restored);
  assert.ok(restored.blob instanceof Blob);
  assert.equal(restored.blob.type, 'image/png');
  assert.equal(await bytesOf(restored.blob), 'plan-a');
  assert.equal(restored.catalogPlanId, 'plan-123');
});

test('catalogPlanId가 없으면 키를 만들지 않고 복원한다', async () => {
  useFake();
  await writeDraftFloorPlan({ blob: png('plan-b') });
  const restored = await readDraftFloorPlan();
  assert.equal(restored.catalogPlanId, undefined);
  assert.equal('catalogPlanId' in restored, false);
});

test('catalogImagePath를 catalogPlanId와 함께 저장·복원한다', async () => {
  useFake();
  await writeDraftFloorPlan({ blob: png('plan-d'), catalogPlanId: 'plan-9', catalogImagePath: 'plans/9/floor.png' });
  const restored = await readDraftFloorPlan();
  assert.equal(await bytesOf(restored.blob), 'plan-d');
  assert.equal(restored.catalogPlanId, 'plan-9');
  assert.equal(restored.catalogImagePath, 'plans/9/floor.png');
});

test('catalogImagePath가 없으면 키를 만들지 않고, 옛 레코드(경로 없음)도 그대로 복원한다', async () => {
  const fake = useFake();
  await writeDraftFloorPlan({ blob: png('plan-e') });
  assert.equal('catalogImagePath' in fake.committed.get('current'), false);
  const restored = await readDraftFloorPlan();
  assert.equal('catalogImagePath' in restored, false);

  fake.committed.set('current', { blob: png('legacy'), catalogPlanId: 'old-plan' });
  const legacy = await readDraftFloorPlan();
  assert.equal(await bytesOf(legacy.blob), 'legacy');
  assert.equal(legacy.catalogPlanId, 'old-plan');
  assert.equal('catalogImagePath' in legacy, false);
});

test('catalogImagePath가 문자열이 아니면 저장을 거부하고 이전 초안을 유지한다', async () => {
  useFake();
  await writeDraftFloorPlan({ blob: png('kept-path') });
  await assert.rejects(
    writeDraftFloorPlan({ blob: png('bad'), catalogImagePath: 42 }),
    /카탈로그 경로/,
  );
  assert.equal(await bytesOf((await readDraftFloorPlan()).blob), 'kept-path');
});

test('아무것도 저장하지 않으면 null을 반환한다', async () => {
  useFake();
  assert.equal(await readDraftFloorPlan(), null);
});

test('null 저장은 자신의 레코드만 삭제하고 다른 키는 건드리지 않는다', async () => {
  const fake = useFake();
  fake.committed.set('unrelated', 'keep');
  await writeDraftFloorPlan({ blob: png('plan-c') });
  await writeDraftFloorPlan(null);
  assert.equal(await readDraftFloorPlan(), null);
  assert.equal(fake.committed.get('unrelated'), 'keep');
});

test('빠르게 연속 호출해도 호출 순서대로 적용된다 (write A, read, write B, clear, write C)', async () => {
  useFake();
  const [, readA] = await Promise.all([
    writeDraftFloorPlan({ blob: png('A') }),
    readDraftFloorPlan(),
    writeDraftFloorPlan({ blob: png('B') }),
    writeDraftFloorPlan(null),
    writeDraftFloorPlan({ blob: png('C'), catalogPlanId: 'c' }),
  ]);
  assert.equal(await bytesOf(readA.blob), 'A');
  const final = await readDraftFloorPlan();
  assert.equal(await bytesOf(final.blob), 'C');
  assert.equal(final.catalogPlanId, 'c');
});

test('쓰기 실패(abort) 시 reject하고 이전 초안이 그대로 남으며, 이후 저장이 가능하다', async () => {
  const fake = useFake();
  await writeDraftFloorPlan({ blob: png('old') });
  fake.failNextTx.push('abort');
  await assert.rejects(writeDraftFloorPlan({ blob: png('new') }), /injected abort/);
  assert.equal(await bytesOf((await readDraftFloorPlan()).blob), 'old');

  await writeDraftFloorPlan({ blob: png('after') });
  assert.equal(await bytesOf((await readDraftFloorPlan()).blob), 'after');
});

test('요청 오류(error)로 실패한 삭제는 reject하고 레코드를 유지하며, 뒤따르는 작업은 계속 실행된다', async () => {
  const fake = useFake();
  await writeDraftFloorPlan({ blob: png('kept') });
  fake.failNextTx.push('error');
  const failedClear = writeDraftFloorPlan(null);
  const followUp = writeDraftFloorPlan({ blob: png('next') });
  await assert.rejects(failedClear, /injected error/);
  await followUp;
  assert.equal(await bytesOf((await readDraftFloorPlan()).blob), 'next');
});

test('실패한 쓰기가 큐를 막지 않는다: 실패 뒤 같은 순서의 읽기도 정상 응답한다', async () => {
  const fake = useFake();
  fake.failNextTx.push('abort');
  const results = await Promise.allSettled([
    writeDraftFloorPlan({ blob: png('x') }),
    readDraftFloorPlan(),
  ]);
  assert.equal(results[0].status, 'rejected');
  assert.equal(results[1].status, 'fulfilled');
  assert.equal(results[1].value, null);
});

test('IndexedDB가 없으면 읽기와 쓰기 모두 reject하고 멈추지 않는다', async () => {
  delete globalThis.indexedDB;
  await assert.rejects(readDraftFloorPlan(), /저장할 수 없습니다/);
  await assert.rejects(writeDraftFloorPlan(null), /저장할 수 없습니다/);
  await assert.rejects(writeDraftFloorPlan({ blob: png('z') }), /저장할 수 없습니다/);
});

test('데이터베이스가 blocked이면 reject하고, 차단이 풀린 뒤 다시 저장할 수 있다', async () => {
  const fake = useFake();
  fake.mode = 'blocked';
  await assert.rejects(writeDraftFloorPlan({ blob: png('b') }), /다른 탭/);
  fake.mode = 'ok';
  await writeDraftFloorPlan({ blob: png('unblocked') });
  assert.equal(await bytesOf((await readDraftFloorPlan()).blob), 'unblocked');
});

test('데이터베이스 열기 오류는 reject하고, 이후 재시도가 성공한다', async () => {
  const fake = useFake();
  fake.mode = 'openError';
  await assert.rejects(readDraftFloorPlan(), /open failed/);
  fake.mode = 'ok';
  await writeDraftFloorPlan({ blob: png('retry') });
  assert.equal(await bytesOf((await readDraftFloorPlan()).blob), 'retry');
});

test('이미지가 아니거나 비어 있거나 20MB를 넘는 Blob은 저장하지 않고 reject한다', async () => {
  const fake = useFake();
  await assert.rejects(writeDraftFloorPlan({ blob: new Blob(['x'], { type: 'text/plain' }) }), /PNG, JPG, WebP/);
  await assert.rejects(writeDraftFloorPlan({ blob: new Blob([], { type: 'image/png' }) }), /PNG, JPG, WebP/);
  await assert.rejects(
    writeDraftFloorPlan({ blob: new Blob([new Uint8Array(20 * 1024 * 1024 + 1)], { type: 'image/png' }) }),
    /PNG, JPG, WebP/,
  );
  assert.equal(fake.committed.size, 0);
});

test('형식이 맞지 않는 저장 레코드는 null로 취급한다', async () => {
  const fake = useFake();
  await writeDraftFloorPlan({ blob: png('seed') });
  fake.committed.set('current', { blob: 'not-a-blob' });
  assert.equal(await readDraftFloorPlan(), null);
});
