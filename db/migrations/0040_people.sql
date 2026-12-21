alter table email_tokens drop constraint email_tokens_purpose_check;
alter table email_tokens add constraint email_tokens_purpose_check check (purpose in ('verify', 'reset', 'change', 'invite'));
alter table email_tokens add column created_at timestamptz not null default now();

alter table users add column external_id text unique;
alter table users add column note text not null default '';

create table user_limits (
  user_id    bigint primary key references users on delete cascade,
  servers    int check (servers >= -1),
  memory_mib int check (memory_mib >= -1),
  disk_mib   int check (disk_mib >= -1),
  cpu_pct    int check (cpu_pct >= -1),
  databases  int check (databases >= -1),
  backups    int check (backups >= -1),
  ports      int check (ports >= -1),
  updated_at timestamptz not null default now(),
  updated_by bigint references users on delete set null
);

alter table sessions add column impersonator_id bigint references users on delete cascade;
alter table sessions add column return_id text references sessions on delete cascade;
create index sessions_return on sessions (return_id) where return_id is not null;

alter table api_keys add column used_ip inet;

create table login_devices (
  user_id    bigint not null references users on delete cascade,
  token_hash text not null,
  created_at timestamptz not null default now(),
  seen_at    timestamptz not null default now(),
  primary key (user_id, token_hash)
);
create index login_devices_seen on login_devices (seen_at);

create table signups (
  token_hash    text primary key,
  username      citext not null check (username ~ '^[a-zA-Z0-9_.-]{2,32}$'),
  email         citext not null,
  name          text not null default '',
  password_hash text not null,
  created_at    timestamptz not null default now(),
  expires_at    timestamptz not null
);
create index signups_email on signups (email);
create index signups_expires on signups (expires_at);
