import { createSharedProjectsHandler, hashProjectCode } from './handler.ts';
import type { NewProjectRow, ProjectStore, StoredProject } from './handler.ts';
import type { ProjectLayout } from '../_shared/projectData.ts';

function equal(actual: unknown, expected: unknown): void {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`Expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

type Row = StoredProject & { code_hash: string };

// 고유 제약(code_hash, image_path)과 버전 CAS를 흉내 내는 메모리 저장소. 외부 네트워크를 쓰지 않는다.
function memoryStore() {
  const rows = new Map<string, Row>();
  const files = new Map<string, Blob>();
  let clock = 0;
  const stamp = () => new Date(Date.UTC(2026, 10, 29, 0, 0, clock++)).toISOString();
  const hooks: {
    beforeInsert: (() => Promise<void>) | null;
    updateThrowsAfterCommit: boolean;
  } = { beforeInsert: null, updateThrowsAfterCommit: false };
  const copy = (row: Row): StoredProject => ({
    id: row.id, layout: structuredClone(row.layout), image_path: row.image_path,
    version: row.version, updated_at: row.updated_at,
  });
  const insertRow = (row: NewProjectRow) => {
    for (const other of rows.values()) {
      if (other.code_hash === row.code_hash || other.id === row.id
        || (row.image_path !== null && other.image_path === row.image_path)) return null;
    }
    const stored: Row = { ...row, layout: structuredClone(row.layout), version: 1, updated_at: stamp() };
    rows.set(row.id, stored);
    return { version: stored.version, updated_at: stored.updated_at };
  };
  const store: ProjectStore = {
    async findByCodeHash(codeHash) {
      for (const row of rows.values()) if (row.code_hash === codeHash) return copy(row);
      return null;
    },
    async insert(row) {
      const hook = hooks.beforeInsert;
      hooks.beforeInsert = null;
      if (hook) await hook();
      return insertRow(row);
    },
    async update(id, expectedVersion, next) {
      const row = rows.get(id);
      if (!row || row.version !== expectedVersion) return null;
      Object.assign(row, { ...next, layout: structuredClone(next.layout) });
      if (hooks.updateThrowsAfterCommit) {
        hooks.updateThrowsAfterCommit = false;
        throw new Error('connection lost after commit');
      }
      return { version: row.version, updated_at: row.updated_at };
    },
    async delete(id, expectedVersion) {
      const row = rows.get(id);
      if (!row || row.version !== expectedVersion) return false;
      rows.delete(id);
      return true;
    },
    async isImageReferenced(path) {
      for (const row of rows.values()) if (row.image_path === path) return true;
      return false;
    },
    async uploadImage(path, image) {
      if (files.has(path)) throw new Error('duplicate file');
      files.set(path, image);
    },
    async downloadImage(path) {
      const file = files.get(path);
      if (!file) throw new Error('missing file');
      return file;
    },
    async removeImage(path) {
      files.delete(path);
    },
  };
  return { store, rows, files, hooks, insertRow };
}

const endpoint = 'https://edge.example.test/shared-projects';
const codeA = 'a'.repeat(48);
const codeB = 'b'.repeat(48);

function layout(items: ProjectLayout['items'] = []): ProjectLayout {
  return { name: '우리집', items, realWidthMm: 12000, unit: 'cm' };
}

const sofa = { id: 'sofa', name: '소파', w: 2200, h: 900, x: 40, y: 50, rotation: 0, color: '#3b82f6' };

function png(byte = 1): File {
  return new File([new Uint8Array([137, 80, 78, 71, byte])], 'floor-plan', { type: 'image/png' });
}

function form(value: ProjectLayout, extra: { image?: File; removeImage?: string } = {}): FormData {
  const body = new FormData();
  body.set('layout', JSON.stringify(value));
  if (extra.image) body.set('image', extra.image, 'floor-plan');
  if (extra.removeImage !== undefined) body.set('removeImage', extra.removeImage);
  return body;
}

function setup() {
  const memory = memoryStore();
  const handle = createSharedProjectsHandler(() => memory.store);
  const call = (method: string, options: { code?: string; version?: number; body?: FormData; image?: boolean } = {}) => {
    const headers = new Headers();
    if (options.code) headers.set('x-project-code', options.code);
    if (options.version !== undefined) headers.set('x-project-version', String(options.version));
    return handle(new Request(options.image ? `${endpoint}?image=1` : endpoint, { method, headers, body: options.body }));
  };
  return { ...memory, call };
}

Deno.test('빈 프로젝트 생성과 잘못된 생성 요청은 저장하지 않는다', async () => {
  const { call, rows, files } = setup();
  const empty = await call('POST', { code: codeA, body: form(layout()) });
  equal(empty.status, 400);
  equal(await empty.json(), { error: '도면이나 가구를 하나 이상 추가한 뒤 프로젝트를 만들어주세요.' });
  equal((await call('POST', { body: form(layout()) })).status, 400);
  equal((await call('POST', { code: 'XYZ', body: form(layout([sofa])) })).status, 400);
  equal((await call('POST', { code: codeA, body: form(layout([sofa]), { removeImage: '1' }) })).status, 400);
  equal(rows.size, 0);
  equal(files.size, 0);
});

Deno.test('가구만 있는 프로젝트를 만들고 도면 없이 연다', async () => {
  const { call, rows, files } = setup();
  const created = await call('POST', { code: codeA, body: form(layout([sofa])) });
  equal(created.status, 201);
  const body = await created.json();
  equal([body.code, body.hasImage, body.version], [codeA, false, 1]);
  equal(rows.size, 1);
  equal(files.size, 0);

  const opened = await call('GET', { code: codeA });
  equal(opened.status, 200);
  const data = await opened.json();
  equal([data.layout, data.hasImage, data.version, data.updatedAt], [layout([sofa]), false, 1, body.updatedAt]);
  const image = await call('GET', { code: codeA, version: 1, image: true });
  equal(image.status, 404);
  equal(await image.json(), { error: '이 프로젝트에는 도면이 없습니다.' });
});

Deno.test('도면만 있는 프로젝트를 이전 클라이언트 방식(서버 발급 코드)으로 만들고 연다', async () => {
  const { call, files } = setup();
  const created = await call('POST', { body: form(layout(), { image: png(7) }) });
  equal(created.status, 201);
  const { code, hasImage, version } = await created.json();
  equal([/^[0-9a-f]{48}$/.test(code), hasImage, version], [true, true, 1]);
  equal(files.size, 1);
  const data = await (await call('GET', { code })).json();
  equal([data.hasImage, data.layout.items.length], [true, 0]);
  const image = await call('GET', { code, version: 1, image: true });
  equal(image.status, 200);
  equal(image.headers.get('content-type'), 'image/png');
  equal([...new Uint8Array(await image.arrayBuffer())], [137, 80, 78, 71, 7]);
});

Deno.test('기존 링크(이미지 경로가 있는 이전 행)는 계속 열리고 hasImage가 true다', async () => {
  const { call, files, insertRow } = setup();
  files.set('legacy/plan', png(9));
  insertRow({ id: 'legacy', code_hash: await hashProjectCode(codeB), layout: layout([sofa]), image_path: 'legacy/plan' });
  const data = await (await call('GET', { code: codeB })).json();
  equal([data.hasImage, data.version], [true, 1]);
  equal((await call('GET', { code: codeB, version: 1, image: true })).status, 200);
  equal((await call('GET', { code: codeB, version: 2, image: true })).status, 409);
  equal((await call('GET', { code: 'c'.repeat(48) })).status, 404);
});

Deno.test('같은 코드로 생성을 재시도하면 중복 생성하지 않고 이후 갱신도 덮어쓰지 않는다', async () => {
  const { call, rows, files } = setup();
  const first = await (await call('POST', { code: codeA, body: form(layout([sofa]), { image: png(1) }) })).json();
  equal(files.size, 1);

  // 응답 유실 후 같은 code·snapshot 재시도: 최초 revision을 돌려주고 파일을 새로 남기지 않는다.
  const retry = await call('POST', { code: codeA, body: form(layout([sofa]), { image: png(1) }) });
  equal(retry.status, 200);
  equal(await retry.json(), { code: codeA, hasImage: true, version: 1, updatedAt: first.updatedAt });
  equal([rows.size, files.size], [1, 1]);

  // 성공 후 최신 편집을 PATCH한 뒤 늦게 도착한 재시도는 409로 거절하고 내용을 유지한다.
  const moved = { ...sofa, x: 10 };
  equal((await call('PATCH', { code: codeA, version: 1, body: form(layout([moved])) })).status, 200);
  const late = await call('POST', { code: codeA, body: form(layout([sofa]), { image: png(2) }) });
  equal(late.status, 409);
  const data = await (await call('GET', { code: codeA })).json();
  equal([data.version, data.layout.items[0].x, data.hasImage], [2, 10, true]);
  equal([rows.size, files.size], [1, 1]);
});

Deno.test('동시 생성 경합에서 고유 해시 충돌은 최초 결과를 돌려주고 업로드한 파일을 정리한다', async () => {
  const { call, rows, files, hooks, insertRow } = setup();
  const codeHash = await hashProjectCode(codeA);
  hooks.beforeInsert = async () => {
    files.set('winner/plan', png(3));
    insertRow({ id: 'winner', code_hash: codeHash, layout: layout([sofa]), image_path: 'winner/plan' });
  };
  const raced = await call('POST', { code: codeA, body: form(layout([sofa]), { image: png(4) }) });
  equal(raced.status, 200);
  const body = await raced.json();
  equal([body.code, body.version, body.hasImage], [codeA, 1, true]);
  equal(rows.size, 1);
  equal([...files.keys()], ['winner/plan']);

  // 코드 없는 이전 클라이언트는 서버 발급 코드라 경합 대상이 아니다.
  equal((await call('POST', { body: form(layout([sofa])) })).status, 201);
  equal(rows.size, 2);
});

Deno.test('도면 유지·교체·제거와 빈 상태 저장', async () => {
  const { call, files } = setup();
  await call('POST', { code: codeA, body: form(layout([sofa]), { image: png(1) }) });
  const [original] = [...files.keys()];

  // 파일 생략은 유지
  const kept = await call('PATCH', { code: codeA, version: 1, body: form(layout([{ ...sofa, x: 20 }])) });
  equal(await kept.json().then(data => [data.version, data.hasImage]), [2, true]);
  equal([...files.keys()], [original]);

  // 새 파일은 교체 후 이전 파일 정리
  equal((await call('PATCH', { code: codeA, version: 2, body: form(layout([sofa]), { image: png(5) }) })).status, 200);
  equal(files.size, 1);
  const [replaced] = [...files.keys()];
  equal(replaced === original, false);
  equal([...new Uint8Array(await (await call('GET', { code: codeA, version: 3, image: true })).arrayBuffer())][4], 5);

  // 파일과 제거 요청을 함께 보내거나 잘못된 값은 거부
  equal((await call('PATCH', { code: codeA, version: 3, body: form(layout(), { image: png(6), removeImage: '1' }) })).status, 400);
  equal((await call('PATCH', { code: codeA, version: 3, body: form(layout(), { removeImage: 'yes' }) })).status, 400);
  equal(files.size, 1);

  // 명시 제거 + 가구까지 비운 상태도 저장
  const cleared = await call('PATCH', { code: codeA, version: 3, body: form(layout(), { removeImage: '1' }) });
  equal(cleared.status, 200);
  equal(await cleared.json().then(data => [data.version, data.hasImage]), [4, false]);
  equal(files.size, 0);
  const data = await (await call('GET', { code: codeA })).json();
  equal([data.hasImage, data.layout.items, data.version], [false, [], 4]);
  equal((await call('GET', { code: codeA, version: 4, image: true })).status, 404);
});

Deno.test('버전 충돌은 409로 거절하고 새 파일만 정리하며 기존 도면을 유지한다', async () => {
  const { call, files } = setup();
  await call('POST', { code: codeA, body: form(layout([sofa]), { image: png(1) }) });
  const [original] = [...files.keys()];
  equal((await call('PATCH', { code: codeA, version: 1, body: form(layout([{ ...sofa, x: 30 }])) })).status, 200);

  const stale = await call('PATCH', { code: codeA, version: 1, body: form(layout(), { image: png(8) }) });
  equal(stale.status, 409);
  equal([...files.keys()], [original]);
  const staleRemove = await call('PATCH', { code: codeA, version: 1, body: form(layout(), { removeImage: '1' }) });
  equal(staleRemove.status, 409);
  const data = await (await call('GET', { code: codeA })).json();
  equal([data.version, data.hasImage, data.layout.items[0].x], [2, true, 30]);
  equal((await call('PATCH', { code: codeA, body: form(layout()) })).status, 400);
  equal((await call('DELETE', { code: codeA, version: 1 })).status, 409);
  equal(files.size, 1);
});

Deno.test('결과가 불확실한 갱신 실패에서도 DB가 참조하는 파일은 지우지 않는다', async () => {
  const { call, files, hooks } = setup();
  await call('POST', { code: codeA, body: form(layout([sofa]), { image: png(1) }) });
  hooks.updateThrowsAfterCommit = true;
  const failed = await call('PATCH', { code: codeA, version: 1, body: form(layout([sofa]), { image: png(2) }) });
  equal(failed.status, 502);
  const data = await (await call('GET', { code: codeA })).json();
  equal([data.version, data.hasImage], [2, true]);
  const image = await call('GET', { code: codeA, version: 2, image: true });
  equal(image.status, 200);
  equal([...new Uint8Array(await image.arrayBuffer())][4], 2);
});

Deno.test('삭제 후 파일을 정리하고 링크로 다시 열 수 없다', async () => {
  const { call, rows, files } = setup();
  await call('POST', { code: codeA, body: form(layout([sofa]), { image: png(1) }) });
  equal((await call('DELETE', { code: codeA, version: 1 })).status, 204);
  equal([rows.size, files.size], [0, 0]);
  equal((await call('GET', { code: codeA })).status, 404);
});

Deno.test('서버 연결 설정이 없으면 503', async () => {
  const handle = createSharedProjectsHandler(() => null);
  equal((await handle(new Request(endpoint, { headers: { 'x-project-code': codeA } }))).status, 503);
});
