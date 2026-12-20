create table plugins (
  id              text primary key check (id ~ '^[a-z0-9]+(-[a-z0-9]+)*(\.[a-z0-9]+(-[a-z0-9]+)*)+$' and length(id) <= 48),
  version         text not null,
  kind            text not null check (kind in ('plugin', 'theme')),
  manifest        jsonb not null,
  files           jsonb not null default '{}',
  enabled         boolean not null default false,
  trusted         boolean not null default false,
  granted         text[] not null default '{}',
  settings        jsonb not null default '{}',
  secrets_enc     jsonb not null default '{}',
  package_hash    text not null,
  signature       text not null check (signature in ('verified', 'unverified')),
  signed_by       text,
  default_theme   boolean not null default false,
  disabled_reason text,
  installed_by    bigint references users on delete set null,
  enabled_by      bigint references users on delete set null,
  installed_at    timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  enabled_at      timestamptz
);
create unique index plugins_one_default_theme on plugins (default_theme) where default_theme;

create table plugin_kv (
  plugin_id  text not null references plugins on delete cascade,
  user_id    bigint references users on delete cascade,
  key        text not null check (length(key) between 1 and 200),
  value      jsonb not null,
  updated_at timestamptz not null default now()
);
create unique index plugin_kv_key on plugin_kv (plugin_id, coalesce(user_id, 0), key);

create table plugin_jobs (
  plugin_id   text not null references plugins on delete cascade,
  job         text not null,
  every_ms    bigint not null,
  last_run_at timestamptz,
  next_run_at timestamptz not null default now(),
  last_error  text,
  primary key (plugin_id, job)
);

alter table notifications drop constraint notifications_kind_check;
alter table notifications add constraint notifications_kind_check check (kind in ('backup', 'crash', 'invite', 'update', 'login', 'node', 'plugin'));
