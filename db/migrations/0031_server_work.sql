create table server_work (
  id          uuid primary key default gen_random_uuid(),
  server_id   bigint not null references servers on delete cascade,
  kind        text not null check (kind in ('game', 'version', 'modpack', 'reinstall', 'restore', 'transfer')),
  subject     text not null default '',
  actor_id    bigint references users on delete set null,
  state       text not null default 'running' check (state in ('running', 'done', 'failed')),
  steps       text[] not null default '{}',
  step        text,
  waits       text check (waits in ('installing', 'restoring', 'transferring')),
  touched     boolean not null default false,
  result      jsonb,
  error       text,
  lease_until timestamptz not null,
  started_at  timestamptz not null default now(),
  changed_at  timestamptz not null default now(),
  finished_at timestamptz
);

create unique index server_work_held on server_work (server_id) where finished_at is null;
create index server_work_recent on server_work (server_id, started_at desc);
