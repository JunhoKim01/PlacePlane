/** 운영자 세션의 브라우저 보관 로직. 권한 판단은 항상 백엔드가 한다. 이 모듈의 결과는 편의용 캐시다. */
export type OperatorSession = { userId: string; accessToken: string; expiresAt: number };

export type SessionStorageLike = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const keyPrefix = 'placeplane-catalog-operator:';

function storageKey(scope: string): string {
  return keyPrefix + scope;
}

/** Auth 응답의 expires_at(epoch 초) 또는 expires_in(초)을 epoch ms로 바꾼다. 유효하지 않으면 null. */
export function operatorSessionExpiry(
  data: { expires_at?: unknown; expires_in?: unknown },
  nowMs: number,
): number | null {
  let expiresAt: number | null = null;
  if (typeof data.expires_at === 'number' && Number.isFinite(data.expires_at)) {
    expiresAt = data.expires_at * 1000;
  } else if (typeof data.expires_in === 'number' && Number.isFinite(data.expires_in)) {
    expiresAt = nowMs + data.expires_in * 1000;
  }
  if (expiresAt === null || !Number.isSafeInteger(Math.floor(expiresAt)) || expiresAt <= nowMs) return null;
  return Math.floor(expiresAt);
}

function parseStored(value: unknown, nowMs: number): OperatorSession | null {
  if (typeof value !== 'object' || value === null) return null;
  const record = value as Record<string, unknown>;
  const { userId, accessToken, expiresAt } = record;
  if (typeof userId !== 'string' || !uuid.test(userId)) return null;
  if (typeof accessToken !== 'string' || accessToken.length === 0) return null;
  if (typeof expiresAt !== 'number' || !Number.isSafeInteger(expiresAt) || expiresAt <= nowMs) return null;
  return { userId, accessToken, expiresAt };
}

/**
 * 저장된 세션을 읽는다. 저장소 접근 실패, 손상된 값, 만료된 값은 모두 null이며
 * 만료·손상된 항목은 지운다.
 */
export function readCatalogOperatorSession(
  storage: SessionStorageLike | null,
  scope: string,
  nowMs: number,
): OperatorSession | null {
  if (!storage) return null;
  const key = storageKey(scope);
  try {
    const raw = storage.getItem(key);
    if (raw === null) return null;
    const session = parseStored(JSON.parse(raw), nowMs);
    if (!session) storage.removeItem(key);
    return session;
  } catch {
    try { storage.removeItem(key); } catch { /* 저장소를 쓸 수 없으면 무시 */ }
    return null;
  }
}

/** session이 null이면 저장된 값을 지운다. 저장소 쓰기 실패는 조용히 무시한다. */
export function writeCatalogOperatorSession(
  storage: SessionStorageLike | null,
  scope: string,
  session: OperatorSession | null,
): void {
  if (!storage) return;
  const key = storageKey(scope);
  try {
    if (session === null) {
      storage.removeItem(key);
      return;
    }
    storage.setItem(key, JSON.stringify({
      userId: session.userId,
      accessToken: session.accessToken,
      expiresAt: session.expiresAt,
    }));
  } catch {
    /* 저장소를 사용할 수 없으면 메모리 세션만 사용한다 */
  }
}
