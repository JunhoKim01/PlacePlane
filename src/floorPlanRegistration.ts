import { normalizeCatalogAddress } from './floorPlanCatalog';
import type { CatalogFloorPlan } from './floorPlanCatalog';
import type { CatalogLookupRequest } from '../supabase/functions/_shared/catalogLookup';
import {
  operatorSessionExpiry,
  readCatalogOperatorSession as readStoredSession,
  writeCatalogOperatorSession as writeStoredSession,
} from './catalogOperatorSession';
import type { OperatorSession } from './catalogOperatorSession';
export type { OperatorSession } from './catalogOperatorSession';

const baseUrl = import.meta.env.VITE_SUPABASE_URL?.replace(/\/$/, '');
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const bucket = 'catalog-floor-plans';
const extensions: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export const catalogImageTypes = Object.keys(extensions);

/** 새 도면은 실측 너비(mm)가 필수다. 기존 행의 NULL은 CatalogFloorPlan에서만 허용된다. */
export type CatalogPlanFields = Omit<CatalogFloorPlan, 'id' | 'image_path' | 'real_width_mm'> & { real_width_mm: number };
export type CatalogComplexIdentity = Pick<CatalogFloorPlan, 'complex_name' | 'address'>;

function isRealWidthMm(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 10_000_000;
}

export class RegistrationError extends Error {
  constructor(message: string, readonly signInAgain = false) {
    super(message);
  }
}

function request(path: string, options: RequestInit, session?: OperatorSession): Promise<Response> {
  if (!baseUrl || !publishableKey) throw new RegistrationError('도면 카탈로그가 연결되지 않았습니다.');
  const headers = new Headers(options.headers);
  headers.set('apikey', publishableKey);
  if (session) headers.set('Authorization', `Bearer ${session.accessToken}`);
  return fetch(baseUrl + path, { ...options, headers, credentials: 'omit', cache: 'no-store' });
}

export async function signInCatalogOperator(email: string, password: string): Promise<OperatorSession> {
  const response = await request('/auth/v1/token?grant_type=password', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, password }),
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) {
    const message = response.status === 429 ? '로그인 요청이 많습니다. 잠시 후 다시 시도해주세요.'
      : response.status >= 500 ? '로그인 서버에 연결하지 못했습니다. 잠시 후 다시 시도해주세요.'
      : '로그인하지 못했습니다. 이메일과 비밀번호를 확인해주세요.';
    throw new RegistrationError(message);
  }
  const data = await response.json();
  if (data?.user?.app_metadata?.catalog_operator !== true) {
    throw new RegistrationError('도면 등록 권한이 없는 계정입니다.');
  }
  const expiresAt = operatorSessionExpiry(data ?? {}, Date.now());
  if (typeof data.access_token !== 'string' || data.access_token.length === 0
    || typeof data.user.id !== 'string' || !uuid.test(data.user.id) || expiresAt === null) {
    throw new RegistrationError('운영자 로그인 정보를 읽지 못했습니다.');
  }
  return { userId: data.user.id, accessToken: data.access_token, expiresAt };
}

function sessionStorageOrNull(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.sessionStorage;
  } catch {
    return null;
  }
}

/** 같은 탭에서 새로고침 후 저장된 운영자 세션을 읽는다. 만료·손상·저장소 오류는 null이다. */
export function readCatalogOperatorSession(): OperatorSession | null {
  if (!baseUrl) return null;
  return readStoredSession(sessionStorageOrNull(), baseUrl, Date.now());
}

/** 로그인 세션을 sessionStorage에 저장하거나(null이면 삭제) 저장한다. 권한은 백엔드가 매번 검증한다. */
export function writeCatalogOperatorSession(session: OperatorSession | null): void {
  if (!baseUrl) return;
  writeStoredSession(sessionStorageOrNull(), baseUrl, session);
}

export async function lookupCatalog<T>(session: OperatorSession, lookup: CatalogLookupRequest): Promise<T> {
  const response = await request('/functions/v1/catalog-lookup', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(lookup),
    signal: AbortSignal.timeout(50000),
  }, session);
  const data = await response.json().catch(() => null);
  if (response.status === 401) throw new RegistrationError('로그인이 만료되었습니다. 다시 로그인해주세요.', true);
  if (!response.ok || !data) {
    throw new RegistrationError(typeof data?.error === 'string' ? data.error : '공공데이터 조회를 사용할 수 없습니다.');
  }
  return data as T;
}

