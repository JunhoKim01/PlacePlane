import { StrictMode, useEffect, useMemo, useRef, useState } from 'react';
import type { FormEvent, ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { ArrowLeft, Building2, ChevronDown, ExternalLink, LogIn, LogOut, RefreshCw, Trash2 } from 'lucide-react';
import CatalogRegistration from './CatalogRegistration';
import { catalogEnabled, getCatalogImageUrl, listFloorPlanCatalog } from './floorPlanCatalog';
import type { CatalogFloorPlan } from './floorPlanCatalog';
import {
  deleteCatalogComplex, deleteCatalogPlan, readCatalogOperatorSession, RegistrationError, retryCatalogFileCleanup,
  signInCatalogOperator, updateCatalogComplex, writeCatalogOperatorSession,
} from './floorPlanRegistration';
import type { OperatorSession } from './floorPlanRegistration';
import './index.css';

type CatalogResult = { plans: CatalogFloorPlan[] } | { error: true };
type CatalogComplex = {
  key: string;
  name: string;
  address: string | null;
  plans: CatalogFloorPlan[];
};

const compare = new Intl.Collator('ko', { numeric: true }).compare;
const area = new Intl.NumberFormat('ko-KR', { maximumFractionDigits: 6 });
const count = new Intl.NumberFormat('ko-KR');
const control = 'inline-flex min-h-11 items-center gap-2 rounded-lg border border-neutral-300 bg-white px-3 text-sm font-semibold hover:bg-neutral-100 disabled:opacity-50';

function groupComplexes(plans: CatalogFloorPlan[]): CatalogComplex[] {
  const groups = new Map<string, CatalogComplex>();
  for (const plan of plans) {
    const key = JSON.stringify([plan.complex_name, plan.address]);
    const group = groups.get(key);
    if (group) {
      group.plans.push(plan);
    } else {
      groups.set(key, { key, name: plan.complex_name, address: plan.address, plans: [plan] });
    }
  }
  for (const group of groups.values()) {
    group.plans.sort((a, b) => a.exclusive_area_m2 - b.exclusive_area_m2 || compare(a.plan_type, b.plan_type));
  }
  return [...groups.values()].sort((a, b) => compare(a.name, b.name) || compare(a.address ?? '', b.address ?? ''));
}

function searchText(value: string): string {
  return value.toLowerCase().replace(/\s+/g, '');
}

function CatalogAdmin() {
  const [result, setResult] = useState<CatalogResult | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [filter, setFilter] = useState('');
  const [session, setSession] = useState(readCatalogOperatorSession);
  const [loginOpen, setLoginOpen] = useState(false);
  const [showRegistration, setShowRegistration] = useState(session !== null);
  const [registrationSaving, setRegistrationSaving] = useState(false);
  const [editingKey, setEditingKey] = useState<string | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);
  const [editNotice, setEditNotice] = useState('');
  const [deleting, setDeleting] = useState<{ scope: 'complex' | 'plan'; id: string } | null>(null);
  const [cleaningFiles, setCleaningFiles] = useState(false);
  const [cleanupPending, setCleanupPending] = useState(false);
  const [deleteError, setDeleteError] = useState('');
  const changingComplex = savingEdit || deleting !== null || cleaningFiles;

  useEffect(() => {
    if (!catalogEnabled) return;
    const controller = new AbortController();
    void listFloorPlanCatalog(controller.signal).then(plans => {
      if (!controller.signal.aborted) setResult({ plans });
    }).catch(() => {
      if (!controller.signal.aborted) setResult({ error: true });
    });
    return () => controller.abort();
  }, [attempt]);

  function reload() {
    setResult(null);
    setAttempt(value => value + 1);
  }

  function changeSession(next: OperatorSession | null) {
    writeCatalogOperatorSession(next);
    setSession(next);
    if (!next) setEditingKey(null);
  }

  function onSignedIn(operator: OperatorSession) {
    changeSession(operator);
    setShowRegistration(true);
    setLoginOpen(false);
  }

  async function saveComplex(complex: CatalogComplex, name: string, address: string | null) {
    if (!session || changingComplex) return;
    setSavingEdit(true);
    setEditNotice('');
    try {
      const updated = await updateCatalogComplex(session, complex.plans[0].id,
        { complex_name: complex.name, address: complex.address }, { complex_name: name, address });
      setEditNotice(`${name} 단지 정보와 연결된 도면 ${count.format(updated)}개를 수정했습니다.`);
      setEditingKey(null);
      setFilter('');
      reload();
    } catch (error) {
      if (error instanceof RegistrationError && error.signInAgain) {
        changeSession(null);
        setEditNotice(error.message);
      } else {
        throw error;
      }
    } finally {
      setSavingEdit(false);
    }
  }

  async function removeEntry(complex: CatalogComplex, plan?: CatalogFloorPlan) {
    if (!session || changingComplex || registrationSaving) return;
    const identity = complex.address ? `${complex.name} (${complex.address})` : complex.name;
    const description = plan ? `${identity} 전용 ${area.format(plan.exclusive_area_m2)}㎡ · ${plan.plan_type} 도면을`
      : `${identity}의 등록 도면 ${count.format(complex.plans.length)}개를`;
    if (!window.confirm(`${description} 삭제할까요? 삭제한 도면은 단지 검색에서 사라집니다.`)) return;
    setDeleting(plan ? { scope: 'plan', id: plan.id } : { scope: 'complex', id: complex.key });
    setEditNotice('');
    setDeleteError('');
    try {
      const current = { complex_name: complex.name, address: complex.address };
      const result = plan ? await deleteCatalogPlan(session, plan.id, current)
        : await deleteCatalogComplex(session, complex.plans[0].id, current);
      setEditNotice(plan ? `${plan.plan_type} · 전용 ${area.format(plan.exclusive_area_m2)}㎡ 도면을 삭제했습니다.`
        : `${complex.name}의 등록 도면 ${count.format(result.deletedCount)}개를 삭제했습니다.`);
      if (result.cleanupPending) setCleanupPending(true);
      setEditingKey(null);
      reload();
    } catch (error) {
      if (error instanceof RegistrationError && error.signInAgain) changeSession(null);
      setDeleteError(error instanceof RegistrationError ? error.message : '삭제 결과를 확인하지 못했습니다. 목록을 새로고침해주세요.');
    } finally {
      setDeleting(null);
    }
  }

  async function cleanDeletedFiles() {
    if (!session || changingComplex || registrationSaving) return;
    setCleaningFiles(true);
    setEditNotice('');
    setDeleteError('');
    try {
      const result = await retryCatalogFileCleanup(session);
      setCleanupPending(result.cleanupPending);
      if (!result.cleanupPending) setEditNotice('삭제된 도면 파일 정리를 완료했습니다.');
    } catch (error) {
      if (error instanceof RegistrationError && error.signInAgain) changeSession(null);
      setDeleteError(error instanceof RegistrationError ? error.message : '도면 파일 정리 결과를 확인하지 못했습니다. 다시 시도해주세요.');
    } finally {
      setCleaningFiles(false);
    }
  }

  const plans = result && 'plans' in result ? result.plans : null;
  const complexes = useMemo(() => groupComplexes(plans ?? []), [plans]);
  const query = searchText(filter);
  const matches = complexes.filter(complex => searchText(`${complex.name} ${complex.address ?? ''}`).includes(query));
  const calibrated = plans?.filter(plan => plan.real_width_mm !== null).length ?? 0;
  const loading = catalogEnabled && result === null;

  return (
    <div className="min-h-screen bg-neutral-50 text-neutral-900 antialiased">
      <header className="border-b border-neutral-200 bg-white">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-x-4 gap-y-2 px-4 py-3 sm:px-8">
          <span className="font-bold tracking-tight">PlacePlane</span>
          <nav aria-label="관리 메뉴" className="flex flex-wrap items-center gap-2">
            <a href={import.meta.env.BASE_URL} className={control}>
              <ArrowLeft size={16} aria-hidden="true" /> 편집기로 이동
            </a>
            {catalogEnabled && (session ? (
              <button type="button" className={control} disabled={registrationSaving || changingComplex}
                onClick={() => { changeSession(null); setShowRegistration(false); }}>
                <LogOut size={16} aria-hidden="true" /> 로그아웃
              </button>
            ) : (
              <button type="button" className={control} aria-haspopup="dialog" onClick={() => setLoginOpen(true)}>
                <LogIn size={16} aria-hidden="true" /> 운영자 로그인
              </button>
            ))}
          </nav>
        </div>
      </header>
      {loginOpen && <OperatorLoginDialog onSignedIn={onSignedIn} onClose={() => setLoginOpen(false)} />}

      <main className="mx-auto max-w-5xl px-4 pb-12 pt-8 sm:px-8 sm:pt-12">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <h1 className="text-3xl font-bold tracking-tight">도면 카탈로그 관리</h1>
            <p className="mt-2 text-sm leading-relaxed text-neutral-600">등록 단지와 도면을 조회합니다. 운영자는 도면을 등록하고 단지를 수정하거나 삭제할 수 있습니다.</p>
          </div>
          {catalogEnabled && (
            <button type="button" className={control} disabled={loading || changingComplex} onClick={reload}>
              <RefreshCw size={16} aria-hidden="true" /> 새로고침
            </button>
          )}
        </div>

        {catalogEnabled && showRegistration && <CatalogRegistration session={session} onSessionExpired={() => changeSession(null)}
          saving={registrationSaving} setSaving={setRegistrationSaving} savingComplex={changingComplex}
          onRegistered={() => { setFilter(''); reload(); }} />}
        <p role="status" className={editNotice ? 'mt-3 text-sm font-medium text-neutral-800' : 'sr-only'}>{editNotice}</p>
        {deleteError && <p role="alert" className="mt-3 text-sm text-red-800">{deleteError}</p>}
        {cleanupPending && <p role="status" className="mt-3 text-sm text-amber-800">
          아직 삭제를 확인하지 못한 도면 파일이 있습니다. 등록 단지 옆의 파일 정리 버튼으로 다시 시도할 수 있습니다.
        </p>}

        <div role="status" className={loading ? 'mt-8 text-sm text-neutral-600' : 'sr-only'}>
          {loading ? '등록 도면을 불러오는 중입니다.' : plans ? `단지 ${count.format(matches.length)}곳이 표시됩니다.` : ''}
        </div>
        {!catalogEnabled && (
          <p className="mt-8 rounded-xl border border-neutral-200 bg-white p-5 text-sm">
            도면 카탈로그가 연결되지 않았습니다. PlacePlane의 Supabase 연결 설정을 확인해주세요.
          </p>
        )}
        {result && 'error' in result && (
          <p role="alert" className="mt-8 rounded-xl border border-red-200 bg-red-50 p-5 text-sm text-red-800">
            등록 도면을 불러오지 못했습니다. 새로고침을 눌러 다시 시도해주세요.
          </p>
        )}

        {plans && (
          <>
            <dl className="mt-8 grid grid-cols-1 gap-3 min-[480px]:grid-cols-3">
              <CatalogTotal label="등록 단지" value={complexes.length} unit="곳" />
              <CatalogTotal label="등록 도면" value={plans.length} unit="개" />
              <CatalogTotal label="너비가 등록된 도면" value={calibrated} unit="개" />
            </dl>

            <section aria-labelledby="complex-list" className="mt-8">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 id="complex-list" className="text-lg font-semibold">등록 단지</h2>
                {session && <button type="button" className={control} disabled={changingComplex || registrationSaving}
                  onClick={() => void cleanDeletedFiles()}>
                  {cleaningFiles ? '파일 정리 중…' : '삭제된 도면 파일 정리'}
                </button>}
              </div>
              {complexes.length > 0 && (
                <div className="mb-4 mt-3 max-w-md">
                  <label htmlFor="admin-filter" className="mb-1.5 block text-sm font-semibold">단지명 또는 주소</label>
                  <input id="admin-filter" type="search" value={filter} disabled={changingComplex} onChange={event => setFilter(event.target.value)}
                    className="min-h-11 w-full rounded-lg border border-neutral-300 bg-white px-3 text-base sm:text-sm" />
                </div>
              )}
              {matches.length === 0 ? (
                <p className="mt-3 rounded-xl border border-neutral-200 bg-white p-5 text-sm text-neutral-700">
                  {complexes.length ? '검색어와 일치하는 단지가 없습니다.' : '등록된 단지가 없습니다.'}
                </p>
              ) : (
                <ul className="mt-3 space-y-3">
                  {matches.map(complex => <ComplexDetails key={complex.key} complex={complex}
                    onDeletePlan={session ? plan => void removeEntry(complex, plan) : undefined}
                    deletingPlanId={deleting?.scope === 'plan' ? deleting.id : undefined}
                    deleteDisabled={changingComplex || registrationSaving}>
                    {session && (editingKey === complex.key ? (
                      <ComplexEditForm complex={complex} saving={savingEdit} onCancel={() => setEditingKey(null)}
                        onSave={(name, address) => saveComplex(complex, name, address)} />
                    ) : (
                      <div className="flex flex-wrap gap-2 border-t border-neutral-200 px-4 py-3">
                        <button type="button" className={control} disabled={changingComplex} onClick={() => {
                          setEditNotice('');
                          setEditingKey(complex.key);
                        }}>단지 수정</button>
                        <button type="button" className={`${control} text-red-700`} disabled={changingComplex || registrationSaving}
                          onClick={() => void removeEntry(complex)}>
                          <Trash2 size={16} aria-hidden="true" /> {deleting?.scope === 'complex' && deleting.id === complex.key ? '삭제 중…' : '단지 전체 삭제'}
                        </button>
                      </div>
                    ))}
                  </ComplexDetails>)}
                </ul>
              )}
            </section>
          </>
        )}
      </main>
    </div>
  );
}

