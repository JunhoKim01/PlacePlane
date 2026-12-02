// 로컬 초안 도면 이미지를 IndexedDB에 한 개 저장한다. 네트워크·object URL은 다루지 않는다.
// 호출자가 복원된 Blob을 디코딩하고 URL 수명을 관리한다.

const DB_NAME = 'placeplane-draft';
const DB_VERSION = 1;
const STORE_NAME = 'floorPlan';
const RECORD_KEY = 'current';
// floorPlanImage.ts의 prepareFloorPlan 계약과 동일하게 유지한다.
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;

/** catalogPlanId·catalogImagePath는 카탈로그에서 고른 도면일 때만 있다. 없는 옛 초안도 그대로 복원된다. */
export type DraftFloorPlan = { blob: Blob; catalogPlanId?: string; catalogImagePath?: string };

type DraftRecord = { blob: Blob; catalogPlanId?: string; catalogImagePath?: string };

const UNAVAILABLE_MESSAGE = '이 브라우저에서는 도면 초안을 저장할 수 없습니다.';
const BLOCKED_MESSAGE = '다른 탭이 도면 저장소를 사용 중입니다. 다른 탭을 닫고 다시 시도해주세요.';
const INVALID_BLOB_MESSAGE = '도면 이미지는 PNG, JPG, WebP 중 하나이고 20MB 이하의 비어 있지 않은 파일이어야 합니다.';

// 모든 읽기/쓰기는 이 큐를 통해 한 번에 하나씩 실행된다 (호출 순서 = 실행 순서).
// 앞선 작업이 실패해도 큐는 계속 진행된다.
let queue: Promise<unknown> = Promise.resolve();
let cachedDb: { factory: IDBFactory; promise: Promise<IDBDatabase> } | null = null;

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
  const run = queue.then(operation);
  queue = run.catch(() => undefined);
  return run;
}

function isStorableBlob(blob: unknown): blob is Blob {
  return blob instanceof Blob && blob.type.startsWith('image/') &&
    blob.size > 0 && blob.size <= MAX_IMAGE_BYTES;
}

function isDraftRecord(value: unknown): value is DraftRecord {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as { blob?: unknown; catalogPlanId?: unknown; catalogImagePath?: unknown };
  return isStorableBlob(record.blob) &&
    (record.catalogPlanId === undefined || typeof record.catalogPlanId === 'string') &&
    (record.catalogImagePath === undefined || typeof record.catalogImagePath === 'string');
}

// 값이 있는 필드만 키로 만든다. 옛 레코드(키 없음)와 새 레코드가 같은 형식으로 읽힌다.
function toRecord(plan: DraftFloorPlan): DraftRecord {
  const record: DraftRecord = { blob: plan.blob };
  if (plan.catalogPlanId !== undefined) record.catalogPlanId = plan.catalogPlanId;
  if (plan.catalogImagePath !== undefined) record.catalogImagePath = plan.catalogImagePath;
  return record;
}

function toPlan(record: DraftRecord): DraftFloorPlan {
  const plan: DraftFloorPlan = { blob: record.blob };
  if (record.catalogPlanId !== undefined) plan.catalogPlanId = record.catalogPlanId;
  if (record.catalogImagePath !== undefined) plan.catalogImagePath = record.catalogImagePath;
  return plan;
}

function openDatabase(factory: IDBFactory): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const request = factory.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) db.createObjectStore(STORE_NAME);
    };
    request.onsuccess = () => {
      const db = request.result;
      // 이미 blocked/error로 거부한 뒤 늦게 열린 연결은 누수 없이 닫는다.
      if (settled) {
        db.close();
        return;
      }
      settled = true;
      resolve(db);
    };
    request.onerror = () => {
      if (settled) return;
      settled = true;
      reject(request.error ?? new Error('도면 저장소를 열 수 없습니다.'));
    };
    request.onblocked = () => {
      if (settled) return;
      settled = true;
      reject(new Error(BLOCKED_MESSAGE));
    };
  });
}

function getDatabase(): Promise<IDBDatabase> {
  // globalThis.indexedDB를 매번 확인해, 팩토리가 바뀌면 캐시를 버리고 다시 연다.
  const factory: IDBFactory | undefined = globalThis.indexedDB;
  if (!factory) return Promise.reject(new Error(UNAVAILABLE_MESSAGE));
  if (cachedDb?.factory === factory) return cachedDb.promise;

  const promise: Promise<IDBDatabase> = openDatabase(factory).then((db) => {
    db.onversionchange = () => {
      // 다른 연결이 스키마를 바꾸려 하면 양보하고, 다음 작업에서 다시 연다.
      db.close();
      if (cachedDb?.promise === promise) cachedDb = null;
    };
    db.onclose = () => {
      // 브라우저가 저장소를 비우는 등 예기치 않게 닫으면 캐시를 버려 다음 작업이 다시 열게 한다.
      if (cachedDb?.promise === promise) cachedDb = null;
    };
    return db;
  });
  cachedDb = { factory, promise };
  promise.catch(() => {
    if (cachedDb?.promise === promise) cachedDb = null;
  });
  return promise;
}

// 트랜잭션이 완전히 커밋(oncomplete)될 때까지 기다린다. 요청 성공만으로는 resolve하지 않는다.
function transact<T>(
  db: IDBDatabase,
  mode: IDBTransactionMode,
  run: (store: IDBObjectStore) => IDBRequest<T>,
): Promise<T | undefined> {
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_NAME, mode);
    let result: T | undefined;
    const request = run(tx.objectStore(STORE_NAME));
    request.onsuccess = () => {
      result = request.result;
    };
    tx.oncomplete = () => resolve(result);
    tx.onerror = () => reject(tx.error ?? new Error('도면 초안 저장 작업이 실패했습니다.'));
    tx.onabort = () => reject(tx.error ?? new Error('도면 초안 저장 작업이 중단되었습니다.'));
  });
}

/** 저장된 초안을 읽는다. 없거나 형식이 맞지 않으면 null. DB 자체 오류는 reject한다. */
export function readDraftFloorPlan(): Promise<DraftFloorPlan | null> {
  return enqueue(async () => {
    const db = await getDatabase();
    const record: unknown = await transact(db, 'readonly', (store) => store.get(RECORD_KEY));
    if (!isDraftRecord(record)) return null;
    return toPlan(record);
  });
}

/**
 * 초안을 저장하거나(plan), 자신의 레코드를 삭제한다(null).
 * IndexedDB 트랜잭션은 원자적이므로 실패하면 이전 레코드가 그대로 남는다.
 */
export async function writeDraftFloorPlan(plan: DraftFloorPlan | null): Promise<void> {
  if (plan !== null) {
    if (!isStorableBlob(plan.blob)) throw new Error(INVALID_BLOB_MESSAGE);
    if (plan.catalogPlanId !== undefined && typeof plan.catalogPlanId !== 'string') {
      throw new Error('도면 카탈로그 ID가 올바르지 않습니다.');
    }
    if (plan.catalogImagePath !== undefined && typeof plan.catalogImagePath !== 'string') {
      throw new Error('도면 카탈로그 경로가 올바르지 않습니다.');
    }
  }
  const record: DraftRecord | null = plan === null ? null : toRecord(plan);

  return enqueue(async () => {
    const db = await getDatabase();
    if (record) {
      await transact(db, 'readwrite', (store) => store.put(record, RECORD_KEY));
    } else {
      await transact(db, 'readwrite', (store) => store.delete(RECORD_KEY));
    }
  });
}
