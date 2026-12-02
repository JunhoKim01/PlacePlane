import { CatalogImageUnavailableError, createSharedProjectsHandler, hashProjectCode } from './handler.ts';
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
  // 카탈로그 쪽 상태: 게시 중인 도면 id → 현재 이미지 경로, 공개 버킷 파일, 퇴역 경로, 완료 표식.
  const catalogPlans = new Map<string, string>();
  const catalogFiles = new Map<string, Blob>();
  const retired = new Set<string>();
  const cleaned = new Set<string>();
  let clock = 0;
  const stamp = () => new Date(Date.UTC(2026, 10, 29, 0, 0, clock++)).toISOString();
  const hooks: {
    beforeInsert: (() => Promise<void>) | null;
    updateThrowsAfterCommit: boolean;
    catalogRemoveFails: boolean;
  } = { beforeInsert: null, updateThrowsAfterCommit: false, catalogRemoveFails: false };
  const copy = (row: Row): StoredProject => ({
    id: row.id, layout: structuredClone(row.layout), image_path: row.image_path,
    catalog_image_path: row.catalog_image_path, version: row.version, updated_at: row.updated_at,
  });
  // PC001 트리거: 새 참조만 검증한다(게시 중인 도면 id+현재 경로, 퇴역 아님, 객체 존재).
  const guardCatalogRef = (layoutValue: ProjectLayout, path: string | null) => {
    if (path === null) return;
    const planId = layoutValue.catalogPlanId;
    if (!planId || catalogPlans.get(planId) !== path || retired.has(path) || !catalogFiles.has(path)) {
      throw new CatalogImageUnavailableError();
    }
  };
  const refCount = (path: string) => [...rows.values()].filter(row => row.catalog_image_path === path).length;
  const publish = (planId: string, path: string, file: Blob = png(40)) => {
    catalogPlans.set(planId, path);
    catalogFiles.set(path, file);
  };
  // delete_floor_plan 대역: 경로를 퇴역시키되 어떤 참조도 없을 때만 자동 삭제 후보로 돌려준다.
  const unlist = (planId: string): string[] => {
    const path = catalogPlans.get(planId);
    catalogPlans.delete(planId);
    if (!path || [...catalogPlans.values()].includes(path)) return [];
    retired.add(path);
    return refCount(path) === 0 ? [path] : [];
  };
  const insertRow = (input: Omit<NewProjectRow, 'catalog_image_path'> & { catalog_image_path?: string | null }) => {
    const row: NewProjectRow = { catalog_image_path: null, ...input };
    for (const other of rows.values()) {
      if (other.code_hash === row.code_hash || other.id === row.id
        || (row.image_path !== null && other.image_path === row.image_path)) return null;
    }
    guardCatalogRef(row.layout, row.catalog_image_path);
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
      if (next.catalog_image_path !== row.catalog_image_path) guardCatalogRef(next.layout, next.catalog_image_path);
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
    async downloadCatalogImage(path) {
      const file = catalogFiles.get(path);
      if (!file) throw new Error('missing catalog file');
      return file;
    },
    async isCatalogImageCleanupCandidate(path) {
      return retired.has(path) && !cleaned.has(path) && ![...catalogPlans.values()].includes(path) && refCount(path) === 0;
    },
    async removeCatalogImage(path) {
      if (hooks.catalogRemoveFails) throw new Error('storage unavailable');
      catalogFiles.delete(path);
    },
    async recordCatalogImageCleanup(path) {
      if (catalogFiles.has(path)) return false;
      cleaned.add(path);
      return true;
    },
  };
  return { store, rows, files, hooks, insertRow, catalogPlans, catalogFiles, retired, cleaned, publish, unlist };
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

function form(
  value: ProjectLayout,
  extra: { image?: File; removeImage?: string; catalogPlanId?: string; catalogImagePath?: string } = {},
): FormData {
  const body = new FormData();
  const isReference = extra.catalogPlanId !== undefined || extra.catalogImagePath !== undefined;
  body.set(isReference ? 'catalogLayout' : 'layout', JSON.stringify(value));
  if (extra.image) body.set('image', extra.image, 'floor-plan');
  if (extra.removeImage !== undefined) body.set('removeImage', extra.removeImage);
  if (extra.catalogPlanId !== undefined) body.set('catalogPlanId', extra.catalogPlanId);
  if (extra.catalogImagePath !== undefined) body.set('catalogImagePath', extra.catalogImagePath);
  return body;
}

