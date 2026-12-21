create table update_checks (
  id         boolean primary key default true check (id),
  enabled    boolean not null default true,
  channel    text check (channel in ('stable', 'beta')),
  tried_at   timestamptz,
  checked_at timestamptz,
  error      text,
  issued_at  bigint not null default 0,
  releases   jsonb not null default '[]'
);

create table update_runs (
  id           uuid primary key default gen_random_uuid(),
  kind         text not null check (kind in ('panel', 'nodes')),
  from_version text not null,
  to_version   text not null,
  state        text not null default 'waiting' check (state in ('waiting', 'running', 'done', 'failed', 'rolled_back', 'stuck', 'restored')),
  step         text,
  steps        jsonb not null default '[]',
  message      text,
  migrations   jsonb not null default '[]',
  backup       jsonb,
  nodes        jsonb not null default '[]',
  actor_id     bigint references users on delete set null,
  started_at   timestamptz not null default now(),
  changed_at   timestamptz not null default now(),
  finished_at  timestamptz
);
create unique index update_runs_one_at_a_time on update_runs ((true)) where finished_at is null;
create index update_runs_started on update_runs (started_at desc);
