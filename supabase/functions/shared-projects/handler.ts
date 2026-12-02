import {
  isProjectLayout, isProjectVersion, MAX_IMAGE_BYTES, PROJECT_CODE, PROJECT_IMAGE_TYPES,
} from '../_shared/projectData.ts';
import type { ProjectLayout } from '../_shared/projectData.ts';

export type StoredProject = {
  id: string;
  layout: ProjectLayout;
  /** 이 프로젝트가 직접 올린 비공개 도면. catalog_image_path와 동시에 값을 가질 수 없다. */
  image_path: string | null;
  /** 카탈로그(공개 버킷)의 이미지 버전 경로 참조. */
  catalog_image_path: string | null;
  version: number;
  updated_at: string;
};

export type StoredRevision = { version: number; updated_at: string };

export type NewProjectRow = {
  id: string;
  code_hash: string;
  layout: ProjectLayout;
  image_path: string | null;
  catalog_image_path: string | null;
};

export type ProjectUpdateRow = {
  layout: ProjectLayout;
  image_path: string | null;
  catalog_image_path: string | null;
  version: number;
  updated_at: string;
};

/** 새 카탈로그 참조가 게시 중인 도면의 현재 이미지가 아닐 때(DB SQLSTATE PC001) insert/update가 던진다. */
export class CatalogImageUnavailableError extends Error {
  constructor() {
    super('Catalog image reference is unavailable');
  }
}

const CATALOG_IMAGE_PATH = /^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9_-]+\.(?:png|jpg|jpeg|webp|gif)$/;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

// DB와 Storage 접근 경계. 운영에서는 index.ts의 Supabase 구현을, 테스트에서는 메모리 구현을 쓴다.
export interface ProjectStore {
  findByCodeHash(codeHash: string): Promise<StoredProject | null>;
  /** 고유 제약 위반이면 null을 반환한다. */
  insert(row: NewProjectRow): Promise<StoredRevision | null>;
  /** id와 기대 버전이 모두 일치할 때만 갱신한다. 일치하지 않으면 null. */
  update(id: string, expectedVersion: number, row: ProjectUpdateRow): Promise<StoredRevision | null>;
  /** id와 기대 버전이 모두 일치할 때만 삭제한다. */
  delete(id: string, expectedVersion: number): Promise<boolean>;
  isImageReferenced(path: string): Promise<boolean>;
  uploadImage(path: string, image: File): Promise<void>;
  downloadImage(path: string): Promise<Blob>;
  removeImage(path: string): Promise<void>;
  /** 카탈로그 버킷에서 읽는다. 호출 전에 공유 코드와 버전을 확인해야 한다. */
  downloadCatalogImage(path: string): Promise<Blob>;
  /** 퇴역됐고 카탈로그·프로젝트 참조가 모두 없는 경로인지(SQL catalog_image_cleanup_candidate). */
  isCatalogImageCleanupCandidate(path: string): Promise<boolean>;
  /** Storage API로만 삭제한다(SQL로 storage.objects를 지우지 않는다). */
  removeCatalogImage(path: string): Promise<void>;
  /** record_catalog_file_cleanup 결과. 정리 완료가 확인되면 true, 아직 남았으면 false. */
  recordCatalogImageCleanup(path: string): Promise<boolean>;
}

const allowedOrigins = new Set([
  'https://junhokim01.github.io',
  'http://127.0.0.1:5173',
  'http://localhost:5173',
]);

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function hashProjectCode(code: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(code))));
}

