create table public.shared_projects (
  id uuid primary key default gen_random_uuid(),
  code_hash text not null unique check (code_hash ~ '^[a-f0-9]{64}$'),
  layout jsonb not null check (jsonb_typeof(layout) = 'object'),
  image_path text not null unique,
  version integer not null default 1 check (version > 0),
  updated_at timestamptz not null default now()
);

alter table public.shared_projects enable row level security;
revoke all on public.shared_projects from public, anon, authenticated;
grant select, insert, update, delete on public.shared_projects to service_role;

insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'shared-floor-plans', 'shared-floor-plans', false, 20971520,
  array['image/png', 'image/jpeg', 'image/webp', 'image/gif']
);
