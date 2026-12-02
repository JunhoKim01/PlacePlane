import { useState } from 'react';
import type { FormEvent } from 'react';
import { provinces } from '../supabase/functions/_shared/catalogLookup';
import type { AddressCandidate, ComplexCandidate } from '../supabase/functions/_shared/catalogLookup';
import { lookupCatalog, RegistrationError } from './floorPlanRegistration';
import type { OperatorSession } from './floorPlanRegistration';
import { CATALOG_QUERY_LIMIT, CATALOG_RESULT_LIMIT, listApartmentTypes, searchApartmentDirectory } from './floorPlanCatalog';
import type { ApartmentMatch, ApartmentType } from './floorPlanCatalog';

const input = 'mt-1 block min-h-11 w-full rounded-lg border border-neutral-300 bg-white px-3 text-base sm:text-sm';
const button = 'min-h-11 rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm font-semibold hover:bg-neutral-50 disabled:opacity-50';

export default function CatalogLookup({ session, disabled, onFill, onExpired }: {
  session: OperatorSession;
  disabled: boolean;
  onFill: (fields: { complex_name?: string; address?: string; exclusive_area_m2?: string; plan_type?: string }) => void;
  onExpired: () => void;
}) {
  const [candidates, setCandidates] = useState<ComplexCandidate[] | null>(null);
  const [apartments, setApartments] = useState<ApartmentMatch[] | null>(null);
  const [selectedApartment, setSelectedApartment] = useState<ApartmentMatch | null>(null);
  const [types, setTypes] = useState<ApartmentType[] | null>(null);
  const [directoryError, setDirectoryError] = useState(false);
  const [selected, setSelected] = useState<ComplexCandidate | null>(null);
  const [addresses, setAddresses] = useState<AddressCandidate[] | null>(null);
  const [failedMonths, setFailedMonths] = useState<string[]>([]);
  const [pending, setPending] = useState<'complexes' | 'areas' | 'types' | null>(null);
  const [error, setError] = useState('');

  function failed(cause: unknown) {
    if (cause instanceof RegistrationError && cause.signInAgain) onExpired();
    setError(cause instanceof RegistrationError ? cause.message : '공공데이터 조회에 실패했습니다. 다시 시도해주세요.');
  }

  async function search(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    const fields = new FormData(event.currentTarget);
    setPending('complexes');
    setCandidates(null);
    setApartments(null);
    setSelectedApartment(null);
    setTypes(null);
    setDirectoryError(false);
    setSelected(null);
    setAddresses(null);
    setFailedMonths([]);
    setError('');
    try {
      const province = String(fields.get('province'));
      const name = String(fields.get('name')).trim();
      const region = provinces.find(([code]) => code === province)?.[1];
      const [directory, publicLookup] = await Promise.allSettled([
        searchApartmentDirectory(region ? `${region} ${name}` : name, new AbortController().signal),
        province ? lookupCatalog<{ complexes: ComplexCandidate[] }>(session, { action: 'complexes', province, name })
          : Promise.resolve({ complexes: null }),
      ]);
      if (directory.status === 'fulfilled') setApartments(directory.value);
      else setDirectoryError(true);
      if (publicLookup.status === 'rejected') throw publicLookup.reason;
      if (province && !Array.isArray(publicLookup.value.complexes)) throw new Error('Missing complexes');
      setCandidates(publicLookup.value.complexes);
    } catch (cause) {
      failed(cause);
    } finally {
      setPending(null);
    }
  }

  async function select(complex: ComplexCandidate) {
    if (pending || disabled) return;
    setSelectedApartment(null);
    setTypes(null);
    setSelected(complex);
    setAddresses(null);
    setFailedMonths([]);
    setPending('areas');
    setError('');
    if (selected?.code !== complex.code) {
      onFill({ complex_name: complex.name, address: '', exclusive_area_m2: '', plan_type: '' });
    }
    try {
      const data = await lookupCatalog<{ addresses: AddressCandidate[]; failedMonths?: string[] }>(
        session, { action: 'areas', complex },
      );
      if (!Array.isArray(data.addresses)) throw new Error('Missing addresses');
      setAddresses(data.addresses);
      setFailedMonths(data.failedMonths ?? []);
    } catch (cause) {
      failed(cause);
    } finally {
      setPending(null);
    }
  }

  async function selectApartment(apartment: ApartmentMatch) {
    if (pending || disabled) return;
    setSelected(null);
    setAddresses(null);
    setFailedMonths([]);
    setSelectedApartment(apartment);
    setTypes(null);
    setPending('types');
    setError('');
    if (selectedApartment?.id !== apartment.id) {
      onFill({ complex_name: apartment.name, address: apartment.address ?? '', exclusive_area_m2: '', plan_type: '' });
    }
    try {
      const rows = await listApartmentTypes(apartment.id, new AbortController().signal);
      setTypes(rows.sort((a, b) => a.name.localeCompare(b.name, 'ko', { numeric: true })));
    } catch (cause) {
      failed(cause);
    } finally {
      setPending(null);
    }
  }

  return (
    <section aria-labelledby="public-data-search" className="space-y-3 rounded-xl border border-neutral-200 bg-neutral-50 p-4">
      <h2 id="public-data-search" className="font-semibold">공공데이터에서 단지 찾기</h2>
      <form aria-label="공공데이터 단지 검색" onSubmit={search}>
        <fieldset disabled={disabled || !!pending} className="grid gap-3 sm:grid-cols-[9rem_minmax(0,1fr)_auto] sm:items-end">
          <label className="text-sm font-medium">시·도
            <select name="province" className={input} defaultValue="">
              <option value="">전국</option>
              {provinces.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
            </select>
          </label>
          <label className="text-sm font-medium">단지명
            <input name="name" type="search" required minLength={2} maxLength={CATALOG_QUERY_LIMIT} className={input} />
          </label>
          <button className={button} type="submit">단지 검색</button>
        </fieldset>
      </form>
      {pending && <p role="status" className="text-sm text-neutral-700">
        {pending === 'complexes' ? '단지를 찾는 중입니다.' : pending === 'types'
          ? '확인된 타입을 찾는 중입니다.' : '실거래에서 주소와 전용면적을 찾는 중입니다.'}
      </p>}
      {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
      {directoryError && <p role="status" className="text-sm text-neutral-700">전국 단지 목록을 불러오지 못했습니다.</p>}
      {apartments?.length === 0 && !candidates?.length && <p role="status" className="text-sm">일치하는 단지를 찾지 못했습니다. 단지명을 확인하거나 아래 등록 폼에 직접 입력해주세요.</p>}
      {!!apartments?.length && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">전국 단지 목록</h3>
          {apartments.length > CATALOG_RESULT_LIMIT && <p className="text-xs text-neutral-600">처음 30개를 표시합니다. 단지명을 더 자세히 입력해주세요.</p>}
          <ul className="max-h-56 space-y-2 overflow-y-auto" aria-label="전국 단지 후보">
            {apartments.slice(0, CATALOG_RESULT_LIMIT).map(apartment => (
              <li key={apartment.id}>
                <button type="button" disabled={disabled || !!pending} aria-pressed={selectedApartment?.id === apartment.id}
                  onClick={() => void selectApartment(apartment)} className={`${button} w-full break-words text-start aria-pressed:border-blue-700`}>
                  {apartment.name}{apartment.address && <span className="ms-2 font-normal text-neutral-700">{apartment.address}</span>}
                </button>
              </li>
            ))}
          </ul>
          {types?.length === 0 && <p role="status" className="text-sm">타입 정보가 아직 확인되지 않았습니다. 도면에서 확인한 타입과 전용면적을 입력해주세요.</p>}
          {!!types?.length && <ul aria-label="확인된 타입" className="flex flex-wrap gap-2">
            {types.map(type => (
              <li key={`${type.name}\n${type.area}`}>
                <button type="button" disabled={disabled || !!pending} className={`${button} text-start`}
                  onClick={() => onFill({ plan_type: type.name, exclusive_area_m2: type.area })}>
                  <span className="block">{type.name}</span>
                  <span className="block text-xs font-normal text-neutral-700">전용 {type.area}㎡</span>
                </button>
              </li>
            ))}
          </ul>}
        </div>
      )}
      {!!failedMonths.length && <p role="status" className="text-sm text-neutral-700">
        일부 월의 거래를 불러오지 못했습니다. 조회가 완료된 월의 결과를 표시합니다.
      </p>}
      {candidates?.length === 0 && !!apartments?.length && <p role="status" className="text-sm">선택한 지역에서 실거래를 조회할 단지를 찾지 못했습니다.</p>}
      {!!candidates?.length && (
        <div className="space-y-2">
          <h3 className="text-sm font-semibold">실거래 면적 찾기</h3>
          <ul className="max-h-56 space-y-2 overflow-y-auto" aria-label="K-apt 단지 후보">
            {candidates.map(candidate => (
              <li key={candidate.code}>
                <button type="button" disabled={disabled || !!pending} aria-pressed={selected?.code === candidate.code}
                  onClick={() => void select(candidate)} className={`${button} w-full break-words text-start aria-pressed:border-blue-700`}>
                  {candidate.name}<span className="ms-2 font-normal text-neutral-700">{candidate.region}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
      {addresses?.length === 0 && <p role="status" className="text-sm">
        조회한 거래에서 일치하는 지번을 찾지 못했습니다. 주소와 면적을 직접 입력할 수 있습니다.
      </p>}
      {!!addresses?.length && (
        <div className="space-y-3 border-t border-neutral-200 pt-3">
          <h3 className="text-sm font-semibold">실거래에서 확인된 전용면적</h3>
          <p className="text-sm text-neutral-700">도면에서 확인한 타입을 등록 폼에 입력해주세요.</p>
          <ul className="space-y-3">
            {addresses.map(candidate => (
              <li key={candidate.address} className="space-y-1">
                <p className="text-sm font-medium">{candidate.address}</p>
                <div className="flex flex-wrap gap-2">
                  {candidate.areas.map(area => (
                    <button key={area} type="button" disabled={disabled} className={button}
                      onClick={() => onFill({ address: candidate.address, exclusive_area_m2: area })}>
                      {area}㎡ 선택<span className="sr-only"> ({candidate.address})</span>
                    </button>
                  ))}
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}
