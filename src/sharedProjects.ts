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

export class ProjectError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

async function request(method: string, options: {
  code?: string;
  version?: number;
  body?: FormData;
  signal?: AbortSignal;
  image?: boolean;
} = {}): Promise<Response> {
  if (!sharedProjectsEnabled) throw new Error('공유 프로젝트 서버 연결이 설정되지 않았습니다.');
  const { code, version, body, signal } = options;
  if (code !== undefined && !PROJECT_CODE.test(code)) throw new ProjectError('공유 링크가 올바르지 않습니다.', 404);
  const headers = new Headers({ apikey: publishableKey });
  if (code) headers.set('x-project-code', code);
  if (version !== undefined) headers.set('x-project-version', String(version));
  const endpoint = new URL(`${projectUrl}/functions/v1/shared-projects`);
  if (options.image) endpoint.searchParams.set('image', '1');
  const response = await fetch(endpoint, {
    method, headers, body, signal, cache: 'no-store', credentials: 'omit',
  });
  if (!response.ok) {
    const data = await response.json().catch(() => null);
    throw new ProjectError(
      typeof data?.error === 'string' ? data.error : '공유 프로젝트에 연결하지 못했습니다.',
      response.status,
    );
  }
  return response;
}

function readRevision(value: { version?: unknown; updatedAt?: unknown }): ProjectRevision {
  if (!isProjectVersion(value?.version) || typeof value?.updatedAt !== 'string') {
    throw new Error('프로젝트 저장 정보를 읽을 수 없습니다.');
  }
  return { version: value.version, updatedAt: value.updatedAt };
}

export async function loadProject(code: string, signal: AbortSignal) {
  const data = await (await request('GET', { code, signal })).json();
  if (!isProjectLayout(data?.layout)) {
    throw new Error('공유 프로젝트 데이터를 읽을 수 없습니다.');
  }
  const revision = readRevision(data);
  const image = await request('GET', { code, version: revision.version, image: true, signal });
  return { layout: data.layout, image: await image.blob(), revision };
}

export async function saveProject(layout: ProjectLayout, image: Blob | null, previous?: { code: string; version: number }) {
  if (!isProjectLayout(layout)) throw new Error('프로젝트 이름과 도면 너비, 가구의 치수와 위치를 확인해주세요.');
  if (image && !PROJECT_IMAGE_TYPES.includes(image.type)) {
    throw new Error('공유 도면은 PNG, JPG, WebP, GIF 이미지로 올려주세요.');
  }
  const body = new FormData();
  body.set('layout', JSON.stringify(layout));
  if (image) body.set('image', image, 'floor-plan');
  const data = await (await request(previous ? 'PATCH' : 'POST', { ...previous, body })).json();
  const code = previous?.code ?? data?.code;
  if (typeof code !== 'string' || !PROJECT_CODE.test(code)) throw new Error('공유 링크를 읽을 수 없습니다.');
  return { code, ...readRevision(data) };
}

export async function deleteProject(code: string, version: number): Promise<void> {
  await request('DELETE', { code, version });
}
