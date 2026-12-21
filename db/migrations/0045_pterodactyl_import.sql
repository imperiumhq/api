create table ptero_imports (
  id          uuid primary key default gen_random_uuid(),
  state       text not null default 'reading' check (state in ('reading', 'ready', 'importing', 'imported', 'failed', 'undoing', 'undone', 'finished')),
  failed_at   text check (failed_at in ('reading', 'importing', 'undoing')),
  kind        text not null check (kind in ('mysql', 'dump', 'api')),
  label       text not null default '',
  source_enc  bytea,
  key_enc     bytea,
  choice      jsonb not null default '{}',
  preview     jsonb,
  progress    jsonb,
  report      jsonb,
  error       text,
  runs        int not null default 0,
  activity_at bigint not null default 0,
  actor_id    bigint references users on delete set null,
  lease_until timestamptz not null default now(),
  created_at  timestamptz not null default now(),
  changed_at  timestamptz not null default now(),
  read_at     timestamptz,
  imported_at timestamptz,
  finished_at timestamptz
);
create unique index ptero_imports_one_open on ptero_imports ((true)) where finished_at is null;

create table ptero_snapshots (
  import_id uuid not null references ptero_imports on delete cascade,
  name      text not null,
  part      int not null,
  data      bytea not null,
  primary key (import_id, name, part)
);

create table ptero_links (
  kind      text not null check (kind in ('location', 'template', 'user', 'ssh_key', 'node', 'allocation', 'database_host', 'mount', 'server', 'schedule', 'database', 'backup')),
  ref       text not null,
  target    bigint not null,
  parent    text,
  created   boolean not null,
  print     text not null default '',
  import_id uuid not null references ptero_imports on delete cascade,
  linked_at timestamptz not null default now(),
  primary key (kind, ref)
);
create index on ptero_links (import_id, kind);
create index on ptero_links (kind, target);
create index on ptero_links (parent) where parent is not null;

create table ptero_unlocks (
  session_id text primary key references sessions on delete cascade,
  until      timestamptz not null
);

alter table template_variables drop constraint template_variables_env_check;
alter table template_variables add constraint template_variables_env_check check (env ~ '^[A-Za-z_][A-Za-z0-9_]*$');
