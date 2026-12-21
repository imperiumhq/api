alter table servers add column spec_dirty_at timestamptz;
alter table servers add column spec_next_at timestamptz;
alter table servers add column spec_tries int not null default 0;
alter table servers add column spec_error text;
alter table servers add column pids_limit int check (pids_limit between 16 and 4194304);
alter table servers add column suspended_at timestamptz;
alter table servers add column suspend_reason text not null default '';
alter table servers add column suspended_from text check (suspended_from in ('installing', 'install_failed', 'reinstall_failed'));
alter table servers add column external_id text;
create unique index servers_external_id on servers (external_id) where external_id is not null;
create index servers_dirty on servers (node_id, spec_dirty_at) where spec_dirty_at is not null;
update servers set suspended_at = updated_at where status = 'suspended';

alter table templates add column run_as text check (run_as ~ '^[0-9]{1,10}(:[0-9]{1,10})?$');

create table server_mounts (
  server_id bigint not null references servers on delete cascade,
  mount_id  bigint not null references mounts on delete cascade,
  primary key (server_id, mount_id)
);
create index server_mounts_mount on server_mounts (mount_id);

create table node_removals (
  id         bigint generated always as identity primary key,
  node_id    bigint not null references nodes on delete cascade,
  uuid       uuid not null,
  name       text not null default '',
  tries      int not null default 0,
  error      text,
  next_at    timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (node_id, uuid)
);
