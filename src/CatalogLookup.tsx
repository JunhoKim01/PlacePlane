import { useState } from 'react';
import type { FormEvent } from 'react';
import { provinces } from '../supabase/functions/_shared/catalogLookup';
import type { AddressCandidate, ComplexCandidate } from '../supabase/functions/_shared/catalogLookup';
import { lookupCatalog, RegistrationError } from './floorPlanRegistration';
import type { OperatorSession } from './floorPlanRegistration';

const input = 'mt-1 block min-h-11 w-full rounded-lg border border-neutral-300 bg-white px-3 text-base sm:text-sm';
const button = 'min-h-11 rounded-lg border border-neutral-300 bg-white px-3 py-2 text-sm font-semibold hover:bg-neutral-50 disabled:opacity-50';

export default function CatalogLookup({ session, disabled, onFill, onExpired }: {
  session: OperatorSession;
  disabled: boolean;
  onFill: (fields: { complex_name?: string; address?: string; exclusive_area_m2?: string; plan_type?: string }) => void;
  onExpired: () => void;
}) {
  const [candidates, setCandidates] = useState<ComplexCandidate[] | null>(null);
  const [selected, setSelected] = useState<ComplexCandidate | null>(null);
  const [addresses, setAddresses] = useState<AddressCandidate[] | null>(null);
  const [failedMonths, setFailedMonths] = useState<string[]>([]);
  const [pending, setPending] = useState<'complexes' | 'areas' | null>(null);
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
    setSelected(null);
    setAddresses(null);
    setFailedMonths([]);
    setError('');
    try {
      const data = await lookupCatalog<{ complexes: ComplexCandidate[] }>(session, {
        action: 'complexes', province: String(fields.get('province')), name: String(fields.get('name')).trim(),
      });
      if (!Array.isArray(data.complexes)) throw new Error('Missing complexes');
      setCandidates(data.complexes);
    } catch (cause) {
      failed(cause);
    } finally {
      setPending(null);
    }
  }

  async function select(complex: ComplexCandidate) {
    if (pending || disabled) return;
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

  return (
    <section aria-labelledby="public-data-search" className="space-y-3 rounded-xl border border-neutral-200 bg-neutral-50 p-4">
      <h2 id="public-data-search" className="font-semibold">공공데이터에서 단지 찾기</h2>
      <form aria-label="공공데이터 단지 검색" onSubmit={search}>
        <fieldset disabled={disabled || !!pending} className="grid gap-3 sm:grid-cols-[9rem_minmax(0,1fr)_auto] sm:items-end">
          <label className="text-sm font-medium">시·도
            <select name="province" required className={input} defaultValue="">
              <option value="" disabled>선택</option>
              {provinces.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
            </select>
          </label>
          <label className="text-sm font-medium">단지명
            <input name="name" type="search" required minLength={2} maxLength={120} className={input} />
          </label>
          <button className={button} type="submit">단지 검색</button>
        </fieldset>
      </form>
      {pending && <p role="status" className="text-sm text-neutral-700">
        {pending === 'complexes' ? '단지를 찾는 중입니다.' : '실거래에서 주소와 전용면적을 찾는 중입니다.'}
      </p>}
      {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
      {!!failedMonths.length && <p role="status" className="text-sm text-neutral-700">
        일부 월의 거래를 불러오지 못했습니다. 조회가 완료된 월의 결과를 표시합니다.
      </p>}
      {candidates?.length === 0 && <p role="status" className="text-sm">K-apt에서 일치하는 단지를 찾지 못했습니다.</p>}
      {!!candidates?.length && (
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
      )}
      {addresses?.length === 0 && <p role="status" className="text-sm">
        조회한 거래에서 일치하는 지번을 찾지 못했습니다. 주소와 면적을 직접 입력할 수 있습니다.
      </p>}
      {!!addresses?.length && (
        <div className="space-y-3 border-t border-neutral-200 pt-3">
          <h3 className="text-sm font-semibold">실거래에서 확인된 지번·전용면적</h3>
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
