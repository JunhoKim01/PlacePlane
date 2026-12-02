// 카탈로그 도면별 사용자 보정 너비(mm)의 브라우저 초안 저장소.
// 검증 규칙은 supabase/functions/_shared/projectData.ts의 catalogCalibrationOverrides와 같다.
const STORAGE_KEY = 'furniture-sim-catalog-calibrations';
const MAX_ENTRIES = 500;
const GENERIC_UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

function sanitize(value: unknown): Record<string, number> {
  const result: Record<string, number> = {};
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return result;
  let count = 0;
  for (const [id, width] of Object.entries(value)) {
    if (count >= MAX_ENTRIES) break;
    if (!GENERIC_UUID.test(id) || typeof width !== 'number' || !Number.isInteger(width)
      || width < 1 || width > 10_000_000) continue;
    result[id] = width;
    count++;
  }
  return result;
}

export function readDraftCatalogCalibrations(): Record<string, number> {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    return saved === null ? {} : sanitize(JSON.parse(saved));
  } catch {
    return {};
  }
}

export function writeDraftCatalogCalibrations(values: Record<string, number>): void {
  try {
    const clean = sanitize(values);
    if (Object.keys(clean).length === 0) localStorage.removeItem(STORAGE_KEY);
    else localStorage.setItem(STORAGE_KEY, JSON.stringify(clean));
  } catch {
    // 저장소가 막혔거나 가득 찬 경우에도 편집은 계속한다.
  }
}
