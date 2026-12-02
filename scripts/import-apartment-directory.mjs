import { randomUUID } from 'node:crypto';
import { link, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';

const MAX_INPUT_BYTES = 50 * 1024 * 1024;
const MAX_FIELD_CHARS = 4000;
const MAX_ROWS = 500000;
const CHUNK = 200;
const ID_PATTERN = /^[0-9]{8,20}$/;
const LEGAL_SIDO = /(?:특별시|광역시|특별자치시|특별자치도|도)$/;
const REQUIRED_DIRECTORY = ['단지고유번호', '주소', '단지명_공시가격', '단지명_건축물대장', '단지명_도로명주소', '단지종류'];
const REQUIRED_LH = ['단지명', '도로명주소', '형명', '공급면적(전용)'];
const USAGE = '사용법: node scripts/import-apartment-directory.mjs complexes.csv myhome.csv output.sql [--overwrite]';

export function decodeCsvBuffer(buffer) {
  if (!(buffer instanceof Uint8Array)) throw new TypeError('CSV 입력은 바이트여야 합니다.');
  if (buffer.byteLength > MAX_INPUT_BYTES) throw new RangeError('CSV 파일이 너무 큽니다.');
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buffer).replace(/^\uFEFF/, '');
  } catch {
    try {
      return new TextDecoder('euc-kr', { fatal: true }).decode(buffer);
    } catch {
      throw new SyntaxError('CSV 인코딩을 UTF-8 또는 CP949로 읽을 수 없습니다.');
    }
  }
}

export function parseCsv(text) {
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;
  let closed = false;
  let i = 0;
  const pushField = () => {
    if (field.length > MAX_FIELD_CHARS) throw new RangeError('CSV 필드가 너무 깁니다.');
    row.push(field);
    field = '';
    closed = false;
  };
  const pushRow = () => {
    pushField();
    if (rows.length >= MAX_ROWS) throw new RangeError('CSV 행 수가 제한을 넘었습니다.');
    if (row.length > 1 || row[0] !== '') rows.push(row);
    row = [];
  };
  while (i < text.length) {
    const ch = text[i];
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i += 2; continue; }
      if (ch === '"') { quoted = false; closed = true; }
      else field += ch;
      i++;
      continue;
    }
    if (closed && ch !== ',' && ch !== '\r' && ch !== '\n') throw new SyntaxError('CSV 따옴표 뒤에 잘못된 문자가 있습니다.');
    if (ch === '"') {
      if (field !== '') throw new SyntaxError('CSV 따옴표 위치가 잘못되었습니다.');
      quoted = true;
    } else if (ch === ',') pushField();
    else if (ch === '\r' || ch === '\n') {
      pushRow();
      if (ch === '\r' && text[i + 1] === '\n') i++;
    } else field += ch;
    i++;
  }
  if (quoted) throw new SyntaxError('CSV 따옴표가 닫히지 않았습니다.');
  if (field !== '' || row.length > 0 || closed) pushRow();
  return rows;
}

export function parseCsvRecords(text) {
  const [header, ...body] = parseCsv(text);
  if (!header) return [];
  return body.map((cells) =>
    Object.fromEntries(header.map((key, index) => [key.trim(), (cells[index] ?? '').trim()])));
}

export const cleanText = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
export const normalizeKey = (value) => cleanText(value).normalize('NFC').toLowerCase().replace(/\s/g, '');
const isFullRoad = (value) => LEGAL_SIDO.test(cleanText(value).split(' ')[0] ?? '');
const roadKeyOf = (value) => (isFullRoad(value) ? normalizeKey(value) : null);

export function regionPrefix(legal) {
  const tokens = cleanText(legal).split(' ');
  if (!LEGAL_SIDO.test(tokens[0] ?? '')) return null;
  const parts = [tokens[0]];
  for (const token of tokens.slice(1)) {
    if (!/(?:시|군|구|읍|면)$/.test(token)) break;
    parts.push(token);
  }
  return parts.join(' ');
}