function OperatorLoginDialog({ onSignedIn, onClose }: {
  onSignedIn: (session: OperatorSession) => void;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [signingIn, setSigningIn] = useState(false);
  const [error, setError] = useState('');
  const inputStyle = 'mt-1 block min-h-11 w-full rounded-lg border border-neutral-300 px-3';

  useEffect(() => {
    const dialog = dialogRef.current;
    dialog?.showModal();
    return () => dialog?.close();
  }, []);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (signingIn) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    setSigningIn(true);
    setError('');
    try {
      onSignedIn(await signInCatalogOperator(String(data.get('email')).trim(), String(data.get('password'))));
    } catch (cause) {
      setError(cause instanceof RegistrationError ? cause.message : '로그인 서버에 연결하지 못했습니다. 다시 시도해주세요.');
    } finally {
      const password = form.elements.namedItem('password');
      if (password instanceof HTMLInputElement) password.value = '';
      setSigningIn(false);
    }
  }

  return (
    <dialog ref={dialogRef} aria-labelledby="operator-login-title" onCancel={event => {
      event.preventDefault();
      if (!signingIn) onClose();
    }} className="w-[calc(100%_-_2rem)] max-w-sm rounded-xl border border-neutral-200 bg-white p-6 shadow-xl backdrop:bg-black/50">
      <h2 id="operator-login-title" className="text-lg font-semibold">운영자 로그인</h2>
      <form onSubmit={signIn} aria-busy={signingIn} className="mt-4">
        <fieldset disabled={signingIn} className="space-y-4">
          <label className="block text-sm font-medium">이메일
            <input name="email" type="email" autoComplete="username" autoFocus required className={inputStyle} />
          </label>
          <label className="block text-sm font-medium">비밀번호
            <input name="password" type="password" autoComplete="current-password" required className={inputStyle} />
          </label>
          {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
          <div className="flex justify-end gap-2">
            <button type="button" className={control} onClick={onClose}>취소</button>
            <button type="submit" className="min-h-11 rounded-lg bg-blue-700 px-4 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50">
              {signingIn ? '로그인 중…' : '로그인'}
            </button>
          </div>
        </fieldset>
      </form>
    </dialog>
  );
}

function CatalogTotal({ label, value, unit }: { label: string; value: number; unit: string }) {
  return (
    <div className="rounded-xl border border-neutral-200 bg-white px-5 py-4">
      <dt className="text-sm font-medium text-neutral-600">{label}</dt>
      <dd className="mt-1 text-2xl font-semibold tabular-nums">
        {count.format(value)}<span className="ms-1 text-sm font-medium text-neutral-600">{unit}</span>
      </dd>
    </div>
  );
}

function ComplexEditForm({ complex, saving, onCancel, onSave }: {
  complex: CatalogComplex;
  saving: boolean;
  onCancel: () => void;
  onSave: (name: string, address: string | null) => Promise<void>;
}) {
  const [error, setError] = useState('');
  const textInput = 'mt-1 block min-h-11 w-full rounded-lg border border-neutral-300 bg-white px-3 text-base sm:text-sm';

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const fields = new FormData(event.currentTarget);
    const name = String(fields.get('complex_name') ?? '').trim();
    const address = String(fields.get('address') ?? '').trim() || null;
    if (!name) {
      setError('단지명을 입력해주세요.');
      return;
    }
    if (name === complex.name && address === complex.address) {
      onCancel();
      return;
    }
    setError('');
    try {
      await onSave(name, address);
    } catch (cause) {
      setError(cause instanceof RegistrationError ? cause.message : '단지 수정 결과를 확인하지 못했습니다. 같은 정보로 다시 시도해주세요.');
    }
  }

  return (
    <form aria-label="단지 정보 수정" onSubmit={submit} className="border-t border-neutral-200 bg-neutral-50 px-4 py-3">
      <fieldset disabled={saving} className="space-y-3">
        <p className="text-sm text-neutral-700">저장하면 이 단지의 도면 {count.format(complex.plans.length)}개에 적용됩니다.</p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label className="text-sm font-medium">단지명
            <input name="complex_name" defaultValue={complex.name} required maxLength={120} className={textInput} />
          </label>
          <label className="text-sm font-medium">단지 주소 (선택)
            <input name="address" defaultValue={complex.address ?? ''} maxLength={200} className={textInput} />
          </label>
        </div>
        {error && <p role="alert" className="text-sm text-red-800">{error}</p>}
        <div className="flex flex-wrap gap-2">
          <button type="submit" className="min-h-11 rounded-lg bg-blue-700 px-4 text-sm font-semibold text-white disabled:opacity-50">
            {saving ? '저장 중…' : '단지 정보 저장'}
          </button>
          <button type="button" className={control} onClick={onCancel}>취소</button>
        </div>
      </fieldset>
    </form>
  );
}

