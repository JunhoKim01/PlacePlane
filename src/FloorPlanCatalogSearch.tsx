import { useEffect, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import {
  CATALOG_QUERY_LIMIT, CATALOG_RESULT_LIMIT, catalogEnabled, getCatalogImage, searchFloorPlanCatalog,
} from './floorPlanCatalog';
import type { CatalogFloorPlan } from './floorPlanCatalog';
import { prepareFloorPlan } from './floorPlanImage';

type ApplyPlan = (image: Blob, plan: CatalogFloorPlan) => Promise<boolean>;
type SearchResult = { plans: CatalogFloorPlan[] } | { error: string };
type Preview = { blob: Blob; url: string };

function errorMessage(error: unknown, fallback: string): string {
  return error instanceof Error && !(error instanceof TypeError)
    && error.name !== 'TimeoutError' ? error.message : fallback;
}

export default function FloorPlanCatalogSearch({ disabled, onApply }: {
  disabled: boolean;
  onApply: ApplyPlan;
}) {
  const [query, setQuery] = useState('');
  const [term, setTerm] = useState<string | null>(null);

  return (
    <section aria-label="단지 도면 검색" className="mb-4 shrink-0">
      <label htmlFor="catalog-query" className="mb-2 block text-sm font-semibold text-neutral-700">단지 검색</label>
      <form role="search" className="flex gap-2" onSubmit={event => {
        event.preventDefault();
        if (query.trim()) setTerm(query.trim());
      }}>
        <input id="catalog-query" type="search" value={query} maxLength={CATALOG_QUERY_LIMIT}
          onChange={event => setQuery(event.target.value)} disabled={disabled || !catalogEnabled}
          placeholder="단지명 또는 주소" className="min-w-0 flex-1 rounded-md border border-neutral-300 px-3 py-2 text-sm" />
        <button type="submit" disabled={disabled || !catalogEnabled || !query.trim()}
          className="flex shrink-0 items-center gap-1 rounded-md bg-blue-600 px-3 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
          <Search size={14} aria-hidden="true" /> 검색
        </button>
      </form>
      {!catalogEnabled && <p className="mt-2 text-xs text-neutral-600">단지 검색이 연결되지 않았습니다.</p>}
      {term !== null && <CatalogDialog term={term} onClose={() => setTerm(null)} onApply={onApply} />}
    </section>
  );
}

function CatalogDialog({ term, onClose, onApply }: {
  term: string;
  onClose: () => void;
  onApply: ApplyPlan;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<SearchResult | null>(null);
  const [selected, setSelected] = useState<CatalogFloorPlan | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewError, setPreviewError] = useState('');
  const [applying, setApplying] = useState(false);

  useEffect(() => {
    const node = dialog.current;
    node?.showModal();
    return () => node?.close();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void searchFloorPlanCatalog(term, controller.signal).then(plans => {
      if (!controller.signal.aborted) setResult({ plans });
    }).catch((error: unknown) => {
      if (!controller.signal.aborted) setResult({ error: errorMessage(error, '단지 검색에 연결하지 못했습니다.') });
    });
    return () => controller.abort();
  }, [term, attempt]);

  useEffect(() => {
    if (!selected) return;
    const controller = new AbortController();
    let url: string | undefined;
    void (async () => {
      try {
        const blob = await getCatalogImage(selected, controller.signal);
        const decodedUrl = await prepareFloorPlan(blob);
        if (controller.signal.aborted) {
          URL.revokeObjectURL(decodedUrl);
          return;
        }
        url = decodedUrl;
        setPreview({ blob, url });
      } catch (error) {
        if (!controller.signal.aborted) setPreviewError(errorMessage(error, '도면 미리보기를 열지 못했습니다.'));
      }
    })();
    return () => {
      controller.abort();
      if (url) URL.revokeObjectURL(url);
    };
  }, [selected]);

  async function apply() {
    if (!preview || !selected) return;
    setApplying(true);
    setPreviewError('');
    try {
      if (await onApply(preview.blob, selected)) {
        onClose();
      } else {
        setPreviewError('도면을 적용하지 못했습니다. 기존 도면을 유지했습니다.');
      }
    } finally {
      setApplying(false);
    }
  }

  const plans = result && 'plans' in result ? result.plans : [];

  return (
    <dialog ref={dialog} aria-labelledby="catalog-title" onPaste={event => event.stopPropagation()}
      onCancel={event => { event.preventDefault(); if (!applying) onClose(); }}
      className="w-[800px] max-w-[94vw] rounded-xl p-0 shadow-2xl backdrop:bg-black/60">
      <header className="flex items-start justify-between gap-4 border-b px-5 py-4">
        <div className="min-w-0">
          <h2 id="catalog-title" className="text-lg font-semibold text-neutral-900">단지 도면 검색 결과</h2>
          <p className="mt-1 break-words text-sm text-neutral-600">검색어 “{term}”</p>
        </div>
        <button type="button" aria-label="닫기" disabled={applying} onClick={onClose}
          className="shrink-0 rounded-md p-2 hover:bg-neutral-100 disabled:opacity-50"><X size={18} /></button>
      </header>
      <div className="p-5">
        {result === null && <p role="status" className="text-sm text-neutral-600">등록된 도면을 검색 중입니다…</p>}
        {result && 'error' in result && (
          <div className="space-y-3">
            <p role="alert" className="text-sm text-red-700">{result.error}</p>
            <button type="button" onClick={() => { setResult(null); setAttempt(value => value + 1); }}
              className="rounded-md border px-3 py-2 text-sm">다시 검색</button>
          </div>
        )}
        {result && 'plans' in result && plans.length === 0 && (
          <p role="status" className="text-sm text-neutral-700">검색어와 일치하는 등록 도면이 없습니다. 단지명이나 주소를 확인해주세요.</p>
        )}
        {plans.length > 0 && (
          <div className="grid gap-5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.25fr)]">
            <div>
              {plans.length > CATALOG_RESULT_LIMIT && <p className="mb-2 text-xs text-neutral-600">처음 30개를 표시합니다. 주소를 함께 입력해 검색 범위를 좁혀보세요.</p>}
              <ul aria-label="등록된 평형과 타입" className="max-h-[45vh] space-y-2 overflow-y-auto pe-1">
                {plans.slice(0, CATALOG_RESULT_LIMIT).map(plan => (
                  <li key={plan.id}>
                    <button type="button" aria-pressed={selected?.id === plan.id} disabled={applying}
                      onClick={() => { setPreview(null); setPreviewError(''); setSelected({ ...plan }); }}
                      className="w-full break-words rounded-md border border-neutral-200 px-3 py-2 text-start hover:bg-neutral-50 aria-pressed:border-blue-400 aria-pressed:bg-blue-50">
                      <span className="block text-sm font-semibold">{plan.complex_name}</span>
                      {plan.address && <span className="block text-xs text-neutral-600">{plan.address}</span>}
                      <span className="mt-1 block text-xs text-blue-800">전용 {plan.exclusive_area_m2}㎡ · {plan.plan_type}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
            <div className="self-start space-y-3 rounded-lg bg-neutral-50 p-3">
              {!selected && <p className="text-sm text-neutral-600">평형과 타입을 선택하면 도면을 볼 수 있습니다.</p>}
              {selected && !preview && !previewError && <p role="status" className="text-sm text-neutral-600">도면을 불러오는 중입니다…</p>}
              {previewError && <p role="alert" className="text-sm text-red-700">{previewError}</p>}
              {preview && selected && (
                <>
                  <img src={preview.url} alt={`${selected.complex_name} ${selected.plan_type} 도면`}
                    className="max-h-[35vh] w-full rounded border bg-white object-contain" />
                  <p className="text-xs text-neutral-600">{selected.real_width_mm === null
                    ? '등록된 너비가 없는 도면입니다. 저장한 보정값이 없으면 적용 후 보정하세요.'
                    : '저장된 맞춤 보정값이 있으면 그 값을 적용하고, 처음에는 등록된 너비를 사용합니다.'}</p>
                  <button type="button" disabled={applying} onClick={() => void apply()}
                    className="w-full rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-700 disabled:opacity-50">
                    {applying ? '적용 중…' : '이 도면 사용'}
                  </button>
                </>
              )}
            </div>
          </div>
        )}
      </div>
    </dialog>
  );
}
