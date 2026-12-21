create table node_batches (
  node_id bigint not null references nodes on delete cascade,
  batch   uuid not null,
  at      timestamptz not null default now(),
  primary key (node_id, batch)
);
create index node_batches_at on node_batches (at);

create table node_samples (
  node_id       bigint not null references nodes on delete cascade,
  at            timestamptz not null,
  cpu_pct       real,
  load1         real,
  mem_used_mib  bigint,
  mem_total_mib bigint,
  disk_used_mib bigint,
  disk_total_mib bigint,
  running       int,
  primary key (node_id, at)
);

alter table nodes add column offline_since timestamptz;
alter table nodes add column offline_told_at timestamptz;

alter table schedules add column sent_cron text;
alter table schedules add column waiting_since timestamptz;
alter table schedules add column wait_error text;
alter table schedules add column last_ok boolean;
alter table schedules add column last_error text;
create index schedules_waiting on schedules (server_id) where waiting_since is not null;
create index schedules_server on schedules (server_id);

create table schedule_removals (
  server_id bigint not null references servers on delete cascade,
  daemon_id text not null,
  node_id   bigint not null references nodes on delete cascade,
  created_at timestamptz not null default now(),
  primary key (server_id, daemon_id)
);

create table schedule_runs (
  id          bigint generated always as identity primary key,
  schedule_id bigint not null references schedules on delete cascade,
  started_at  timestamptz not null,
  finished_at timestamptz,
  ok          boolean not null,
  skipped     boolean not null default false,
  error       text,
  unique (schedule_id, started_at)
);
create index schedule_runs_started on schedule_runs (started_at);
