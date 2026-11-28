import { XMLParser } from 'npm:fast-xml-parser@5.12.1';
import { provinces } from '../_shared/catalogLookup.ts';
import type { AddressCandidate, ComplexCandidate } from '../_shared/catalogLookup.ts';

const parser = new XMLParser({ parseTagValue: false, processEntities: false });
const origin = 'https://apis.data.go.kr/1613000/';
const headers = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Cache-Control': 'no-store',
};
const complexPageSize = 1000;
const tradePageSize = 100;
type Row = Record<string, unknown>;
type Page = { rows: Row[]; total: number; size: number };
class UpstreamError extends Error {
  constructor(readonly code: string, readonly httpStatus: number) {
    super('Public data upstream error');
  }
}

function object(value: unknown): Row | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Row : null;
}

function value(row: Row, field: string): string {
  return typeof row[field] === 'string' ? row[field].trim() : '';
}

function normalized(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/\s/g, '');
}

function respond(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers });
}

async function page(endpoint: string, params: Record<string, string>, key: string, number: number, pageSize: number): Promise<Page> {
  const query = new URLSearchParams({ ...params, serviceKey: key, pageNo: String(number), numOfRows: String(pageSize) });
  const response = await fetch(origin + endpoint + '?' + query, { signal: AbortSignal.timeout(6500), redirect: 'error' })
    .catch(() => { throw new UpstreamError('network', 0); });
  const text = await response.text();
  let raw: unknown;
  try {
    raw = text.trimStart().startsWith('<') ? parser.parse(text) : JSON.parse(text);
  } catch {
    throw new UpstreamError('format', response.status);
  }
  const envelope = object(raw)?.response ?? raw;
  const head = object(object(envelope)?.header);
  const body = object(object(envelope)?.body);
  const gateway = object(object(object(raw)?.OpenAPI_ServiceResponse)?.cmmMsgHeader);
  const reported = String(head?.resultCode ?? gateway?.returnReasonCode ?? object(raw)?.code ?? '');
  const result = /^\d{1,3}$/.test(reported) ? reported : 'provider';
  if (!response.ok) throw new UpstreamError(result, response.status);
  if (/^0{1,2}3$/.test(result)) return { rows: [], total: 0, size: pageSize };
  if (!body || !/^0{1,3}$/.test(result)) throw new UpstreamError(result, response.status);
  const total = Number(body.totalCount);
  if (total === 0) return { rows: [], total: 0, size: pageSize };
  const size = Number(body.numOfRows);
  if (!Number.isInteger(total) || total < 0 || !Number.isInteger(size) || size < 1) {
    throw new UpstreamError('pagination', response.status);
  }
  const items = object(body.items) ? object(body.items)?.item : body.items;
  const rows = (Array.isArray(items) ? items : items ? [items] : []).map(object);
  if (rows.some(row => row === null) || (total > (number - 1) * size && !rows.length)) {
    throw new UpstreamError('items', response.status);
  }
  return { total, size, rows: rows as Row[] };
}

async function allPages(endpoint: string, params: Record<string, string>, key: string, pageSize: number): Promise<Row[]> {
  const first = await page(endpoint, params, key, 1, pageSize);
  const pages = Math.ceil(first.total / first.size);
  if (pages > 32) throw new UpstreamError('page_limit', 200);
  const rows = first.rows;
  for (let start = 2; start <= pages; start += 4) {
    const batch = await Promise.all(Array.from({ length: Math.min(4, pages - start + 1) },
      (_, index) => page(endpoint, params, key, start + index, pageSize)));
    for (const result of batch) rows.push(...result.rows);
  }
  return rows;
}

async function complexes(province: string, name: string, key: string): Promise<ComplexCandidate[]> {
  const rows = await allPages('AptListService4/getSidoAptList4', { sidoCode: province }, key, complexPageSize);
  const candidates = new Map<string, ComplexCandidate>();
  const query = normalized(name);
  for (const row of rows) {
    const code = value(row, 'kaptCode');
    const name = value(row, 'kaptName');
    const district = value(row, 'bjdCode').slice(0, 5);
    if (!code || !normalized(name).includes(query) || !/^\d{5}$/.test(district)) continue;
    const dong = [value(row, 'as3'), value(row, 'as4')].filter(Boolean).join(' ');
    const region = [value(row, 'as1'), value(row, 'as2'), dong].filter(Boolean).join(' ');
    candidates.set(code, { code, name, district, dong, region });
  }
  return [...candidates.values()].sort((a, b) =>
    Number(normalized(b.name) === query) - Number(normalized(a.name) === query)
    || a.name.localeCompare(b.name, 'ko') || a.region.localeCompare(b.region, 'ko'),
  ).slice(0, 30);
}

function recentMonths(now = Date.now()): string[] {
  const korea = new Date(now + 9 * 3600_000);
  return Array.from({ length: 6 }, (_, index) => {
    const month = new Date(Date.UTC(korea.getUTCFullYear(), korea.getUTCMonth() - index, 1));
    return `${month.getUTCFullYear()}${String(month.getUTCMonth() + 1).padStart(2, '0')}`;
  });
}

