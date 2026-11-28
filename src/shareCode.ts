import type { FurnitureItem } from '../supabase/functions/_shared/projectData';

// 기존 공유 코드 형식(FURN- + btoa(encodeURIComponent(JSON.stringify(rows))))을 그대로 유지한다.
// 행 순서: [name, w, h, x, y, rotation, color]. 이미지·보정 너비·단위·ID는 포함하지 않는다.
const SHARE_CODE_PREFIX = 'FURN-';

type ShareRow = [string, number, number, number, number, number, string];

export function encodeShareCode(items: readonly FurnitureItem[]): string {
  const rows: ShareRow[] = items.map(item => [
    item.name,
    item.w,
    item.h,
    Math.round(item.x * 10) / 10,
    Math.round(item.y * 10) / 10,
    item.rotation,
    item.color,
  ]);
  return `${SHARE_CODE_PREFIX}${btoa(encodeURIComponent(JSON.stringify(rows)))}`;
}

export function decodeShareCode(code: string): FurnitureItem[] {
  if (!code.startsWith(SHARE_CODE_PREFIX)) throw new Error('유효하지 않은 코드입니다.');
  const encoded = code.slice(SHARE_CODE_PREFIX.length);
  const unpackedData: unknown = JSON.parse(decodeURIComponent(atob(encoded)));
  if (!Array.isArray(unpackedData)) throw new Error('잘못된 구조입니다.');
  return unpackedData.map((row: unknown) => {
    const t = row as ShareRow;
    if (t.length !== 7) throw new Error('데이터 규격 오류');
    return {
      id: Date.now().toString() + Math.random().toString(36).substr(2, 5),
      name: t[0],
      w: t[1],
      h: t[2],
      x: t[3],
      y: t[4],
      rotation: t[5],
      color: t[6],
    };
  });
}
