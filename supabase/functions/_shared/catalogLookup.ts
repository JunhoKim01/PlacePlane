export const provinces = [
  ['11', '서울'], ['26', '부산'], ['27', '대구'], ['28', '인천'], ['29', '광주'],
  ['30', '대전'], ['31', '울산'], ['36', '세종'], ['41', '경기'], ['51', '강원'],
  ['43', '충북'], ['44', '충남'], ['52', '전북'], ['46', '전남'], ['47', '경북'],
  ['48', '경남'], ['50', '제주'],
] as const;

export type ComplexCandidate = {
  code: string;
  name: string;
  region: string;
  district: string;
  dong: string;
};

export type AddressCandidate = { address: string; areas: string[] };

export type CatalogLookupRequest =
  | { action: 'complexes'; province: string; name: string }
  | { action: 'areas'; complex: ComplexCandidate };
