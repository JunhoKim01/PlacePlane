import { isProjectLayout, isProjectVersion, PROJECT_CODE, PROJECT_IMAGE_TYPES } from '../supabase/functions/_shared/projectData';
import type { ProjectLayout, ProjectRevision } from '../supabase/functions/_shared/projectData';

const projectUrl = import.meta.env.VITE_SUPABASE_URL?.replace(/\/$/, '');
const publishableKey = import.meta.env.VITE_SUPABASE_PUBLISHABLE_KEY;
export const sharedProjectsEnabled = Boolean(projectUrl && publishableKey);

export function projectCodeFromLink(): string | null {
  return location.hash.startsWith('#/') ? location.hash.slice(2) : null;
}

function projectLink(code: string): string {
  const link = new URL(location.pathname, location.origin);
  link.hash = `/${code}`;
  return link.href;
}

export function setProjectLink(code: string): void {
  history.replaceState(history.state, '', projectLink(code));
}

export function copyProjectLink(code: string): Promise<void> {
  return navigator.clipboard.writeText(projectLink(code));
}

/** status 0은 timeout으로 결과를 확인하지 못한 경우다. 생성이면 같은 createCode로 재시도한다. */
export class ProjectError extends Error {
  constructor(message: string, readonly status: number, readonly code?: string) {
    super(message);
  }
}

/** 요청 하나(응답 본문 읽기 포함)의 최대 대기 시간. 20MiB 도면 업로드를 고려한 값이다. */
export const PROJECT_REQUEST_TIMEOUT_MS = 60_000;
/** 기능 확인(GET ?capabilities=1)용 대기 시간. 본문이 없으므로 짧게 둔다. */
const CAPABILITY_REQUEST_TIMEOUT_MS = 10_000;
/** 기능 확인 결과 캐시 수명. 배포 직후에도 짧은 시간 안에 반영된다. 실패 결과는 캐시하지 않는다. */
const CAPABILITY_CACHE_TTL_MS = 5 * 60_000;
/** 서버가 카탈로그 도면 참조를 거부했을 때 보내는 409 응답 code. */
const CATALOG_IMAGE_UNAVAILABLE_CODE = 'CATALOG_IMAGE_UNAVAILABLE';

/** 카탈로그 도면의 출처. 서버는 이 값으로 도면을 다시 내려받지 않고 참조만 저장한다. */
export type CatalogImageSource = { planId: string; imagePath: string };

const EMPTY_PROJECT_MESSAGE = '도면이나 가구를 하나 이상 추가한 뒤 프로젝트를 만들어주세요.';

/** 새 프로젝트 생성 요청용 48자리 코드. 결과가 확정될 때까지 같은 snapshot과 함께 재사용한다. */
export function createProjectCode(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(24)), byte => byte.toString(16).padStart(2, '0')).join('');
}

function timeoutSignal(signal: AbortSignal | undefined, ms: number) {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  const forward = () => controller.abort(signal?.reason);
  if (signal?.aborted) forward();
  else signal?.addEventListener('abort', forward, { once: true });
  return {
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', forward);
    },
  };
}

async function request<T>(method: string, options: {
  code?: string;
  version?: number;
  body?: FormData;
  signal?: AbortSignal;
  image?: boolean;
  capabilities?: boolean;
  timeoutMs?: number;
}, read: (response: Response) => Promise<T>): Promise<T> {
  if (!sharedProjectsEnabled) throw new Error('공유 프로젝트 서버 연결이 설정되지 않았습니다.');
  const { code, version, body } = options;
  if (code !== undefined && !PROJECT_CODE.test(code)) throw new ProjectError('공유 링크가 올바르지 않습니다.', 404);
  const headers = new Headers({ apikey: publishableKey });
  if (code) headers.set('x-project-code', code);
  if (version !== undefined) headers.set('x-project-version', String(version));
  const endpoint = new URL(`${projectUrl}/functions/v1/shared-projects`);
  if (options.image) endpoint.searchParams.set('image', '1');
  if (options.capabilities) endpoint.searchParams.set('capabilities', '1');
  const timeout = timeoutSignal(options.signal, options.timeoutMs ?? PROJECT_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method, headers, body, signal: timeout.signal, cache: 'no-store', credentials: 'omit',
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new ProjectError(
        typeof data?.error === 'string' ? data.error : '공유 프로젝트에 연결하지 못했습니다.',
        response.status,
        typeof data?.code === 'string' ? data.code : undefined,
      );
    }
    return await read(response);
  } catch (error) {
    if (timeout.timedOut()) throw new ProjectError('서버 응답이 늦어 결과를 확인하지 못했습니다. 다시 시도해주세요.', 0);
    throw error;
  } finally {
    timeout.dispose();
  }
}

