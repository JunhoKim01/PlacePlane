import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import CatalogLookup from './CatalogLookup';
import FloorPlanCalibrationPreview from './FloorPlanCalibrationPreview';
import { catalogImageTypes, registerCatalogPlan, RegistrationError, signInCatalogOperator } from './floorPlanRegistration';
import type { CatalogPlanFields, OperatorSession } from './floorPlanRegistration';
import { prepareFloorPlan } from './floorPlanImage';

const inputStyle = 'mt-1 block min-h-11 w-full rounded-lg border border-neutral-300 bg-white px-3 text-base sm:text-sm';
const primary = 'min-h-11 rounded-lg bg-blue-700 px-4 text-sm font-semibold text-white hover:bg-blue-800 disabled:opacity-50';
const alertStyle = 'rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-800';

type ImagePreview = { file: File; url: string } | { file: File; error: string };
type RegistrationAttempt = { userId: string; id: string; file: File; fields: string };

function readFields(form: HTMLFormElement, widthMm: number): CatalogPlanFields {
  const data = new FormData(form);
  const read = (name: string) => String(data.get(name) ?? '').trim();
  const complexName = read('complex_name');
  const address = read('address') || null;
  const planType = read('plan_type');
  if (!complexName || !planType) {
    throw new RegistrationError('단지명과 타입을 입력해주세요.');
  }
  return {
    complex_name: complexName,
    address,
    plan_type: planType,
    exclusive_area_m2: Number(read('exclusive_area_m2')),
    real_width_mm: widthMm,
  };
}

