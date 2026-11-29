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
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** 요청 하나(응답 본문 읽기 포함)의 최대 대기 시간. 20MiB 도면 업로드를 고려한 값이다. */
export const PROJECT_REQUEST_TIMEOUT_MS = 60_000;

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
}, read: (response: Response) => Promise<T>): Promise<T> {
  if (!sharedProjectsEnabled) throw new Error('공유 프로젝트 서버 연결이 설정되지 않았습니다.');
  const { code, version, body } = options;
  if (code !== undefined && !PROJECT_CODE.test(code)) throw new ProjectError('공유 링크가 올바르지 않습니다.', 404);
  const headers = new Headers({ apikey: publishableKey });
  if (code) headers.set('x-project-code', code);
  if (version !== undefined) headers.set('x-project-version', String(version));
  const endpoint = new URL(`${projectUrl}/functions/v1/shared-projects`);
  if (options.image) endpoint.searchParams.set('image', '1');
  const timeout = timeoutSignal(options.signal, PROJECT_REQUEST_TIMEOUT_MS);
  try {
    const response = await fetch(endpoint, {
      method, headers, body, signal: timeout.signal, cache: 'no-store', credentials: 'omit',
    });
    if (!response.ok) {
      const data = await response.json().catch(() => null);
      throw new ProjectError(
        typeof data?.error === 'string' ? data.error : '공유 프로젝트에 연결하지 못했습니다.',
        response.status,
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
  /** 기존 프로젝트(PATCH)의 도면을 명시적으로 제거한다. image와 함께 쓸 수 없다. */
  removeImage?: boolean;
  signal?: AbortSignal;
};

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
  const { createCode, removeImage = false, signal } = options;
  if (createCode !== undefined && (previous || !PROJECT_CODE.test(createCode))) {
    throw new Error('새 프로젝트 코드가 올바르지 않습니다.');
  }
  if (removeImage && (!previous || image)) throw new Error('도면 제거 요청이 올바르지 않습니다.');
  if (!previous && !image && layout.items.length === 0) throw new Error(EMPTY_PROJECT_MESSAGE);
  const body = new FormData();
  body.set('layout', JSON.stringify(layout));
  if (image) body.set('image', image, 'floor-plan');
  if (removeImage) body.set('removeImage', '1');
  const data = await request(previous ? 'PATCH' : 'POST', {
    code: previous?.code ?? createCode, version: previous?.version, body, signal,
  }, response => response.json());
  // 생성 응답의 code를 사용한다. createCode를 모르는 이전 서버는 자체 발급 코드를 돌려준다.
  const code = previous?.code ?? data?.code;
  if (typeof code !== 'string' || !PROJECT_CODE.test(code)) throw new Error('공유 링크를 읽을 수 없습니다.');
  return { code, ...readRevision(data) };
}

export async function deleteProject(code: string, version: number): Promise<void> {
  await request('DELETE', { code, version }, async () => undefined);
}