/** 옛 방식(layout + 참조 필드) 요청. 서버는 참조 저장에 이 형식을 받지 않는다. */
function legacyReferenceForm(value: ProjectLayout, extra: { catalogPlanId: string; catalogImagePath: string }): FormData {
  const body = new FormData();
  body.set('layout', JSON.stringify(value));
  body.set('catalogPlanId', extra.catalogPlanId);
  body.set('catalogImagePath', extra.catalogImagePath);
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
  return { ...memory, call, handle };
}

const planId = '11111111-1111-4111-8111-111111111111';
const planPath = 'admin/plan-v1.png';

function catalogLayout(items: ProjectLayout['items'] = [sofa], id = planId): ProjectLayout {
  return { ...layout(items), catalogPlanId: id };
}

function reference(path = planPath, id = planId) {
  return { catalogPlanId: id, catalogImagePath: path };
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

Deno.test('기능 확인은 공유 코드 없이 읽기 전용으로 응답한다', async () => {
  const { handle, rows } = setup();
  const response = await handle(new Request(`${endpoint}?capabilities=1`));
  equal([response.status, await response.json()], [200, { catalogImageReferences: true }]);
  equal((await handle(new Request(`${endpoint}?capabilities=1`, { method: 'POST' }))).status, 400);
  equal((await createSharedProjectsHandler(() => null)(new Request(`${endpoint}?capabilities=1`))).status, 200);
  equal(rows.size, 0);
});

Deno.test('같은 카탈로그 이미지를 두 프로젝트가 비공개 업로드 없이 참조하고 같은 버전을 내려받는다', async () => {
  const { call, rows, files, publish, catalogFiles } = setup();
  publish(planId, planPath, png(41));
  for (const code of [codeA, codeB]) {
    const created = await call('POST', { code, body: form(catalogLayout(), reference()) });
    equal(created.status, 201);
    equal((await created.json()).hasImage, true);
  }
  equal([rows.size, files.size, catalogFiles.size], [2, 0, 1]);
  for (const code of [codeA, codeB]) {
    equal((await (await call('GET', { code })).json()).hasImage, true);
    const image = await call('GET', { code, version: 1, image: true });
    equal(image.status, 200);
    equal([...new Uint8Array(await image.arrayBuffer())][4], 41);
  }
  // 코드·버전 확인 전에는 어느 버킷도 읽지 않는다.
  equal((await call('GET', { code: codeA, version: 9, image: true })).status, 409);
  equal((await call('GET', { code: 'c'.repeat(48), version: 1, image: true })).status, 404);
  // 같은 요청의 재시도는 최초 결과를 돌려준다.
  const retry = await call('POST', { code: codeA, body: form(catalogLayout(), reference()) });
  equal([retry.status, (await retry.json()).version], [200, 1]);
});

Deno.test('등록 도면이 내려가도 참조 프로젝트는 계속 열고 자동 저장하며 마지막 참조를 놓을 때 정리한다', async () => {
  const { call, publish, unlist, catalogFiles, retired, cleaned } = setup();
  publish(planId, planPath);
  await call('POST', { code: codeA, body: form(catalogLayout(), reference()) });
  await call('POST', { code: codeB, body: form(catalogLayout(), reference()) });
  equal(unlist(planId), []); // 참조가 있으니 SQL이 자동 삭제 후보로 돌려주지 않는다.
  equal([retired.has(planPath), catalogFiles.has(planPath)], [true, true]);

  // 내려간 뒤에도 열기·이미지·참조를 바꾸지 않는 자동 저장이 된다.
  equal((await call('GET', { code: codeA, version: 1, image: true })).status, 200);
  const moved = await call('PATCH', { code: codeA, version: 1, body: form(catalogLayout([{ ...sofa, x: 5 }])) });
  equal([moved.status, (await moved.json()).hasImage], [200, true]);
  const same = await call('PATCH', { code: codeA, version: 2, body: form(catalogLayout(), reference()) });
  equal(same.status, 200);
  equal((await call('GET', { code: codeA, version: 3, image: true })).status, 200);

  // 하나를 놓아도 다른 프로젝트가 있으니 파일을 유지한다.
  equal((await call('PATCH', { code: codeA, version: 3, body: form(catalogLayout(), { removeImage: '1' }) })).status, 200);
  equal([catalogFiles.has(planPath), cleaned.has(planPath)], [true, false]);
  equal((await call('GET', { code: codeB, version: 1, image: true })).status, 200);

  // 마지막 참조가 삭제되면 Storage API와 완료 기록으로 정리한다.
  equal((await call('DELETE', { code: codeB, version: 1 })).status, 204);
  equal([catalogFiles.has(planPath), cleaned.has(planPath)], [false, true]);
});

Deno.test('마지막 참조를 놓을 때 Storage 삭제가 실패해도 저장은 성공하고 정리 대기로 남는다', async () => {
  const { call, publish, unlist, catalogFiles, cleaned, hooks, store } = setup();
  publish(planId, planPath);
  await call('POST', { code: codeA, body: form(catalogLayout(), reference()) });
  unlist(planId);
  hooks.catalogRemoveFails = true;
  equal((await call('DELETE', { code: codeA, version: 1 })).status, 204);
  equal([catalogFiles.has(planPath), cleaned.has(planPath)], [true, false]);
  // 운영자 정리 대기열이 같은 후보를 다시 찾을 수 있다.
  equal(await store.isCatalogImageCleanupCandidate(planPath), true);
});

Deno.test('살아 있는 카탈로그 도면의 이미지는 참조가 사라져도 지우지 않는다', async () => {
  const { call, publish, catalogFiles } = setup();
  publish(planId, planPath);
  await call('POST', { code: codeA, body: form(catalogLayout(), reference()) });
  equal((await call('DELETE', { code: codeA, version: 1 })).status, 204);
  equal(catalogFiles.has(planPath), true);
});

Deno.test('새 버전은 다른 경로이며 오래된 경로를 가리키는 새 참조는 409로 거절한다', async () => {
  const { call, rows, publish, catalogPlans, retired } = setup();
  publish(planId, planPath);
  await call('POST', { code: codeA, body: form(catalogLayout(), reference()) });
  // 도면의 이미지가 새 경로로 바뀌면 옛 경로는 퇴역하고 기존 프로젝트의 참조는 그대로다.
  const nextPath = 'admin/plan-v2.png';
  catalogPlans.set(planId, nextPath);
  retired.add(planPath);
  publish(planId, nextPath, png(42));
  equal(rows.get([...rows.keys()][0])?.catalog_image_path, planPath);

  const stale = await call('POST', { code: codeB, body: form(catalogLayout(), reference(planPath)) });
  equal(stale.status, 409);
  equal(await stale.json(), {
    error: '선택한 등록 도면이 더 이상 사용할 수 없어요. 도면을 다시 선택해주세요.',
    code: 'CATALOG_IMAGE_UNAVAILABLE',
  });
  equal(rows.size, 1);
  const fresh = await call('POST', { code: codeB, body: form(catalogLayout(), reference(nextPath)) });
  equal(fresh.status, 201);
  // 기존 프로젝트를 새 버전으로 옮기면 새 경로를 저장한다.
  equal((await call('PATCH', { code: codeA, version: 1, body: form(catalogLayout(), reference(nextPath)) })).status, 200);
  equal([...rows.values()].map(row => row.catalog_image_path), [nextPath, nextPath]);
});

Deno.test('잘못되었거나 오래된 참조 갱신은 409/400이며 프로젝트를 바꾸지 않는다', async () => {
  const { call, files, publish, unlist, rows } = setup();
  publish(planId, planPath);
  await call('POST', { code: codeA, body: form(layout([sofa]), { image: png(1) }) });
  const [privatePath] = [...files.keys()];

  // 내려간 도면 또는 모르는 경로로는 교체할 수 없다. 기존 비공개 도면을 유지한다.
  const missing = await call('PATCH', {
    code: codeA, version: 1, body: form(catalogLayout(), reference('admin/unknown.png')),
  });
  equal([missing.status, (await missing.json()).code], [409, 'CATALOG_IMAGE_UNAVAILABLE']);
  const otherPlan = await call('PATCH', {
    code: codeA, version: 1,
    body: form(catalogLayout([sofa], '22222222-2222-4222-8222-222222222222'), reference(planPath, '22222222-2222-4222-8222-222222222222')),
  });
  equal(otherPlan.status, 409);
  unlist(planId);
  equal((await call('PATCH', { code: codeA, version: 1, body: form(catalogLayout(), reference()) })).status, 409);
  const [row] = [...rows.values()];
  equal([row.version, row.image_path, row.catalog_image_path, [...files.keys()]], [1, privatePath, null, [privatePath]]);

  // 요청 형식 오류: 한쪽 필드만, 형식·레이아웃 불일치, 다른 출처와 혼용
  publish(planId, planPath);
  const bad = async (body: FormData) => (await call('PATCH', { code: codeA, version: 1, body })).status;
  equal(await bad(form(catalogLayout(), { catalogPlanId: planId })), 400);
  equal(await bad(form(catalogLayout(), { catalogImagePath: planPath })), 400);
  equal(await bad(form(catalogLayout(), reference('../admin/plan.png'))), 400);
  equal(await bad(form(catalogLayout(), reference('admin/plan.txt'))), 400);
  equal(await bad(form(catalogLayout(), { catalogPlanId: 'nope', catalogImagePath: planPath })), 400);
  equal(await bad(form(layout([sofa]), reference())), 400); // 레이아웃에 도면 id 없음
  equal(await bad(form(catalogLayout([sofa], '22222222-2222-4222-8222-222222222222'), reference())), 400);
  equal(await bad(form(catalogLayout(), { ...reference(), image: png(3) })), 400);
  equal(await bad(form(catalogLayout(), { ...reference(), removeImage: '1' })), 400);
  equal((await call('POST', { code: codeB, body: form(layout([sofa]), reference()) })).status, 400);
  // 옛 layout 필드로 보낸 참조 저장은 거부되고 어떤 행·파일도 바뀌지 않는다.
  equal(await bad(legacyReferenceForm(catalogLayout(), reference())), 400);
  equal((await call('POST', { code: codeB, body: legacyReferenceForm(catalogLayout(), reference()) })).status, 400);
  equal([row.version, row.image_path, row.catalog_image_path, rows.size, files.size], [1, privatePath, null, 1, 1]);
});

Deno.test('배치만 저장하면 비공개와 카탈로그 도면 출처를 그대로 유지하고 명시 교체만 출처를 바꾼다', async () => {
  const { call, files, publish, rows, catalogFiles } = setup();
  publish(planId, planPath);
  // 카탈로그 참조 프로젝트: 배치만 저장 → 참조 유지
  await call('POST', { code: codeA, body: form(catalogLayout(), reference()) });
  await call('PATCH', { code: codeA, version: 1, body: form(catalogLayout([{ ...sofa, x: 9 }])) });
  const [catalogRow] = [...rows.values()];
  equal([catalogRow.catalog_image_path, catalogRow.image_path, catalogRow.version], [planPath, null, 2]);
  // 비공개 업로드로 교체하면 카탈로그 참조는 해제된다(두 출처 동시 보유 불가).
  const replaced = await call('PATCH', { code: codeA, version: 2, body: form(catalogLayout(), { image: png(7) }) });
  equal(replaced.status, 200);
  equal([catalogRow.catalog_image_path, catalogRow.image_path === null, files.size], [null, false, 1]);
  equal(catalogFiles.has(planPath), true); // 살아 있는 도면의 공개 원본은 그대로
  // 비공개 프로젝트에 참조를 걸면 비공개 파일을 정리한다.
  equal((await call('PATCH', { code: codeA, version: 3, body: form(catalogLayout(), reference()) })).status, 200);
  equal([catalogRow.catalog_image_path, catalogRow.image_path, files.size], [planPath, null, 0]);
  // 명시 제거
  const cleared = await call('PATCH', { code: codeA, version: 4, body: form(catalogLayout(), { removeImage: '1' }) });
  equal((await cleared.json()).hasImage, false);
  equal((await call('GET', { code: codeA, version: 5, image: true })).status, 404);
});

Deno.test('서버 연결 설정이 없으면 503', async () => {
  const handle = createSharedProjectsHandler(() => null);
  equal((await handle(new Request(endpoint, { headers: { 'x-project-code': codeA } }))).status, 503);
});
