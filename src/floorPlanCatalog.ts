export type CatalogFloorPlan = {
  id: string;
  complex_name: string;
  /** 주소가 없는 단지는 null. 공백만 있는 값은 null로 읽고, 그 밖의 저장된 값은 공백 포함 그대로다. */
  address: string | null;
  plan_type: string;
  exclusive_area_m2: number;
  image_path: string;
  real_width_mm: number | null;
};

const baseUrl = import.meta.env.VITE_SUPABASE_URL?.replace(/\/$/, '');
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const imagePath = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:png|jpe?g|webp|gif)$/;

export const catalogEnabled = Boolean(baseUrl && publishableKey);
export const CATALOG_QUERY_LIMIT = 80;
export const CATALOG_RESULT_LIMIT = 30;

/** 신규 입력 전용: 앞뒤 공백을 제거하고, 빈 값은 null이다. 저장된 옛 값을 바꾸는 데 쓰지 않는다. */
export function normalizeCatalogAddress(address: string | null | undefined): string | null {
  const trimmed = address?.trim();
  return trimmed ? trimmed : null;
}

/** 읽기 전용: 공백만 있는 값은 null, 그 밖의 값은 저장된 그대로 둔다(옛 공백 포함 정체성 보존). */
function readCatalogAddress(address: string | null): string | null {
  return address === null || address.trim() === '' ? null : address;
}

function isCatalogPlan(value: unknown): value is CatalogFloorPlan {
  if (value === null || typeof value !== 'object') return false;
  const row = value as Record<string, unknown>;
  return typeof row.id === 'string'
    && typeof row.complex_name === 'string' && (row.address === null || typeof row.address === 'string')
    && typeof row.plan_type === 'string'
    && typeof row.exclusive_area_m2 === 'number' && Number.isFinite(row.exclusive_area_m2) && row.exclusive_area_m2 > 0
    && typeof row.image_path === 'string' && imagePath.test(row.image_path)
    && (row.real_width_mm === null || (typeof row.real_width_mm === 'number' && Number.isInteger(row.real_width_mm)
      && row.real_width_mm >= 1 && row.real_width_mm <= 10_000_000));
}

export async function searchFloorPlanCatalog(term: string, signal: AbortSignal): Promise<CatalogFloorPlan[]> {
  if (!catalogEnabled) throw new Error('단지 검색이 연결되지 않았습니다.');
  const response = await fetch(`${baseUrl}/rest/v1/rpc/search_floor_plan_catalog`, {
    method: 'POST',
    headers: { apikey: publishableKey, 'Content-Type': 'application/json' },
    body: JSON.stringify({ term }),
    signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    credentials: 'omit',
  });
  if (!response.ok) throw new Error('단지 검색에 실패했습니다. 잠시 후 다시 시도해주세요.');
  return readCatalogPlans(response);
}

export async function listFloorPlanCatalog(signal: AbortSignal): Promise<CatalogFloorPlan[]> {
  if (!catalogEnabled) throw new Error('도면 카탈로그가 연결되지 않았습니다.');
  const plans: CatalogFloorPlan[] = [];
  const pageSize = 100;
  const query = new URLSearchParams({
    select: 'id,complex_name,address,plan_type,exclusive_area_m2,image_path,real_width_mm',
    order: 'id.asc',
    limit: String(pageSize),
  });

  while (true) {
    const response = await fetch(`${baseUrl}/rest/v1/floor_plan_catalog?${query}`, {
      headers: { apikey: publishableKey },
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      credentials: 'omit',
    });
    if (!response.ok) throw new Error('등록 도면을 불러오지 못했습니다.');
    const page = await readCatalogPlans(response);
    const lastPlan = page.at(-1);
    if (!lastPlan) return plans;
    plans.push(...page);
    if (page.length < pageSize) return plans;
    query.set('id', `gt.${lastPlan.id}`);
  }
}

async function readCatalogPlans(response: Response): Promise<CatalogFloorPlan[]> {
  const results: unknown = await response.json();
  if (!Array.isArray(results) || !results.every(isCatalogPlan)) throw new Error('도면 목록을 읽을 수 없습니다.');
  return results.map(plan => ({ ...plan, address: readCatalogAddress(plan.address) }));
}