function readRevision(value: { version?: unknown; updatedAt?: unknown }): ProjectRevision {
  if (!isProjectVersion(value?.version) || typeof value?.updatedAt !== 'string') {
    throw new Error('프로젝트 저장 정보를 읽을 수 없습니다.');
  }
  return { version: value.version, updatedAt: value.updatedAt };
}

export type LoadedProject = { layout: ProjectLayout; image: Blob | null; revision: ProjectRevision };

export async function loadProject(code: string, signal: AbortSignal): Promise<LoadedProject> {
  const data = await request('GET', { code, signal }, response => response.json());
  // hasImage가 없는 이전 서버 응답은 도면이 있는 것으로 본다.
  if (!isProjectLayout(data?.layout) || (data.hasImage !== undefined && typeof data.hasImage !== 'boolean')) {
    throw new Error('공유 프로젝트 데이터를 읽을 수 없습니다.');
  }
  const revision = readRevision(data);
  const image = data.hasImage === false ? null : await request(
    'GET', { code, version: revision.version, image: true, signal }, response => response.blob(),
  );
  return { layout: data.layout, image, revision };
}

export type SaveProjectOptions = {
  /** 새 프로젝트(POST)에만 사용. 같은 생성 요청의 재시도에서 재사용해 중복 생성을 막는다. */
  createCode?: string;
  /** 기존 프로젝트(PATCH)의 도면을 명시적으로 제거한다. image, catalogImageSource와 함께 쓸 수 없다. */
  removeImage?: boolean;
  /**
   * 카탈로그에서 고른 도면의 출처. image(대체용 Blob)와 함께만 쓴다.
   * 서버가 참조를 지원하면 파일 없이 참조만 보내고, 아니면 image를 업로드한다.
   */
  catalogImageSource?: CatalogImageSource;
  signal?: AbortSignal;
};

function isBoundedString(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= max && value.trim() === value;
}

function isCatalogImageSource(value: unknown): value is CatalogImageSource {
  if (typeof value !== 'object' || value === null) return false;
  const source = value as Partial<CatalogImageSource>;
  return isBoundedString(source.planId, 200) && isBoundedString(source.imagePath, 1024);
}

let capabilityCache: { value: boolean; expiresAt: number } | null = null;

/**
 * 배포된 서버가 카탈로그 도면 참조를 받는지 확인한다. 읽기 전용 요청이며 인증 정보를 쓰지 않는다.
 * 확인 실패(네트워크·구버전 서버 포함)는 false로 보고 Blob 업로드로 대체한다. 실패 결과는 캐시하지 않는다.
 */
async function supportsCatalogImageReferences(signal?: AbortSignal): Promise<boolean> {
  if (capabilityCache && capabilityCache.expiresAt > Date.now()) return capabilityCache.value;
  try {
    const data = await request('GET', {
      capabilities: true, signal, timeoutMs: CAPABILITY_REQUEST_TIMEOUT_MS,
    }, response => response.json());
    const value = data?.catalogImageReferences === true;
    capabilityCache = { value, expiresAt: Date.now() + CAPABILITY_CACHE_TTL_MS };
    return value;
  } catch (error) {
    if (signal?.aborted) throw error;
    return false;
  }
}