export async function updateCatalogComplex(
  session: OperatorSession,
  anchorId: string,
  current: CatalogComplexIdentity,
  updated: CatalogComplexIdentity,
): Promise<number> {
  const response = await request('/rest/v1/rpc/update_floor_plan_complex', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      anchor_id: anchorId, old_name: current.complex_name, old_address: current.address,
      new_name: updated.complex_name, new_address: normalizeCatalogAddress(updated.address),
    }),
    signal: AbortSignal.timeout(10000),
  }, session);
  const data = await response.json().catch(() => null);
  if (response.ok && typeof data === 'number' && Number.isInteger(data) && data > 0) return data;
  if (data?.code === '23505') throw new RegistrationError('같은 이름과 주소로 등록된 단지가 이미 있습니다.');
  if (data?.code === 'P0002') throw new RegistrationError('단지 정보가 이미 변경되었습니다. 새로고침 후 다시 확인해주세요.');
  if (data?.code === '22023') throw new RegistrationError('단지명과 주소의 길이를 확인해주세요.');
  if (response.status === 401) throw new RegistrationError('로그인이 만료되었습니다. 다시 로그인해주세요.', true);
  if (response.status === 403) throw new RegistrationError('단지 수정 권한을 확인해주세요.');
  throw new RegistrationError('단지 수정 결과를 확인하지 못했습니다. 같은 정보로 다시 시도해주세요.');
}

export type CatalogDeleteResult = { deletedCount: number; cleanupPending?: boolean };

async function callCatalogDelete(
  session: OperatorSession,
  body: Record<string, unknown>,
  noun: '단지' | '도면',
): Promise<{ response: Response; data: any }> {
  const response = await request('/functions/v1/catalog-delete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(30_000),
  }, session);
  const data = await response.json().catch(() => null);
  if (response.status === 401) throw new RegistrationError('로그인이 만료되었습니다. 다시 로그인해주세요.', true);
  if (response.status === 403) throw new RegistrationError(`${noun} 삭제 권한을 확인해주세요.`);
  if (response.status === 404) {
    throw new RegistrationError(`${noun} 정보가 이미 변경되었거나 삭제되었습니다. 새로고침 후 다시 확인해주세요.`);
  }
  if (response.status === 400 && typeof data?.error === 'string') throw new RegistrationError(data.error);
  return { response, data };
}

function parseDeleteResult(response: Response, data: any, noun: '단지' | '도면'): CatalogDeleteResult {
  if (response.ok && Number.isInteger(data?.deletedCount) && data.deletedCount > 0
    && (data.cleanupPending === undefined || typeof data.cleanupPending === 'boolean')) {
    return data.cleanupPending ? { deletedCount: data.deletedCount, cleanupPending: true }
      : { deletedCount: data.deletedCount };
  }
  throw new RegistrationError(`${noun} 삭제 결과를 확인하지 못했습니다. 새로고침 후 다시 확인해주세요.`);
}

/** 등록 단지의 모든 도면을 지운다. 파일 정리가 끝나지 않으면 cleanupPending이 true다. */
export async function deleteCatalogComplex(
  session: OperatorSession,
  anchorId: string,
  current: CatalogComplexIdentity,
): Promise<CatalogDeleteResult> {
  if (!uuid.test(anchorId)) throw new RegistrationError('삭제할 단지 정보를 확인해주세요.');
  const { response, data } = await callCatalogDelete(session, {
    anchorId, name: current.complex_name, address: current.address,
  }, '단지');
  return parseDeleteResult(response, data, '단지');
}

/** 지정한 도면 한 장만 지운다. 이름/주소가 저장값과 다르면 삭제되지 않는다. */
export async function deleteCatalogPlan(
  session: OperatorSession,
  planId: string,
  current: CatalogComplexIdentity,
): Promise<CatalogDeleteResult> {
  if (!uuid.test(planId)) throw new RegistrationError('삭제할 도면 정보를 확인해주세요.');
  const { response, data } = await callCatalogDelete(session, {
    scope: 'plan', planId, name: current.complex_name, address: current.address,
  }, '도면');
  return parseDeleteResult(response, data, '도면');
}

