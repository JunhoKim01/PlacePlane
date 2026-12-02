import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isProjectLayout } from '../supabase/functions/_shared/projectData.ts';
import {
  readDraftCatalogCalibrations, writeDraftCatalogCalibrations,
} from '../src/catalogCalibrationStorage.ts';

const ID_A = '0b7e5a3c-1111-4222-8333-444455556666';
const ID_B = '0B7E5A3C-1111-4222-8333-444455556667';
const base = { name: '프로젝트', items: [], realWidthMm: 9000, unit: 'cm' };

test('과거 ProjectLayout payload는 그대로 허용한다', () => {
  assert.equal(isProjectLayout(base), true);
});

test('카탈로그 보정 필드는 일반 UUID, 1..10000000 정수, 최대 500개만 허용한다', () => {
  assert.equal(isProjectLayout({ ...base, catalogPlanId: ID_A, catalogCalibrationOverrides: { [ID_A]: 8000, [ID_B]: 1 } }), true);
  assert.equal(isProjectLayout({ ...base, catalogCalibrationOverrides: { [ID_A]: 10_000_000 } }), true);
  assert.equal(isProjectLayout({ ...base, catalogCalibrationOverrides: {} }), true);
  for (const bad of [
    { catalogPlanId: 'not-a-uuid' }, { catalogPlanId: 3 }, { catalogPlanId: null },
    { catalogCalibrationOverrides: null }, { catalogCalibrationOverrides: [] },
    { catalogCalibrationOverrides: { 'nope': 8000 } },
    { catalogCalibrationOverrides: { [ID_A]: 0 } },
    { catalogCalibrationOverrides: { [ID_A]: 1.5 } },
    { catalogCalibrationOverrides: { [ID_A]: 10_000_001 } },
    { catalogCalibrationOverrides: { [ID_A]: '8000' } },
  ]) {
    assert.equal(isProjectLayout({ ...base, ...bad }), false, JSON.stringify(bad));
  }
  const many = (count) => Object.fromEntries(Array.from({ length: count }, (_, index) =>
    [`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, 5000]));
  assert.equal(isProjectLayout({ ...base, catalogCalibrationOverrides: many(500) }), true);
  assert.equal(isProjectLayout({ ...base, catalogCalibrationOverrides: many(501) }), false);
});

function fakeStorage(options = {}) {
  const data = new Map();
  globalThis.localStorage = {
    getItem: key => { if (options.throws) throw new Error('blocked'); return data.get(key) ?? null; },
    setItem: (key, value) => { if (options.throws) throw new Error('quota'); data.set(key, value); },
    removeItem: key => { data.delete(key); },
  };
  return data;
}

test('초안 보정 저장소는 유효한 값만 읽고 쓴다', () => {
  const data = fakeStorage();
  assert.deepEqual(readDraftCatalogCalibrations(), {});
  writeDraftCatalogCalibrations({ [ID_A]: 8000, bad: 5, [ID_B]: 1.5, '00000000-0000-4000-8000-000000000001': 0 });
  assert.deepEqual(readDraftCatalogCalibrations(), { [ID_A]: 8000 });
  data.set([...data.keys()][0], '{"x":1}');
  assert.deepEqual(readDraftCatalogCalibrations(), {});
  data.set([...data.keys()][0], 'not json');
  assert.deepEqual(readDraftCatalogCalibrations(), {});
  writeDraftCatalogCalibrations({});
  assert.equal(data.size, 0);
});

test('초안 보정 저장소는 500개를 넘기지 않고 저장소 예외를 삼킨다', () => {
  const data = fakeStorage();
  const many = Object.fromEntries(Array.from({ length: 600 }, (_, index) =>
    [`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`, 5000]));
  writeDraftCatalogCalibrations(many);
  assert.equal(Object.keys(readDraftCatalogCalibrations()).length, 500);
  data.set([...data.keys()][0], JSON.stringify(many));
  assert.equal(Object.keys(readDraftCatalogCalibrations()).length, 500);

  fakeStorage({ throws: true });
  assert.deepEqual(readDraftCatalogCalibrations(), {});
  assert.doesNotThrow(() => writeDraftCatalogCalibrations({ [ID_A]: 8000 }));
});