export function fullRoadAddress(prefix, road) {
  const value = cleanText(road);
  if (!value) return '';
  if (!prefix || isFullRoad(value)) return value;
  const prefixTokens = prefix.split(' ');
  const roadTokens = value.split(' ');
  let overlap = 0;
  for (let k = Math.min(prefixTokens.length, roadTokens.length); k > 0; k--) {
    if (prefixTokens.slice(-k).join(' ') === roadTokens.slice(0, k).join(' ')) { overlap = k; break; }
  }
  return [...prefixTokens, ...roadTokens.slice(overlap)].join(' ');
}

export function parseArea(value) {
  const text = cleanText(value);
  if (!/^\d{1,5}(?:\.\d{1,6})?$/.test(text) || Number(text) <= 0) return null;
  return Number(text).toFixed(6);
}

export function canonicalType(value) {
  const text = cleanText(value).toUpperCase();
  return /^[0-9A-Z][0-9A-Z._/-]{0,19}$/.test(text) ? text : null;
}

export function buildApartmentDirectory({ directoryRows = [], lhRows = [] }) {
  const stats = {
    directoryRows: directoryRows.length, directoryTypeOneRows: 0, invalidId: 0, duplicateDropped: 0,
    nameless: 0, apartments: 0, lhRows: lhRows.length, lhSkipped: 0, lhUnmatched: 0,
    lhAmbiguous: 0, types: 0, typeDuplicates: 0,
  };
  const entries = new Map();
  for (const row of directoryRows) {
    if (cleanText(row['단지종류']) !== '1') continue;
    stats.directoryTypeOneRows++;
    const id = cleanText(row['단지고유번호']);
    if (!ID_PATTERN.test(id)) { stats.invalidId++; continue; }
    if (entries.has(id)) { stats.duplicateDropped++; continue; }
    const addressLegal = cleanText(row['주소']) || null;
    const roadAddress = fullRoadAddress(regionPrefix(addressLegal), row['도로명주소']) || null;
    const names = [...new Set([row['단지명_건축물대장'], row['단지명_공시가격'], row['단지명_도로명주소']].map(cleanText).filter(Boolean))];
    if (names.length === 0 && !roadAddress && !addressLegal) { stats.invalidId++; continue; }
    const nameless = names.length === 0;
    if (nameless) {
      stats.nameless++;
      names.push(`${roadAddress ?? addressLegal} 단지`);
    }
    const [name, ...aliases] = names;
    entries.set(id, {
      id, name, addressLegal, roadAddress, aliases, nameless,
      nameKeys: nameless ? [] : names.map(normalizeKey),
      roadKey: roadKeyOf(roadAddress),
    });
  }

  const index = new Map();
  for (const entry of entries.values()) {
    if (entry.nameless || !entry.roadKey) continue;
    for (const key of entry.nameKeys) {
      const indexKey = `${key}\u0000${entry.roadKey}`;
      if (!index.has(indexKey)) index.set(indexKey, new Set());
      index.get(indexKey).add(entry.id);
    }
  }

  const types = new Map();
  for (const row of lhRows) {
    const name = normalizeKey(row['단지명']);
    const rKey = roadKeyOf(row['도로명주소']);
    const area = parseArea(row['공급면적(전용)']);
    const type = canonicalType(row['형명']);
    if (!name || !rKey || !area || !type) { stats.lhSkipped++; continue; }
    const ids = index.get(`${name}\u0000${rKey}`);
    if (!ids) { stats.lhUnmatched++; continue; }
    if (ids.size > 1) { stats.lhAmbiguous++; continue; }
    const [id] = ids;
    const key = `${id}\u0000${type}\u0000${area}`;
    if (types.has(key)) { stats.typeDuplicates++; continue; }
    types.set(key, { apartmentId: id, name: type, area, source: 'LH' });
  }

  const apartments = [...entries.values()].map(({ id, name, addressLegal, roadAddress, aliases }) =>
    ({ id, name, addressLegal, roadAddress, aliases }));
  stats.apartments = apartments.length;
  stats.types = types.size;
  return { apartments, types: [...types.values()], stats };
}

