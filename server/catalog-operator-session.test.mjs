import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  operatorSessionExpiry,
  readCatalogOperatorSession,
  writeCatalogOperatorSession,
} from '../src/catalogOperatorSession.ts';

const userId = '11111111-2222-4333-8444-555555555555';
const otherUserId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
const scope = 'https://project-a.supabase.co';
const now = 1_800_000_000_000;

/** 브라우저 sessionStorage를 흉내 낸 메모리 저장소. */
function fakeStorage() {
  const map = new Map();
  return {
    map,
    getItem: key => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => { map.set(key, String(value)); },
    removeItem: key => { map.delete(key); },
  };
}

function session(overrides = {}) {
  return { userId, accessToken: 'token-123', expiresAt: now + 3_600_000, ...overrides };
}

test('저장한 세션은 새 마운트(같은 저장소)에서 다시 읽힌다', () => {
  const storage = fakeStorage();
  writeCatalogOperatorSession(storage, scope, session());
  assert.deepEqual(readCatalogOperatorSession(storage, scope, now), session());
});

test('저장 형식에는 access token, userId, 만료 시각만 들어간다', () => {
  const storage = fakeStorage();
  writeCatalogOperatorSession(storage, scope, { ...session(), refreshToken: 'secret', password: 'x' });
  const stored = JSON.parse([...storage.map.values()][0]);
  assert.deepEqual(Object.keys(stored).sort(), ['accessToken', 'expiresAt', 'userId']);
});

test('null로 쓰면 저장된 세션을 지운다', () => {
  const storage = fakeStorage();
  writeCatalogOperatorSession(storage, scope, session());
  writeCatalogOperatorSession(storage, scope, null);
  assert.equal(storage.map.size, 0);
  assert.equal(readCatalogOperatorSession(storage, scope, now), null);
});

test('만료된 세션은 null을 돌려주고 항목을 지운다', () => {
  const storage = fakeStorage();
  writeCatalogOperatorSession(storage, scope, session({ expiresAt: now - 1 }));
  assert.equal(readCatalogOperatorSession(storage, scope, now), null);
  assert.equal(storage.map.size, 0);
});

test('만료 시각과 현재 시각이 같으면 만료로 본다', () => {
  const storage = fakeStorage();
  writeCatalogOperatorSession(storage, scope, session({ expiresAt: now }));
  assert.equal(readCatalogOperatorSession(storage, scope, now), null);
});

test('손상된 JSON과 잘못된 필드는 null이고 항목을 지운다', () => {
  const badValues = [
    '{not json',
    'null',
    JSON.stringify({ userId: 'not-a-uuid', accessToken: 't', expiresAt: now + 1000 }),
    JSON.stringify({ userId, accessToken: '', expiresAt: now + 1000 }),
    JSON.stringify({ userId, accessToken: 't', expiresAt: 'soon' }),
    JSON.stringify({ userId, accessToken: 't', expiresAt: now + 0.5 }),
    JSON.stringify({ userId, accessToken: 7, expiresAt: now + 1000 }),
  ];
  for (const raw of badValues) {
    const storage = fakeStorage();
    storage.setItem('placeplane-catalog-operator:' + scope, raw);
    assert.equal(readCatalogOperatorSession(storage, scope, now), null, raw);
    assert.equal(storage.map.size, 0, raw);
  }
});

test('프로젝트(scope)마다 세션이 분리된다', () => {
  const storage = fakeStorage();
  writeCatalogOperatorSession(storage, scope, session());
  writeCatalogOperatorSession(storage, 'https://project-b.supabase.co', session({ userId: otherUserId }));
  assert.equal(readCatalogOperatorSession(storage, scope, now).userId, userId);
  assert.equal(readCatalogOperatorSession(storage, 'https://project-b.supabase.co', now).userId, otherUserId);
  assert.equal(readCatalogOperatorSession(storage, 'https://project-c.supabase.co', now), null);
});

test('저장소가 없거나 접근이 막히면 조용히 null/무시한다', () => {
  assert.equal(readCatalogOperatorSession(null, scope, now), null);
  assert.doesNotThrow(() => writeCatalogOperatorSession(null, scope, session()));

  const denied = {
    getItem() { throw new Error('SecurityError'); },
    setItem() { throw new Error('QuotaExceededError'); },
    removeItem() { throw new Error('SecurityError'); },
  };
  assert.equal(readCatalogOperatorSession(denied, scope, now), null);
  assert.doesNotThrow(() => writeCatalogOperatorSession(denied, scope, session()));
  assert.doesNotThrow(() => writeCatalogOperatorSession(denied, scope, null));
});

test('만료 시각은 expires_at(초)을 우선하고 없으면 expires_in으로 계산한다', () => {
  assert.equal(operatorSessionExpiry({ expires_at: now / 1000 + 60 }, now), (now / 1000 + 60) * 1000);
  assert.equal(operatorSessionExpiry({ expires_in: 3600 }, now), now + 3_600_000);
  assert.equal(operatorSessionExpiry({ expires_at: now / 1000 - 1, expires_in: 3600 }, now), null);
});

test('잘못되었거나 이미 지난 만료 정보는 로그인 실패(null)로 처리한다', () => {
  assert.equal(operatorSessionExpiry({}, now), null);
  assert.equal(operatorSessionExpiry({ expires_at: 'x' }, now), null);
  assert.equal(operatorSessionExpiry({ expires_in: 0 }, now), null);
  assert.equal(operatorSessionExpiry({ expires_in: -5 }, now), null);
  assert.equal(operatorSessionExpiry({ expires_in: Infinity }, now), null);
});