export function createSharedProjectsHandler(getStore: () => ProjectStore | null) {
  return async (request: Request): Promise<Response> => {
    const origin = request.headers.get('origin');
    const headers = new Headers({ 'Cache-Control': 'no-store', Vary: 'Origin' });
    const json = (data: object, status = 200) => Response.json(data, { status, headers });
    const fail = (status: number, error: string) => json({ error }, status);
    if (origin && !allowedOrigins.has(origin)) return fail(403, '허용되지 않은 접속 주소입니다.');
    if (origin) headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    headers.set('Access-Control-Allow-Headers', 'apikey, content-type, x-project-code, x-project-version');
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers });
    if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(request.method)) return fail(405, '지원하지 않는 요청입니다.');
    // 읽기 전용 기능 확인. 공유 코드와 저장소 접근이 필요 없다.
    if (request.method === 'GET' && new URL(request.url).searchParams.get('capabilities') === '1') {
      return json({ catalogImageReferences: true });
    }

    try {
      const store = getStore();
      if (!store) return fail(503, '공유 프로젝트 서버가 연결되지 않았습니다.');

      const code = request.headers.get('x-project-code');
      let current: StoredProject | null = null;
      if (request.method !== 'POST') {
        if (code === null || !PROJECT_CODE.test(code)) return fail(404, '공유 프로젝트를 찾을 수 없습니다.');
        current = await store.findByCodeHash(await hashProjectCode(code));
        if (!current) return fail(404, '공유 프로젝트를 찾을 수 없습니다.');
      } else if (code !== null && !PROJECT_CODE.test(code)) {
        return fail(400, '새 프로젝트 코드가 올바르지 않습니다.');
      }

      // DB가 참조하지 않는 파일만 지운다. 정리 실패는 응답 결과를 바꾸지 않는다.
      const cleanup = async (path: string | null) => {
        if (!path) return;
        try {
          if (await store.isImageReferenced(path)) return;
          await store.removeImage(path);
        } catch {
          console.error('공유 도면 파일 정리 실패', path);
        }
      };
      // 이 프로젝트가 놓는 카탈로그 참조. 다른 프로젝트나 카탈로그가 더 쓰는 동안은 파일을 지우지 않는다.
      // 후보 확인과 완료 기록은 SQL이 판정하고, 실패하면 운영자 정리 대기열이 재시도한다.
      const releaseCatalog = async (path: string | null) => {
        if (!path) return;
        try {
          if (!await store.isCatalogImageCleanupCandidate(path)) return;
          await store.removeCatalogImage(path);
          if (!await store.recordCatalogImageCleanup(path)) console.error('카탈로그 도면 파일 정리 대기', path);
        } catch {
          console.error('카탈로그 도면 파일 정리 실패', path);
        }
      };
      const conflict = () => fail(409, '다른 사람이 먼저 저장하거나 삭제했어요. 최신 버전을 확인해주세요.');

      if (request.method === 'GET' && current) {
        if (new URL(request.url).searchParams.get('image') === '1') {
          const version = Number(request.headers.get('x-project-version'));
          if (!isProjectVersion(version)) return fail(400, '도면 버전이 올바르지 않습니다.');
          if (current.version !== version) return conflict();
          const image = current.image_path ? await store.downloadImage(current.image_path)
            : current.catalog_image_path ? await store.downloadCatalogImage(current.catalog_image_path)
            : null;
          if (!image) return fail(404, '이 프로젝트에는 도면이 없습니다.');
          headers.set('Content-Type', image.type);
          headers.set('X-Content-Type-Options', 'nosniff');
          return new Response(image, { headers });
        }
        return json({
          layout: current.layout,
          hasImage: current.image_path !== null || current.catalog_image_path !== null,
          version: current.version,
          updatedAt: current.updated_at,
        });
      }

      if (current) {
        const version = Number(request.headers.get('x-project-version'));
        if (!isProjectVersion(version)) return fail(400, '저장 버전이 올바르지 않습니다.');
        if (current.version !== version) return conflict();
        if (request.method === 'DELETE') {
          if (!await store.delete(current.id, version)) return conflict();
          await cleanup(current.image_path);
          await releaseCatalog(current.catalog_image_path);
          return new Response(null, { status: 204, headers });
        }
      }

      if (Number(request.headers.get('content-length')) > MAX_IMAGE_BYTES + 1024 * 1024) {
        return fail(413, '도면은 20MB 이하로 올려주세요.');
      }

      let form: FormData;
      let layout: unknown;
      let referenceRequested = false;
      let planField: string | null = null;
      let pathField: string | null = null;
      try {
        form = await request.formData();
        // 카탈로그 참조 저장은 catalogLayout과 두 참조 필드만 보낸다. 옛 layout 필드는 다운그레이드 방지를 위해 받지 않는다.
        const legacy = form.get('layout');
        const catalogLayout = form.get('catalogLayout');
        const planValue = form.get('catalogPlanId');
        const pathValue = form.get('catalogImagePath');
        referenceRequested = catalogLayout !== null || planValue !== null || pathValue !== null;
        if (referenceRequested) {
          if (legacy !== null || typeof catalogLayout !== 'string'
            || typeof planValue !== 'string' || typeof pathValue !== 'string') {
            return fail(400, '등록 도면 참조 요청이 올바르지 않습니다.');
          }
          planField = planValue;
          pathField = pathValue;
        }
        const value = referenceRequested ? catalogLayout : legacy;
        if (typeof value !== 'string' || value.length > 300_000) return fail(400, '배치 데이터가 올바르지 않습니다.');
        layout = JSON.parse(value);
      } catch {
        return fail(400, '저장 요청을 읽을 수 없습니다.');
      }
      if (!isProjectLayout(layout)) return fail(400, '프로젝트 이름, 도면 너비, 가구 데이터를 확인해주세요.');
      const image = form.get('image');
      if (image !== null && (!(image instanceof File) || !PROJECT_IMAGE_TYPES.includes(image.type)
        || image.size === 0 || image.size > MAX_IMAGE_BYTES)) {
        return fail(400, '20MB 이하의 PNG, JPG, WebP, GIF 도면을 사용해주세요.');
      }
      const removeField = form.get('removeImage');
      if (removeField !== null && removeField !== '1') return fail(400, '도면 제거 요청이 올바르지 않습니다.');
      const removeImage = removeField === '1';
      if (removeImage && (!current || image !== null)) return fail(400, '도면 제거 요청이 올바르지 않습니다.');

      // 카탈로그 도면 참조: 두 필드를 함께 보내야 하고 레이아웃의 도면 id와 같아야 하며 다른 도면 출처와 섞을 수 없다.
      let catalogPath: string | null = null;
      if (referenceRequested) {
        if (planField === null || pathField === null
          || !UUID.test(planField) || !CATALOG_IMAGE_PATH.test(pathField) || pathField.length > 300
          || layout.catalogPlanId === undefined || layout.catalogPlanId.toLowerCase() !== planField.toLowerCase()
          || image !== null || removeImage) {
          return fail(400, '등록 도면 참조 요청이 올바르지 않습니다.');
        }
        catalogPath = pathField;
      }

      if (!current) {
        if (image === null && catalogPath === null && layout.items.length === 0) {
          return fail(400, '도면이나 가구를 하나 이상 추가한 뒤 프로젝트를 만들어주세요.');
        }
        // 코드를 보내지 않는 이전 클라이언트에는 서버가 코드를 발급한다.
        const projectCode = code ?? hex(crypto.getRandomValues(new Uint8Array(24)));
        const codeHash = await hashProjectCode(projectCode);
        // 같은 코드의 재시도: 최초 저장본(버전 1)이면 그 결과를 돌려주고, 이미 갱신됐으면 덮어쓰지 않고 409.
        const replay = async (): Promise<Response | null> => {
          const existing = await store.findByCodeHash(codeHash);
          if (!existing) return null;
          if (existing.version !== 1) return conflict();
          return json({
            code: projectCode,
            hasImage: existing.image_path !== null || existing.catalog_image_path !== null,
            version: existing.version,
            updatedAt: existing.updated_at,
          });
        };
        if (code !== null) {
          const replayed = await replay();
          if (replayed) return replayed;
        }

        const id = crypto.randomUUID();
        let imagePath: string | null = null;
        if (image instanceof File) {
          imagePath = `${id}/${crypto.randomUUID()}`;
          await store.uploadImage(imagePath, image);
        }
        let created: StoredRevision | null;
        try {
          created = await store.insert({
            id, code_hash: codeHash, layout, image_path: imagePath, catalog_image_path: catalogPath,
          });
        } catch (error) {
          await cleanup(imagePath);
          throw error;
        }
        if (!created) {
          await cleanup(imagePath);
          const replayed = code !== null ? await replay() : null;
          if (replayed) return replayed;
          throw new Error('Project insert conflict');
        }
        return json({
          code: projectCode,
          hasImage: imagePath !== null || catalogPath !== null,
          version: created.version,
          updatedAt: created.updated_at,
        }, 201);
      }

      // 도면 출처는 명시적인 교체·제거가 있을 때만 바뀐다. 배치만 저장하면 두 출처 모두 그대로 유지한다.
      let imagePath = removeImage || catalogPath !== null ? null : current.image_path;
      const nextCatalogPath =removeImage || image instanceof File ? null : catalogPath ?? current.catalog_image_path;
      let uploaded: string | null = null;
      if (image instanceof File) {
        uploaded = `${current.id}/${crypto.randomUUID()}`;
        await store.uploadImage(uploaded, image);
        imagePath = uploaded;
      }
      let saved: StoredRevision | null;
      try {
        saved = await store.update(current.id, current.version, {
          layout, image_path: imagePath, catalog_image_path: nextCatalogPath,
          version: current.version + 1, updated_at: new Date().toISOString(),
        });
      } catch (error) {
        await cleanup(uploaded);
        throw error;
      }
      if (!saved) {
        await cleanup(uploaded);
        return conflict();
      }
      if (current.image_path !== imagePath) await cleanup(current.image_path);
      if (current.catalog_image_path !== nextCatalogPath) await releaseCatalog(current.catalog_image_path);
      return json({
        hasImage: imagePath !== null || nextCatalogPath !== null, version: saved.version, updatedAt: saved.updated_at,
      });
    } catch (error) {
      // 오래된 참조는 빈 도면이나 이전 도면 유지로 성공시키지 않고 호출자가 구분할 수 있게 409로 알린다.
      if (error instanceof CatalogImageUnavailableError) {
        return json({
          error: '선택한 등록 도면이 더 이상 사용할 수 없어요. 도면을 다시 선택해주세요.',
          code: 'CATALOG_IMAGE_UNAVAILABLE',
        }, 409);
      }
      return fail(502, '공유 프로젝트를 처리하지 못했습니다. 잠시 후 다시 시도해주세요.');
    }
  };
}