export function getCatalogImageUrl(plan: CatalogFloorPlan): string {
  if (!baseUrl || !imagePath.test(plan.image_path)) throw new Error('등록된 도면 주소를 읽을 수 없습니다.');
  return `${baseUrl}/storage/v1/object/public/catalog-floor-plans/${plan.image_path}`;
}

export async function getCatalogImage(plan: CatalogFloorPlan, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(getCatalogImageUrl(plan), {
    signal: AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    credentials: 'omit',
  });
  if (!response.ok) throw new Error('등록된 도면 이미지를 가져오지 못했습니다.');
  return response.blob();
}

export type ApartmentMatch = { id: string; name: string; address: string | null };
export type ApartmentType = { name: string; area: string; plans: CatalogFloorPlan[] };

const apartmentTimeoutMs = 15_000;
const apartmentSearchLimit = 31;
const apartmentIdPattern = /^[0-9]{8,20}$/;
const apartmentAreaPattern = /^(?:0|[1-9]\d{0,4})(?:\.\d{1,6})?$/;

const apartmentResponseError = () => new Error('아파트 정보 응답 형식이 올바르지 않습니다.');

function asApartmentRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw apartmentResponseError();
  return value as Record<string, unknown>;
}

function asApartmentText(value: unknown, maxLength: number): string {
  if (typeof value !== 'string') throw apartmentResponseError();
  const text = value.trim();
  if (text.length === 0 || text.length > maxLength) throw apartmentResponseError();
  return text;
}

async function postApartmentRpc(name: string, body: Record<string, string>, signal: AbortSignal): Promise<unknown> {
  if (!catalogEnabled) throw new Error('아파트 정보 기능이 설정되지 않았습니다.');
  const combined = AbortSignal.any([signal, AbortSignal.timeout(apartmentTimeoutMs)]);
  let response: Response;
  try {
    response = await fetch(`${baseUrl}/rest/v1/rpc/${name}`, {
      method: 'POST',
      credentials: 'omit',
      headers: { apikey: publishableKey, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: combined,
    });
  } catch (error) {
    if (signal.aborted) throw error;
    throw new Error('아파트 정보를 불러오지 못했습니다. 네트워크 상태를 확인해 주세요.');
  }
  if (!response.ok) throw new Error('단지 정보를 불러오지 못했습니다. 잠시 후 다시 시도해주세요.');
  try {
    return await response.json();
  } catch {
    throw apartmentResponseError();
  }
}

export async function searchApartmentDirectory(term: string, signal: AbortSignal): Promise<ApartmentMatch[]> {
  const query = term.trim();
  if (!/[가-힣A-Za-z0-9]/.test(query)) return [];
  if (query.length > 100) throw new Error('검색어가 너무 깁니다.');
  const raw = await postApartmentRpc('apartment_directory_search', { term: query }, signal);
  if (!Array.isArray(raw) || raw.length > apartmentSearchLimit) throw apartmentResponseError();
  return raw.map((item): ApartmentMatch => {
    const row = asApartmentRecord(item);
    const id = asApartmentText(row.id, 64);
    if (!apartmentIdPattern.test(id)) throw apartmentResponseError();
    return {
      id,
      name: asApartmentText(row.name, 120),
      address: row.address === null ? null : asApartmentText(row.address, 200),
    };
  });
}

export async function listApartmentTypes(id: string, signal: AbortSignal): Promise<ApartmentType[]> {
  if (!apartmentIdPattern.test(id)) throw new Error('아파트 식별자가 올바르지 않습니다.');
  const raw = await postApartmentRpc('apartment_directory_types_for', { target_id: id }, signal);
  if (!Array.isArray(raw)) throw apartmentResponseError();
  return raw.map((item): ApartmentType => {
    const row = asApartmentRecord(item);
    const area = asApartmentText(row.area, 20);
    if (!apartmentAreaPattern.test(area) || Number(area) <= 0) throw apartmentResponseError();
    const plans = row.plans;
    if (!Array.isArray(plans)) throw apartmentResponseError();
    const validPlans = plans.map((plan): CatalogFloorPlan => {
      if (!isCatalogPlan(plan)) throw apartmentResponseError();
      return { ...plan, address: readCatalogAddress(plan.address) };
    });
    return { name: asApartmentText(row.name, 80), area, plans: validPlans };
  });
}