async function areas(complex: ComplexCandidate, key: string): Promise<{ addresses: AddressCandidate[]; failedMonths: string[] }> {
  const endpoint = 'RTMSDataSvcAptTrade/getRTMSDataSvcAptTrade';
  const months = recentMonths();
  const rows: Row[] = [];
  const failures: { month: string; error: unknown }[] = [];
  for (let start = 0; start < months.length; start += 2) {
    const requested = months.slice(start, start + 2);
    const batch = await Promise.allSettled(requested.map(month =>
      allPages(endpoint, { LAWD_CD: complex.district, DEAL_YMD: month }, key, tradePageSize),
    ));
    batch.forEach((result, index) => {
      if (result.status === 'fulfilled') rows.push(...result.value);
      else failures.push({ month: requested[index], error: result.reason });
    });
  }
  if (failures.length === months.length) throw failures[0].error;
  const groups = new Map<string, Map<number, string>>();
  for (const row of rows) {
    if (normalized(value(row, 'aptNm')) !== normalized(complex.name)
      || normalized(value(row, 'umdNm')) !== normalized(complex.dong)
      || value(row, 'cdealType') || value(row, 'cdealDay')) continue;
    const lot = value(row, 'jibun');
    const area = value(row, 'excluUseAr');
    if (!/^\d+(?:-\d+)?$/.test(lot) || !/^\d{1,5}(?:\.\d{1,6})?$/.test(area)
      || Number(area) < 0.01 || Number(area) > 99999.99) continue;
    const address = `${complex.region} ${lot}`;
    const group = groups.get(address) ?? new Map<number, string>();
    group.set(Number(area), area);
    groups.set(address, group);
  }
  const addresses = [...groups].sort(([a], [b]) => a.localeCompare(b, 'ko', { numeric: true }))
    .map(([address, values]) => ({ address, areas: [...values].sort(([a], [b]) => a - b).map(([, text]) => text) }));
  return { addresses, failedMonths: failures.map(failure => failure.month) };
}

function validComplex(input: unknown): input is ComplexCandidate {
  const row = object(input);
  return !!row && /^\d{5}$/.test(value(row, 'district'))
    && ['name', 'region', 'dong'].every(field => value(row, field).length > 0 && value(row, field).length <= 120);
}

export async function handleCatalogLookup(request: Request): Promise<Response> {
  if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
  if (request.method !== 'POST') return respond({ error: '지원하지 않는 요청입니다.' }, 405);
  const authorization = request.headers.get('Authorization');
  if (!authorization?.startsWith('Bearer ')) return respond({ error: '운영자 로그인이 필요합니다.' }, 401);
  try {
    const project = Deno.env.get('SUPABASE_URL');
    const publicKeys = JSON.parse(Deno.env.get('SUPABASE_PUBLISHABLE_KEYS') ?? '{}');
    const apiKey = publicKeys.default ?? Deno.env.get('SUPABASE_ANON_KEY');
    if (!project || !apiKey) return respond({ error: '조회 서비스 설정을 확인해주세요.' }, 503);
    const auth = await fetch(`${project}/auth/v1/user`, {
      headers: { apikey: apiKey, Authorization: authorization },
      signal: AbortSignal.timeout(6000),
      redirect: 'error',
    });
    if (!auth.ok) return respond({ error: '운영자 로그인을 다시 확인해주세요.' }, auth.status >= 500 ? 503 : 401);
    const user = await auth.json();
    if (user?.app_metadata?.catalog_operator !== true) return respond({ error: '도면 등록 권한이 필요합니다.' }, 403);

    const rawKey = Deno.env.get('MOLIT_SERVICE_KEY')?.trim();
    if (!rawKey) return respond({ error: '공공데이터 API 키가 아직 설정되지 않았습니다.' }, 503);
    const key = rawKey.includes('%') ? decodeURIComponent(rawKey) : rawKey;
    const body = object(await request.json().catch(() => null));
    if (body?.action === 'complexes') {
      const province = value(body, 'province');
      const name = value(body, 'name');
      if (provinces.some(([code]) => code === province) && normalized(name).length >= 2 && name.length <= 120) {
        return respond({ complexes: await complexes(province, name, key) });
      }
    }
    if (body?.action === 'areas' && validComplex(body.complex)) {
      return respond(await areas(body.complex, key));
    }
    return respond({ error: '지역과 단지명을 확인해주세요.' }, 400);
  } catch (error) {
    if (error instanceof UpstreamError) {
      return respond({
        error: '공공데이터 제공기관에서 조회를 완료하지 못했습니다.',
        upstream: { code: error.code, status: error.httpStatus },
      }, 502);
    }
    return respond({ error: '공공데이터 조회에 실패했습니다. API 활용신청과 키를 확인하거나 다시 시도해주세요.' }, 502);
  }
}
