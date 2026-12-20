create extension if not exists citext;

create table users (
  id            bigint generated always as identity primary key,
  uuid          uuid not null unique default gen_random_uuid(),
  username      citext not null unique check (username ~ '^[a-zA-Z0-9_.-]{2,32}$'),
  email         citext not null unique,
  email_verified_at timestamptz,
  name          text not null default '',
  password_hash text,
  admin         boolean not null default false,
  suspended_at  timestamptz,
  suspended_reason text,
  totp_secret   bytea,
  totp_enabled_at timestamptz,
  locale        text not null default 'en',
  appearance    jsonb not null default '{}',
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);

create table recovery_codes (
  id       bigint generated always as identity primary key,
  user_id  bigint not null references users on delete cascade,
  code_hash text not null,
  used_at  timestamptz
);
create index on recovery_codes (user_id);

create table passkeys (
  id            bigint generated always as identity primary key,
  user_id       bigint not null references users on delete cascade,
  name          text not null,
  credential_id bytea not null unique,
  public_key    bytea not null,
  sign_count    bigint not null default 0,
  transports    text[] not null default '{}',
  created_at    timestamptz not null default now(),
  used_at       timestamptz
);
create index on passkeys (user_id);

create table oauth_links (
  id          bigint generated always as identity primary key,
  user_id     bigint not null references users on delete cascade,
  provider    text not null check (provider in ('discord', 'github', 'google')),
  subject     text not null,
  handle      text not null default '',
  created_at  timestamptz not null default now(),
  unique (provider, subject),
  unique (user_id, provider)
);

create table sessions (
  id          text primary key,
  user_id     bigint not null references users on delete cascade,
  ip          inet,
  user_agent  text not null default '',
  city        text not null default '',
  two_factor_ok boolean not null default false,
  created_at  timestamptz not null default now(),
  seen_at     timestamptz not null default now(),
  expires_at  timestamptz not null
);
create index on sessions (user_id);
create index on sessions (expires_at);

create table api_keys (
  id          bigint generated always as identity primary key,
  user_id     bigint not null references users on delete cascade,
  name        text not null,
  prefix      text not null unique,
  secret_hash text not null,
  scopes      text[] not null default '{}',
  allowed_ips cidr[] not null default '{}',
  application boolean not null default false,
  created_at  timestamptz not null default now(),
  used_at     timestamptz,
  expires_at  timestamptz
);
create index on api_keys (user_id);

create table ssh_keys (
  id          bigint generated always as identity primary key,
  user_id     bigint not null references users on delete cascade,
  name        text not null,
  fingerprint text not null,
  public_key  text not null,
  created_at  timestamptz not null default now(),
  used_at     timestamptz,
  unique (user_id, fingerprint)
);

create table email_tokens (
  token_hash  text primary key,
  user_id     bigint not null references users on delete cascade,
  purpose     text not null check (purpose in ('verify', 'reset', 'change')),
  new_email   citext,
  expires_at  timestamptz not null
);

create table notifications (
  id         bigint generated always as identity primary key,
  user_id    bigint not null references users on delete cascade,
  server_id  bigint,
  kind       text not null check (kind in ('backup', 'crash', 'invite', 'update', 'login', 'node')),
  title      text not null,
  body       text not null default '',
  read_at    timestamptz,
  created_at timestamptz not null default now()
);
create index on notifications (user_id, created_at desc);

create table notification_prefs (
  user_id  bigint not null references users on delete cascade,
  event    text not null,
  email    boolean not null default true,
  push     boolean not null default true,
  discord  boolean not null default false,
  primary key (user_id, event)
);

create table panel_settings (
  key        text primary key,
  value      jsonb not null,
  updated_at timestamptz not null default now(),
  updated_by bigint references users on delete set null
);