/** 정리 대기 중인 삭제 파일을 서버가 한정된 묶음으로 다시 정리한다. 아직 남았으면 cleanupPending이 true다. */
export async function retryCatalogFileCleanup(session: OperatorSession): Promise<{ cleanupPending: boolean }> {
  const { response, data } = await callCatalogDelete(session, { scope: 'cleanup' }, '도면');
  if (response.ok && typeof data?.cleanupPending === 'boolean') return { cleanupPending: data.cleanupPending };
  throw new RegistrationError('파일 정리 결과를 확인하지 못했습니다. 잠시 후 다시 시도해주세요.');
}

export async function registerCatalogPlan(
  session: OperatorSession,
  id: string,
  inputFields: CatalogPlanFields,
  file: File,
): Promise<void> {
  const fields: CatalogPlanFields = { ...inputFields, address: normalizeCatalogAddress(inputFields.address) };
  if (!isRealWidthMm(fields.real_width_mm)) {
    throw new RegistrationError('도면의 실제 너비를 두 점으로 보정한 뒤 등록해주세요.');
  }
  const extension = extensions[file.type];
  if (!extension) throw new RegistrationError('PNG, JPG, WebP, GIF 파일을 선택해주세요.');
  const imagePath = `admin/${id}.${extension}`;
  const imageEndpoint = `/storage/v1/object/${bucket}/${imagePath}`;
  const catalogEndpoint = '/rest/v1/floor_plan_catalog';
  const upload = await request(imageEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': file.type },
    body: file,
    signal: AbortSignal.timeout(60_000),
  }, session);
  if (!upload.ok) {
    const error = await upload.json().catch(() => null);
    const alreadyUploaded = upload.status === 409 || error?.error === 'Duplicate'
      || error?.code === 'ResourceAlreadyExists' || error?.code === 'KeyAlreadyExists';
    if (!alreadyUploaded) throw writeError(upload.status, '도면 이미지를 업로드하지 못했습니다.');
  }

  const insert = await request(catalogEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Prefer: 'return=minimal' },
    body: JSON.stringify({ id, ...fields, image_path: imagePath }),
    signal: AbortSignal.timeout(10_000),
  }, session);
  if (insert.ok) return;

  if (insert.status === 409) {
    const lookup = await request(`${catalogEndpoint}?id=eq.${id}&select=image_path`, {
      signal: AbortSignal.timeout(10_000),
    });
    if (!lookup.ok) throw new RegistrationError('등록 결과를 확인하지 못했습니다. 같은 정보로 다시 시도해주세요.');
    const rows = await lookup.json();
    if (!Array.isArray(rows)) throw new RegistrationError('등록 결과를 읽지 못했습니다. 다시 시도해주세요.');
    if (rows.some(row => row.image_path === imagePath)) return;

    const cleanup = await request(`/storage/v1/object/${bucket}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ prefixes: [imagePath] }),
      signal: AbortSignal.timeout(10_000),
    }, session).catch(() => null);
    const duplicate = '같은 단지명·주소·전용면적·타입의 도면이 이미 등록되어 있습니다.';
    throw new RegistrationError(cleanup?.ok ? duplicate
      : `${duplicate} 업로드한 파일은 Storage에서 확인해주세요.`);
  }

  const failure = await insert.json().catch(() => null);
  if (failure?.code === '23502') throw new RegistrationError('도면의 실제 너비를 두 점으로 보정한 뒤 등록해주세요.');
  if (failure?.code === 'P0003') throw new RegistrationError('이전에 삭제된 도면 파일 경로와 충돌합니다. 새로 등록해주세요.');
  throw writeError(insert.status, '도면 목록에 등록하지 못했습니다.');
}

function writeError(status: number, message: string): RegistrationError {
  if (status === 401) return new RegistrationError('로그인이 만료되었습니다. 다시 로그인해주세요.', true);
  if (status === 403) return new RegistrationError('도면 등록 권한을 확인해주세요.');
  return new RegistrationError(`${message} 같은 정보로 다시 시도해주세요.`);
}