const sqlText = (value) => {
  if (value === null || value === undefined) return 'null';
  const text = String(value);
  if (text.includes('\0')) throw new RangeError('NUL 문자는 SQL에 쓸 수 없습니다.');
  return `'${text.replaceAll("'", "''")}'`;
};
const sqlTextArray = (values) =>
  values.length > 0 ? `array[${values.map(sqlText).join(', ')}]::text[]` : `'{}'::text[]`;
const chunks = (items, size) => {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size));
  return out;
};

export function buildImportSql({ apartments, types }) {
  const lines = ['begin;', 'set local standard_conforming_strings = on;'];
  for (const part of chunks(apartments, CHUNK)) {
    lines.push('insert into public.apartment_directory (id, name, address_legal, road_address, aliases, source) values');
    lines.push(part.map((a) => `  (${[sqlText(a.id), sqlText(a.name), sqlText(a.addressLegal), sqlText(a.roadAddress), sqlTextArray(a.aliases), sqlText('reb')].join(', ')})`).join(',\n'));
    lines.push("on conflict (id) do update set name = excluded.name, address_legal = excluded.address_legal, road_address = excluded.road_address, aliases = excluded.aliases where public.apartment_directory.source = 'reb';");
  }
  for (const part of chunks(types, CHUNK)) {
    lines.push('insert into public.apartment_directory_types (apartment_id, name, area, source) values');
    lines.push(part.map((t) => `  (${[sqlText(t.apartmentId), sqlText(t.name), `${t.area}::numeric`, sqlText(t.source)].join(', ')})`).join(',\n'));
    lines.push('on conflict do nothing;');
  }
  lines.push('commit;');
  return `${lines.join('\n')}\n`;
}

export async function writeFileAtomic(target, content, { overwrite = false } = {}) {
  const temp = join(dirname(target), `.${basename(target)}.${randomUUID()}.tmp`);
  try {
    await writeFile(temp, content, { encoding: 'utf8', flag: 'wx' });
    if (overwrite) await rename(temp, target);
    else await link(temp, target);
  } catch (error) {
    if (!overwrite && error?.code === 'EEXIST') throw new Error(`이미 파일이 있습니다: ${target} (덮어쓰려면 --overwrite)`);
    throw error;
  } finally {
    await rm(temp, { force: true });
  }
}

function assertHeaders(records, required, label) {
  const keys = new Set(Object.keys(records[0] ?? {}));
  const missing = required.filter((key) => !keys.has(key));
  if (missing.length > 0) throw new Error(`${label} 헤더가 없습니다: ${missing.join(', ')}`);
}

export async function runCli(argv) {
  const options = argv.filter((arg) => arg.startsWith('-'));
  const positional = argv.filter((arg) => !arg.startsWith('-'));
  if (options.some((arg) => arg !== '--overwrite') || options.length > 1 || positional.length !== 3) {
    throw new Error(USAGE);
  }
  const overwrite = options.length === 1;
  const [directoryPath, lhPath, outPath] = positional;
  const directoryRows = parseCsvRecords(decodeCsvBuffer(await readFile(directoryPath)));
  const lhRows = parseCsvRecords(decodeCsvBuffer(await readFile(lhPath)));
  assertHeaders(directoryRows, REQUIRED_DIRECTORY, '단지 목록');
  assertHeaders(lhRows, REQUIRED_LH, '공급 목록');
  const result = buildApartmentDirectory({ directoryRows, lhRows });
  await writeFileAtomic(outPath, buildImportSql(result), { overwrite });
  console.log(JSON.stringify(result.stats, null, 2));
  return result.stats;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
