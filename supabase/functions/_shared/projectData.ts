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
};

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

export function isProjectLayout(value: unknown): value is ProjectLayout {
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
