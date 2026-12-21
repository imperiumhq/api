create table plugin_schedules (
  id          bigint generated always as identity primary key,
  plugin_id   text not null references plugins on delete cascade,
  server_id   bigint not null references servers on delete cascade,
  key         text not null check (char_length(key) between 1 and 40),
  cron        text not null check (char_length(cron) between 1 and 100),
  timezone    text not null default 'UTC' check (char_length(timezone) between 1 and 64),
  payload     jsonb not null default 'null',
  permission  text check (permission is null or char_length(permission) between 1 and 40),
  created_by  bigint references users on delete set null,
  by_user     boolean not null default false,
  enabled     boolean not null default true,
  next_run_at timestamptz not null,
  last_run_at timestamptz,
  last_status text check (last_status is null or last_status in ('ok', 'skipped', 'failed')),
  last_error  text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (plugin_id, server_id, key)
);
create index on plugin_schedules (next_run_at) where enabled;
create index on plugin_schedules (server_id);
