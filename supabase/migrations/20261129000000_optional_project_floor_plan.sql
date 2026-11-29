-- 도면 없이 가구만 있는 프로젝트와 도면 제거를 허용한다.
-- 기존 행의 image_path는 그대로 유지되며 고유 제약은 NULL 여러 개를 허용한다.
alter table public.shared_projects alter column image_path drop not null;
