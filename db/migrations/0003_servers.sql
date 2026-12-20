create table folders (
  id       bigint generated always as identity primary key,
  user_id  bigint not null references users on delete cascade,
  name     text not null,
  sort     int not null default 0,
  unique (user_id, name)
);

create table servers (
  id            bigint generated always as identity primary key,
  uuid          uuid not null unique default gen_random_uuid(),
  short_id      text not null unique default substr(md5(random()::text), 1, 8),
  owner_id      bigint not null references users on delete restrict,
  node_id       bigint not null references nodes on delete restrict,
  template_id   bigint not null references templates on delete restrict,
  parent_id     bigint references servers on delete cascade,
  allocation_id bigint,
  name          text not null check (length(name) between 1 and 64),
  description   text not null default '',
  icon          text,
  game          text not null,
  software      text not null,
  version       text not null default '',
  status        text check (status in ('installing', 'install_failed', 'reinstall_failed', 'suspended', 'restoring', 'transferring')),
  memory_mib    int not null check (memory_mib >= 0),
  swap_mib      int not null default 0 check (swap_mib >= -1),
  disk_mib      int not null check (disk_mib >= 0),
  cpu_pct       int not null default 0 check (cpu_pct >= 0),
  io_weight     int not null default 500 check (io_weight between 10 and 1000),
  threads       text,
  oom_killer    boolean not null default false,
  slots         int not null default 0,
  database_limit int not null default 0,
  backup_limit  int not null default 0,
  port_limit    int not null default 0,
  startup       text not null,
  image         text not null,
  auto_update   boolean not null default false,
  crash_restart boolean not null default true,
  installed_at  timestamptz,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index on servers (owner_id);
create index on servers (node_id);
create index on servers (parent_id);

alter table allocations add foreign key (server_id) references servers on delete set null;
alter table servers add foreign key (allocation_id) references allocations on delete set null;
alter table notifications add foreign key (server_id) references servers on delete cascade;

create table server_variables (
  server_id   bigint not null references servers on delete cascade,
  variable_id bigint not null references template_variables on delete cascade,
  value       text not null,
  primary key (server_id, variable_id)
);

create table server_places (
  user_id   bigint not null references users on delete cascade,
  server_id bigint not null references servers on delete cascade,
  folder_id bigint references folders on delete set null,
  tags      text[] not null default '{}',
  pinned    boolean not null default false,
  primary key (user_id, server_id)
);

create table server_members (
  id          bigint generated always as identity primary key,
  server_id   bigint not null references servers on delete cascade,
  user_id     bigint not null references users on delete cascade,
  permissions text[] not null default '{}',
  created_at  timestamptz not null default now(),
  unique (server_id, user_id)
);

create table server_invites (
  token_hash  text primary key,
  server_id   bigint not null references servers on delete cascade,
  email       citext not null,
  permissions text[] not null default '{}',
  invited_by  bigint references users on delete set null,
  expires_at  timestamptz not null,
  accepted_at timestamptz
);

create table activity (
  id          bigint generated always as identity primary key,
  server_id   bigint references servers on delete cascade,
  actor_id    bigint references users on delete set null,
  actor_kind  text not null default 'user' check (actor_kind in ('user', 'api', 'schedule', 'daemon', 'system', 'webhook')),
  event       text not null,
  subject     text not null default '',
  properties  jsonb not null default '{}',
  ip          inet,
  created_at  timestamptz not null default now()
);
create index on activity (server_id, created_at desc);
create index on activity (actor_id, created_at desc);

create table audit_log (
  id         bigint generated always as identity primary key,
  actor_id   bigint references users on delete set null,
  action     text not null,
  target     text not null default '',
  before     jsonb,
  after      jsonb,
  ip         inet,
  created_at timestamptz not null default now()
);
create index on audit_log (created_at desc);

create table backups (
  id           bigint generated always as identity primary key,
  uuid         uuid not null unique default gen_random_uuid(),
  server_id    bigint not null references servers on delete cascade,
  destination_id bigint references backup_destinations on delete set null,
  name         text not null,
  ignored      text[] not null default '{}',
  locked       boolean not null default false,
  checksum     text,
  bytes        bigint,
  ok           boolean,
  error        text,
  created_at   timestamptz not null default now(),
  completed_at timestamptz
);
create index on backups (server_id, created_at desc);

create table schedules (
  id          bigint generated always as identity primary key,
  server_id   bigint not null references servers on delete cascade,
  name        text not null,
  cron        text not null,
  timezone    text not null default 'UTC',
  enabled     boolean not null default true,
  only_when_online boolean not null default false,
  last_run_at timestamptz,
  next_run_at timestamptz
);

create table schedule_steps (
  id          bigint generated always as identity primary key,
  schedule_id bigint not null references schedules on delete cascade,
  sort        int not null,
  action      text not null check (action in ('command', 'power', 'backup', 'delete_files', 'wait', 'announce')),
  payload     text not null default '',
  delay_secs  int not null default 0,
  continue_on_failure boolean not null default false,
  unique (schedule_id, sort)
);

create table server_databases (
  id        bigint generated always as identity primary key,
  server_id bigint not null references servers on delete cascade,
  host_id   bigint not null references database_hosts on delete restrict,
  name      text not null,
  username  text not null,
  password_enc bytea not null,
  remote    text not null default '%',
  unique (host_id, name)
);

create table extra_ports (
  server_id     bigint not null references servers on delete cascade,
  variable      text not null,
  allocation_id bigint not null references allocations on delete cascade,
  primary key (server_id, variable)
);

create table subdomains (
  id         bigint generated always as identity primary key,
  server_id  bigint not null unique references servers on delete cascade,
  name       text not null,
  zone       text not null,
  records    jsonb not null default '[]',
  unique (zone, name)
);

create table custom_domains (
  id         bigint generated always as identity primary key,
  server_id  bigint not null references servers on delete cascade,
  domain     citext not null unique,
  kind       text not null check (kind in ('game', 'web')),
  port       int not null,
  status     text not null default 'pending' check (status in ('pending', 'checking', 'active', 'failed')),
  error      text,
  cert_expires_at timestamptz,
  verified_at timestamptz,
  created_at timestamptz not null default now()
);

create table git_repos (
  id          bigint generated always as identity primary key,
  server_id   bigint not null references servers on delete cascade,
  name        text not null,
  repository  text not null,
  branch      text not null default 'main',
  source_dir  text not null default '/',
  target_dir  text not null default '/',
  mode        text not null default 'overwrite' check (mode in ('overwrite', 'mirror')),
  keep        text[] not null default '{}',
  token_enc   bytea,
  auto_deploy boolean not null default false,
  after       text not null default 'none' check (after in ('none', 'restart', 'command')),
  command     text not null default '',
  webhook_secret_enc bytea not null,
  created_at  timestamptz not null default now()
);

create table git_deploys (
  id          bigint generated always as identity primary key,
  repo_id     bigint not null references git_repos on delete cascade,
  commit_sha  text not null,
  message     text not null default '',
  trigger     text not null check (trigger in ('push', 'manual', 'test')),
  author      text not null default '',
  status      text not null default 'queued' check (status in ('queued', 'running', 'success', 'failed')),
  error       text,
  started_at  timestamptz not null default now(),
  finished_at timestamptz
);
create index on git_deploys (repo_id, started_at desc);

create table import_profiles (
  id         bigint generated always as identity primary key,
  server_id  bigint not null references servers on delete cascade,
  name       text not null,
  protocol   text not null check (protocol in ('sftp', 'ftp', 'ftps')),
  host       text not null,
  port       int not null,
  username   text not null,
  path       text not null default '/',
  secret_enc bytea,
  key_auth   boolean not null default false
);

create table imports (
  id          bigint generated always as identity primary key,
  server_id   bigint not null references servers on delete cascade,
  profile_id  bigint references import_profiles on delete set null,
  source_url  text,
  target_dir  text not null default '/',
  overwrite   boolean not null default false,
  status      text not null default 'queued' check (status in ('queued', 'running', 'done', 'failed', 'cancelled')),
  bytes_done  bigint not null default 0,
  bytes_total bigint,
  error       text,
  started_at  timestamptz not null default now(),
  finished_at timestamptz
);

create table usage_samples (
  server_id bigint not null references servers on delete cascade,
  at        timestamptz not null,
  cpu_pct   real,
  cpu_peak  real,
  mem_mib   int,
  disk_mib  int,
  rx_bytes  bigint,
  tx_bytes  bigint,
  players   int,
  primary key (server_id, at)
);

create table crash_reports (
  id          bigint generated always as identity primary key,
  server_id   bigint not null references servers on delete cascade,
  file        text not null,
  exception   text not null default '',
  diagnoses   jsonb not null default '[]',
  created_at  timestamptz not null default now()
);
create index on crash_reports (server_id, created_at desc);