/**
 * previous가 없으면 생성(POST), 있으면 갱신(PATCH)한다.
 * PATCH에서 image가 null이고 removeImage가 아니면 기존 도면을 유지한다.
 */
export async function saveProject(
  layout: ProjectLayout,
  image: Blob | null,
  previous?: { code: string; version: number },
  options: SaveProjectOptions = {},
): Promise<{ code: string } & ProjectRevision> {
  if (!isProjectLayout(layout)) throw new Error('프로젝트 이름과 도면 너비, 가구의 치수와 위치를 확인해주세요.');
  if (image && !PROJECT_IMAGE_TYPES.includes(image.type)) {
    throw new Error('공유 도면은 PNG, JPG, WebP, GIF 이미지로 올려주세요.');
  }
  const { createCode, removeImage = false, signal, catalogImageSource } = options;
  if (createCode !== undefined && (previous || !PROJECT_CODE.test(createCode))) {
    throw new Error('새 프로젝트 코드가 올바르지 않습니다.');
  }
  if (removeImage && (!previous || image || catalogImageSource)) {
    throw new Error('도면 제거 요청이 올바르지 않습니다.');
  }
  if (catalogImageSource !== undefined) {
    if (!isCatalogImageSource(catalogImageSource)) throw new Error('카탈로그 도면 정보가 올바르지 않습니다.');
    if (!image) throw new Error('카탈로그 도면 참조는 도면 파일과 함께 저장해야 합니다.');
  }
  if (!previous && !image && layout.items.length === 0) throw new Error(EMPTY_PROJECT_MESSAGE);

  const buildBody = (useReference: boolean) => {
    const body = new FormData();
    if (useReference && catalogImageSource) {
      // 참조 요청에는 layout 필드를 아예 넣지 않는다. 구버전 서버는 layout이 없어 변경 없이 거부한다.
      body.set('catalogLayout', JSON.stringify(layout));
      body.set('catalogPlanId', catalogImageSource.planId);
      body.set('catalogImagePath', catalogImageSource.imagePath);
    } else {
      body.set('layout', JSON.stringify(layout));
      if (image) body.set('image', image, 'floor-plan');
    }
    if (removeImage) body.set('removeImage', '1');
    return body;
  };
  const send = (body: FormData) => request(previous ? 'PATCH' : 'POST', {
    code: previous?.code ?? createCode, version: previous?.version, body, signal,
  }, response => response.json());

  // 참조 요청은 기능을 확인한 서버에만 보낸다. 구버전 서버에 보내면 깨진 프로젝트가 생기거나 도면이 빠질 수 있다.
  // 명시적인 CATALOG_IMAGE_UNAVAILABLE 409에서만 같은 생성 코드·버전으로 Blob 업로드를 한 번 재시도한다.
  // 그 밖의 인증·네트워크·버전 오류는 쓰기 결과가 불확실할 수 있으므로 자동 재시도하지 않는다.
  let data: { code?: unknown; version?: unknown; updatedAt?: unknown };
  if (catalogImageSource && image && await supportsCatalogImageReferences(signal)) {
    try {
      data = await send(buildBody(true));
    } catch (error) {
      if (!(error instanceof ProjectError && error.status === 409 && error.code === CATALOG_IMAGE_UNAVAILABLE_CODE)) {
        throw error;
      }
      data = await send(buildBody(false));
    }
  } else {
    data = await send(buildBody(false));
  }
  // 생성 응답의 code를 사용한다. createCode를 모르는 이전 서버는 자체 발급 코드를 돌려준다.
  const code = previous?.code ?? data?.code;
  if (typeof code !== 'string' || !PROJECT_CODE.test(code)) throw new Error('공유 링크를 읽을 수 없습니다.');
  return { code, ...readRevision(data) };
}

export async function deleteProject(code: string, version: number): Promise<void> {
  await request('DELETE', { code, version }, async () => undefined);
}
