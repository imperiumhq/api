alter table database_hosts add column engine text check (engine in ('mysql', 'mariadb'));
alter table database_hosts add column version text;
alter table database_hosts add column tls text not null default 'off' check (tls in ('off', 'require', 'verify'));
alter table database_hosts add column ca text;
alter table database_hosts add column public_host text;
alter table database_hosts add column public_port int check (public_port between 1 and 65535);
alter table database_hosts add column location_id bigint references locations on delete set null;
alter table database_hosts add column max_connections int not null default 0 check (max_connections >= 0);
alter table database_hosts add column checked_at timestamptz;
alter table database_hosts add column check_error text;
alter table database_hosts add column sized_at timestamptz;

alter table server_databases add column state text not null default 'unknown' check (state in ('unknown', 'creating', 'ready', 'missing', 'conflict'));
alter table server_databases add column error text;
alter table server_databases add column checked_at timestamptz;
alter table server_databases add column size_bytes bigint;
alter table server_databases add column max_connections int not null default 0 check (max_connections >= 0);
alter table server_databases add column created_at timestamptz not null default now();
create index server_databases_server on server_databases (server_id);
create index server_databases_unsure on server_databases (checked_at) where state <> 'ready';

create table database_removals (
  id         bigint generated always as identity primary key,
  host_id    bigint not null references database_hosts on delete cascade,
  name       text not null,
  username   text not null,
  remote     text not null,
  tries      int not null default 0,
  error      text,
  next_at    timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (host_id, name)
);