export default function CatalogRegistration({ session, setSession, savingComplex, onRegistered }: {
  session: OperatorSession | null;
  setSession: (session: OperatorSession | null) => void;
  savingComplex: boolean;
  onRegistered: () => void;
}) {
  const [hasDraftForm, setHasDraftForm] = useState(false);
  const [signingIn, setSigningIn] = useState(false);
  const [saving, setSaving] = useState(false);
  const [loginError, setLoginError] = useState('');
  const [saveError, setSaveError] = useState('');
  const [message, setMessage] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<ImagePreview | null>(null);
  const [widthMm, setWidthMm] = useState<number | null>(null);
  const attempt = useRef<RegistrationAttempt | null>(null);
  const registrationForm = useRef<HTMLFormElement>(null);

  useEffect(() => {
    if (!file) return;
    let active = true;
    let imageUrl: string | undefined;
    void (async () => {
      try {
        if (!catalogImageTypes.includes(file.type)) throw new Error('PNG, JPG, WebP, GIF 파일을 선택해주세요.');
        imageUrl = await prepareFloorPlan(file);
        if (active) setPreview({ file, url: imageUrl });
        else URL.revokeObjectURL(imageUrl);
      } catch (error) {
        if (active) setPreview({
          file,
          error: error instanceof Error ? error.message : '도면 이미지를 읽지 못했습니다.',
        });
      }
    })();
    return () => {
      active = false;
      if (imageUrl) URL.revokeObjectURL(imageUrl);
    };
  }, [file]);

  async function signIn(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (signingIn) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    setSigningIn(true);
    setLoginError('');
    try {
      const operator = await signInCatalogOperator(String(data.get('email')).trim(), String(data.get('password')));
      setSession(operator);
      setHasDraftForm(true);
    } catch (error) {
      setLoginError(error instanceof RegistrationError ? error.message
        : '로그인 서버에 연결하지 못했습니다. 다시 시도해주세요.');
    } finally {
      const password = form.elements.namedItem('password');
      if (password instanceof HTMLInputElement) password.value = '';
      setSigningIn(false);
    }
  }

  async function register(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!session || saving || savingComplex || !file || preview?.file !== file || !('url' in preview)) return;
    if (widthMm === null) {
      setSaveError('등록 전에 도면에서 두 점을 선택해 실제 너비를 보정해주세요.');
      return;
    }
    const form = event.currentTarget;
    setSaving(true);
    setSaveError('');
    setMessage('');
    try {
      const fields = readFields(form, widthMm);
      const fingerprint = JSON.stringify(fields);
      if (attempt.current?.file !== file || attempt.current.fields !== fingerprint || attempt.current.userId !== session.userId) {
        attempt.current = { userId: session.userId, id: crypto.randomUUID(), file, fields: fingerprint };
      }
      await registerCatalogPlan(session, attempt.current.id, fields, file);
      form.reset();
      attempt.current = null;
      setFile(null);
      setPreview(null);
      setWidthMm(null);
      setMessage(`${fields.complex_name} ${fields.plan_type} 도면을 등록했습니다.`);
      onRegistered();
    } catch (error) {
      if (error instanceof RegistrationError && error.signInAgain) setSession(null);
      setSaveError(error instanceof RegistrationError ? error.message
        : '등록 결과를 확인하지 못했습니다. 같은 정보로 다시 시도해주세요.');
    } finally {
      setSaving(false);
    }
  }

  function signOut() {
    setSession(null);
    setHasDraftForm(false);
    setFile(null);
    setPreview(null);
    setWidthMm(null);
    setSaveError('');
    setMessage('');
    attempt.current = null;
  }

  const currentPreview = preview?.file === file ? preview : null;

  return (
    <details className="mt-8 rounded-xl border border-neutral-200 bg-white">
      <summary className="cursor-pointer rounded-xl px-5 py-4 font-semibold hover:bg-neutral-50">도면 등록</summary>
      <div className="space-y-5 border-t border-neutral-200 px-5 py-5">
        {!session ? (
          <form onSubmit={signIn} aria-label="운영자 로그인" className="max-w-lg space-y-4">
            <p className="text-sm text-neutral-700">도면을 등록하려면 운영자 계정으로 로그인해주세요.</p>
            <label className="block text-sm font-medium">이메일
              <input name="email" type="email" autoComplete="username" required className={inputStyle} />
            </label>
            <label className="block text-sm font-medium">비밀번호
              <input name="password" type="password" autoComplete="current-password" required className={inputStyle} />
            </label>
            {loginError && <p role="alert" className={alertStyle}>{loginError}</p>}
            <button type="submit" disabled={signingIn} className={primary}>
              {signingIn ? '로그인 중…' : '운영자 로그인'}
            </button>
          </form>
        ) : (
          <button type="button" onClick={signOut} disabled={saving || savingComplex}
            className="min-h-11 rounded-lg border border-neutral-300 px-3 text-sm font-semibold hover:bg-neutral-100 disabled:opacity-50">
            로그아웃
          </button>
        )}

        {session && <CatalogLookup session={session} disabled={saving || savingComplex} onExpired={() => {
          setSession(null);
          setSaveError('로그인이 만료되었습니다. 다시 로그인해주세요.');
        }} onFill={fields => {
          for (const [name, value] of Object.entries(fields)) {
            const input = registrationForm.current?.elements.namedItem(name);
            if (input instanceof HTMLInputElement) input.value = value;
          }
        }} />}

        {hasDraftForm && (
          <form aria-label="공개 도면 등록" ref={registrationForm} onSubmit={register}>
            <fieldset disabled={saving || savingComplex || !session} className="space-y-4">
              <p className="text-sm text-neutral-700">공개 배포가 가능한 도면만 올려주세요. 등록하면 단지 검색에 표시됩니다.</p>
              <div className="grid gap-4 sm:grid-cols-2">
                <label className="block text-sm font-medium">단지명
                  <input name="complex_name" required maxLength={120} className={inputStyle} />
                </label>
                <label className="block text-sm font-medium">단지 주소 (선택)
                  <input name="address" maxLength={200} className={inputStyle} />
                  <span className="mt-1 block text-xs font-normal text-neutral-600">같은 이름의 단지를 구분하고 주소로 검색할 때 사용합니다.</span>
                </label>
                <label className="block text-sm font-medium">타입
                  <input name="plan_type" required maxLength={80} placeholder="예: 84A" className={inputStyle} />
                </label>
                <label className="block text-sm font-medium">전용면적 (㎡)
                  <input name="exclusive_area_m2" type="number" inputMode="decimal" required min="0.01"
                    max="99999.99" step="0.000001" className={inputStyle} />
                </label>
              </div>
              <label className="block text-sm font-medium">도면 이미지 (20MB 이하)
                <input name="image" type="file" accept={catalogImageTypes.join(',')} required
                  className="mt-1 block w-full text-base file:me-3 file:min-h-11 file:rounded-lg file:border file:border-neutral-300 file:bg-neutral-100 file:px-3 file:text-sm file:font-medium sm:text-sm"
                  onChange={event => {
                    setWidthMm(null);
                    setFile(event.target.files?.[0] ?? null);
                    setPreview(null);
                    setSaveError('');
                    setMessage('');
                  }} />
              </label>
              {file && !currentPreview && <p role="status" className="text-sm text-neutral-700">이미지를 확인하는 중입니다.</p>}
              {currentPreview && 'error' in currentPreview && <p role="alert" className={alertStyle}>{currentPreview.error}</p>}
              {currentPreview && 'url' in currentPreview && (
                <FloorPlanCalibrationPreview key={currentPreview.url} url={currentPreview.url}
                  onApply={value => { setWidthMm(value); setSaveError(''); }} />
              )}
              <p id="registration-calibration-status" role="status" className="text-sm font-medium text-neutral-700">
                {widthMm === null ? '등록하려면 도면의 실제 너비를 두 점으로 보정하세요.' : `보정 완료 · 도면 전체 너비 ${widthMm.toLocaleString('ko-KR')} mm`}
              </p>
              <button type="submit" className={primary} aria-describedby="registration-calibration-status"
                disabled={widthMm === null || !currentPreview || !('url' in currentPreview)}>
                {saving ? '등록 중…' : '공개 도면 등록'}
              </button>
            </fieldset>
          </form>
        )}
        {saveError && <p role="alert" className={alertStyle}>{saveError}</p>}
        <p role="status" className={message ? 'text-sm font-medium text-neutral-800' : 'sr-only'}>{message}</p>
      </div>
    </details>
  );
}
