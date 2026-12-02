export type Unit = 'cm' | 'mm';

export type FurnitureItem = {
  id: string;
  name: string;
  w: number;
  h: number;
  x: number;
  y: number;
  rotation: number;
  color: string;
};

export type ProjectLayout = {
  name: string;
  items: FurnitureItem[];
  realWidthMm: number;
  unit: Unit;
  /** 카탈로그에서 가져온 도면의 id. 과거 프로젝트에는 없다. */
  catalogPlanId?: string;
  /** 카탈로그 도면 id별 사용자 보정 너비(mm). 과거 프로젝트에는 없다. */
  catalogCalibrationOverrides?: Record<string, number>;
};

export const MAX_CATALOG_CALIBRATIONS = 500;
const GENERIC_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

export type ProjectRevision = { version: number; updatedAt: string };

export const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
export const PROJECT_CODE = /^[0-9a-f]{48}$/;
export const PROJECT_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numberIn(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max;
}

function isFurnitureItem(value: unknown): value is FurnitureItem {
  return isObject(value)
    && typeof value.id === 'string' && value.id.length > 0 && value.id.length <= 128
    && typeof value.name === 'string' && value.name.trim().length > 0 && value.name.length <= 200
    && numberIn(value.w, 1, 10_000_000) && numberIn(value.h, 1, 10_000_000)
    && numberIn(value.x, 0, 100) && numberIn(value.y, 0, 100)
    && numberIn(value.rotation, -Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER)
    && typeof value.color === 'string' && /^#[0-9a-f]{6}$/i.test(value.color);
}

function isCatalogCalibrationOverrides(value: unknown): value is Record<string, number> {
  if (!isObject(value)) return false;
  const entries = Object.entries(value);
  return entries.length <= MAX_CATALOG_CALIBRATIONS
    && entries.every(([id, width]) => GENERIC_UUID.test(id) && numberIn(width, 1, 10_000_000) && Number.isInteger(width));
}

export function isProjectLayout(value: unknown): value is ProjectLayout {
  if (isObject(value)
    && ((value.catalogPlanId !== undefined && (typeof value.catalogPlanId !== 'string' || !GENERIC_UUID.test(value.catalogPlanId)))
      || (value.catalogCalibrationOverrides !== undefined && !isCatalogCalibrationOverrides(value.catalogCalibrationOverrides)))) {
    return false;
  }
  if (!isObject(value)
    || typeof value.name !== 'string' || !value.name.trim() || value.name.length > 100
    || !numberIn(value.realWidthMm, 1, 10_000_000) || (value.unit !== 'cm' && value.unit !== 'mm')
    || !Array.isArray(value.items) || value.items.length > 500 || !value.items.every(isFurnitureItem)) {
    return false;
  }
  return new Set(value.items.map(item => item.id)).size === value.items.length;
}

export function isProjectVersion(value: unknown): value is number {
  return numberIn(value, 1, 2_147_483_647) && Number.isInteger(value);
}
