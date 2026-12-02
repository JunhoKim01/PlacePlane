import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  buildApartmentDirectory,
  buildImportSql,
  decodeCsvBuffer,
  parseCsv,
  parseCsvRecords,
} from '../scripts/import-apartment-directory.mjs';

const dirRow = (over = {}) => ({
  단지고유번호: '10000001', 주소: '서울특별시 서초구 반포동 20-43', 단지명_공시가격: '가상자이',
  단지명_건축물대장: '가상자이', 단지명_도로명주소: '가상자이', 단지종류: '1', 도로명주소: '가상로 1', ...over,
});
const lh = (over = {}) => ({
  단지명: '가상자이', 도로명주소: '서울특별시 서초구 가상로 1', 형명: '84c', '공급면적(전용)': '84.5', ...over,
});

test('same name at different addresses stays separate and keeps literal hyphens', () => {
  const result = buildApartmentDirectory({
    directoryRows: [dirRow(), dirRow({ 단지고유번호: '10000002', 도로명주소: '나른로 5' })],
    lhRows: [lh({ 도로명주소: '서울특별시 서초구 나른로 5', 형명: '59A', '공급면적(전용)': '59.9' })],
  });
  assert.equal(result.apartments.length, 2);
  assert.equal(result.apartments[0].addressLegal, '서울특별시 서초구 반포동 20-43');
  assert.deepEqual(result.types.map((t) => [t.apartmentId, t.name]), [['10000002', '59A']]);
});

test('equal area types collapse case variants and keep distinct names', () => {
  const result = buildApartmentDirectory({
    directoryRows: [dirRow()],
    lhRows: [
      lh({ 형명: '84c', '공급면적(전용)': '84.500000' }),
      lh({ 형명: '84C', '공급면적(전용)': '84.5' }),
      lh({ 형명: '84D', '공급면적(전용)': '84.5' }),
    ],
  });
  assert.deepEqual(result.types.map((t) => [t.name, t.area]).sort(), [['84C', '84.500000'], ['84D', '84.500000']]);
  assert.equal(result.stats.typeDuplicates, 1);
});

test('name without matching address does not create a type', () => {
  const result = buildApartmentDirectory({
    directoryRows: [dirRow()],
    lhRows: [lh({ 도로명주소: '서울특별시 서초구 다른로 9' })],
  });
  assert.equal(result.types.length, 0);
  assert.equal(result.stats.lhUnmatched, 1);
});

test('nameless directory row gets fallback text and no alias match', () => {
  const result = buildApartmentDirectory({
    directoryRows: [dirRow({ 단지명_공시가격: '', 단지명_건축물대장: '', 단지명_도로명주소: '' })],
    lhRows: [lh({ 단지명: '서울특별시 서초구 가상로 1 단지' })],
  });
  assert.equal(result.apartments.length, 1);
  assert.match(result.apartments[0].name, /가상로 1/);
  assert.equal(result.types.length, 0);
});

test('same partial road and name in two cities resolve only by full address and stay stable', () => {
  const directoryRows = [
    dirRow({ 단지고유번호: '10000003' }),
    dirRow({ 단지고유번호: '10000004', 주소: '경기도 성남시 분당구 정자동 1' }),
  ];
  const lhRows = [
    lh({ 형명: '84A', '공급면적(전용)': '84.5' }),
    lh({ 형명: '84B', '공급면적(전용)': '' }),
    lh({ 형명: '59A', 도로명주소: '가상로 1' }),
  ];
  const pick = (r) => r.types.map((t) => [t.apartmentId, t.name, t.area]);
  const forward = buildApartmentDirectory({ directoryRows, lhRows });
  const reversed = buildApartmentDirectory({ directoryRows: [...directoryRows].reverse(), lhRows });
  assert.deepEqual(pick(forward), [['10000003', '84A', '84.500000']]);
  assert.deepEqual(pick(reversed), pick(forward));
  assert.equal(forward.stats.lhSkipped, 2);
});

test('ambiguous full address match adds no type', () => {
  const result = buildApartmentDirectory({
    directoryRows: [
      dirRow({ 단지고유번호: '10000005', 도로명주소: '나른로 5' }),
      dirRow({ 단지고유번호: '10000006', 도로명주소: '나른로 5' }),
    ],
    lhRows: [lh({ 도로명주소: '서울특별시 서초구 나른로 5', 형명: '59A', '공급면적(전용)': '59.9' })],
  });
  assert.equal(result.types.length, 0);
  assert.equal(result.stats.lhAmbiguous, 1);
});

test('directory road without verifiable prefix is not indexed', () => {
  const result = buildApartmentDirectory({
    directoryRows: [dirRow({ 주소: '', 도로명주소: '가상로 1' })],
    lhRows: [lh(), lh({ 도로명주소: '가상로 1' })],
  });
  assert.equal(result.types.length, 0);
  assert.equal(result.stats.lhSkipped, 1);
  assert.equal(result.stats.lhUnmatched, 1);
});

test('sejong standalone prefix and eup overlap are merged once', () => {
  const result = buildApartmentDirectory({
    directoryRows: [
      dirRow({ 단지고유번호: '10000007', 주소: '세종특별자치시 아름동 1', 도로명주소: '한누리대로 1' }),
      dirRow({ 단지고유번호: '10000008', 주소: '경기도 가평군 가평읍 상면리 1', 도로명주소: '가평읍 청평로 1' }),
    ],
    lhRows: [
      lh({ 도로명주소: '세종특별자치시 한누리대로 1', 형명: '74A', '공급면적(전용)': '74' }),
      lh({ 도로명주소: '경기도 가평군 가평읍 청평로 1', 형명: '59B', '공급면적(전용)': '59' }),
    ],
  });
  assert.equal(result.apartments.find((a) => a.id === '10000008').roadAddress, '경기도 가평군 가평읍 청평로 1');
  assert.deepEqual(result.types.map((t) => [t.apartmentId, t.name]), [['10000007', '74A'], ['10000008', '59B']]);
});

test('non-numeric or short ids are rejected', () => {
  const result = buildApartmentDirectory({
    directoryRows: [dirRow({ 단지고유번호: 'A1' }), dirRow({ 단지고유번호: '1234567' })],
  });
  assert.equal(result.apartments.length, 0);
  assert.equal(result.stats.invalidId, 2);
});

test('cp949 fallback decodes Korean header bytes', () => {
  const bytes = Buffer.from([0xB4, 0xDC, 0xC1, 0xF6, 0xB8, 0xED, 0x0A, 0x41, 0x0A]);
  assert.deepEqual(parseCsvRecords(decodeCsvBuffer(bytes)), [{ 단지명: 'A' }]);
});

test('csv reader handles escaped quotes, commas and newlines', () => {
  const rows = parseCsvRecords('a,b\n"x, ""y""\nz",2\n');
  assert.deepEqual(rows, [{ a: 'x, "y"\nz', b: '2' }]);
});

test('csv rejects text after a closing quote', () => {
  assert.throws(() => parseCsv('"a"b,c\n'), SyntaxError);
});

test('sql uses reb source guard, standard strings and escapes literals', () => {
  const sql = buildImportSql({
    apartments: [{ id: '10000009', name: "O'Neil", addressLegal: null, roadAddress: null, aliases: [] }],
    types: [],
  });
  assert.match(sql, /'O''Neil'/);
  assert.match(sql, /^begin;\nset local standard_conforming_strings = on;/);
  assert.match(sql, /where public\.apartment_directory\.source = 'reb';/);
  assert.match(sql, /commit;\n$/);
});
