import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decodeShareCode, encodeShareCode } from '../src/shareCode.ts';

// 기존 공유 코드의 고정 fixture (레거시 식을 독립 실행해 얻은 완성 코드).
// 원본 rows: [["침대",1500,2000,12.3,56.8,90,"#3b82f6"]]
const FIXTURE_CODE = 'FURN-JTVCJTVCJTIyJUVDJUI5JUE4JUVCJThDJTgwJTIyJTJDMTUwMCUyQzIwMDAlMkMxMi4zJTJDNTYuOCUyQzkwJTJDJTIyJTIzM2I4MmY2JTIyJTVEJTVE';

test('한글 fixture를 기존 형식으로 정확히 쓴다 (좌표 소수점 첫째 자리 반올림, ID 제외)', () => {
  const items = [{ id: 'ignored-id', name: '침대', w: 1500, h: 2000, x: 12.34, y: 56.78, rotation: 90, color: '#3b82f6' }];
  assert.equal(encodeShareCode(items), FIXTURE_CODE);
});

test('한글 fixture를 읽고 ID를 새로 생성한다', () => {
  const items = decodeShareCode(FIXTURE_CODE);
  assert.equal(items.length, 1);
  const { id, ...rest } = items[0];
  assert.match(id, /^\d+[0-9a-z]*$/);
  assert.deepEqual(rest, { name: '침대', w: 1500, h: 2000, x: 12.3, y: 56.8, rotation: 90, color: '#3b82f6' });
});

test('여러 항목을 인코딩 후 디코딩하면 필드가 보존되고 ID만 새로 생성된다', () => {
  const original = [
    { id: 'a', name: '소파 (3인용)', w: 2200, h: 900, x: 0, y: 100, rotation: 45, color: '#ef4444' },
    { id: 'b', name: '식탁', w: 1200, h: 800, x: 49.96, y: 0.04, rotation: 0, color: '#10b981' },
  ];
  const decoded = decodeShareCode(encodeShareCode(original));
  assert.equal(decoded.length, 2);
  assert.deepEqual(decoded.map(({ id, ...rest }) => rest), [
    { name: '소파 (3인용)', w: 2200, h: 900, x: 0, y: 100, rotation: 45, color: '#ef4444' },
    { name: '식탁', w: 1200, h: 800, x: 50, y: 0, rotation: 0, color: '#10b981' },
  ]);
  for (const item of decoded) {
    assert.equal(typeof item.id, 'string');
    assert.notEqual(item.id, '');
    assert.notEqual(item.id, 'a');
    assert.notEqual(item.id, 'b');
  }
});

test('빈 배열은 빈 목록으로 왕복한다', () => {
  const code = encodeShareCode([]);
  assert.equal(code, `FURN-${btoa('%5B%5D')}`);
  assert.deepEqual(decodeShareCode(code), []);
});

test('FURN- 접두사가 없으면 거부한다', () => {
  assert.throws(() => decodeShareCode(FIXTURE_CODE.slice(5)), { message: '유효하지 않은 코드입니다.' });
});

test('배열이 아닌 payload는 거부한다', () => {
  const code = `FURN-${btoa(encodeURIComponent('{"name":"침대"}'))}`;
  assert.throws(() => decodeShareCode(code), { message: '잘못된 구조입니다.' });
});

test('행 길이가 7이 아니면 거부한다', () => {
  const code = `FURN-${btoa(encodeURIComponent('[["침대",1500,2000,12.3,56.8,90]]'))}`;
  assert.throws(() => decodeShareCode(code), { message: '데이터 규격 오류' });
});

test('base64가 아니거나 percent 인코딩이 깨진 코드는 예외를 던진다', () => {
  assert.throws(() => decodeShareCode('FURN-!!!'));
  assert.throws(() => decodeShareCode(`FURN-${btoa('%E9')}`));
});