function ComplexDetails({ complex, children, onDeletePlan, deletingPlanId, deleteDisabled }: {
  complex: CatalogComplex;
  children: ReactNode;
  onDeletePlan?: (plan: CatalogFloorPlan) => void;
  deletingPlanId?: string;
  deleteDisabled: boolean;
}) {
  return (
    <li>
      <details className="group rounded-xl border border-neutral-200 bg-white">
        <summary className="flex cursor-pointer list-none items-start gap-3 rounded-xl px-4 py-4 hover:bg-neutral-50 [&::-webkit-details-marker]:hidden">
          <Building2 size={20} className="mt-0.5 shrink-0 text-neutral-600" aria-hidden="true" />
          <span className="min-w-0 flex-1 break-words">
            <span className="block font-semibold">{complex.name}</span>
            {complex.address && <span className="mt-0.5 block text-sm text-neutral-600">{complex.address}</span>}
          </span>
          <span className="shrink-0 text-sm tabular-nums text-neutral-600">도면 {count.format(complex.plans.length)}개</span>
          <ChevronDown size={18} className="mt-0.5 shrink-0 text-neutral-600 group-open:rotate-180" aria-hidden="true" />
        </summary>
        {children}
        <ul className="divide-y divide-neutral-200 border-t border-neutral-200 px-4">
          {complex.plans.map(plan => (
            <li key={plan.id} className="grid items-center gap-2 py-3 text-sm sm:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_auto]">
              <div className="min-w-0 break-words">
                <span className="font-semibold">{plan.plan_type}</span>
                <span className="ms-2 tabular-nums text-neutral-700">전용 {area.format(plan.exclusive_area_m2)}㎡</span>
              </div>
              <span className="tabular-nums text-neutral-700">
                {plan.real_width_mm === null ? '너비 미등록' : `너비 ${count.format(plan.real_width_mm)} mm`}
              </span>
              <div className="flex flex-wrap items-center gap-2">
                <a href={getCatalogImageUrl(plan)} target="_blank" rel="noreferrer" className={control}>
                  이미지 열기<span className="sr-only"> ({plan.plan_type}, 새 탭)</span>
                  <ExternalLink size={14} aria-hidden="true" />
                </a>
                {onDeletePlan && <button type="button" className={`${control} text-red-700`} disabled={deleteDisabled}
                  aria-label={`${complex.name} ${plan.plan_type} 전용 ${area.format(plan.exclusive_area_m2)}㎡ 도면 삭제`}
                  onClick={() => onDeletePlan(plan)}>
                  <Trash2 size={14} aria-hidden="true" /> {deletingPlanId === plan.id ? '삭제 중…' : '도면 삭제'}
                </button>}
              </div>
            </li>
          ))}
        </ul>
      </details>
    </li>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode><CatalogAdmin /></StrictMode>,
);
