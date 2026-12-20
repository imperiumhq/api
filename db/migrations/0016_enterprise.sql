create table admin_roles (
  id          bigint generated always as identity primary key,
  name        citext not null unique check (length(name) between 1 and 64),
  description text not null default '',
  permissions text[] not null default '{}',
  scim_id     uuid not null unique default gen_random_uuid(),
  external_id text,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);

alter table users add column admin_role_id bigint references admin_roles on delete set null;
alter table users add column scim_external_id text;
alter table users add column scim_hidden_at timestamptz;
create index on users (admin_role_id);

create table sso_links (
  id          bigint generated always as identity primary key,
  user_id     bigint not null references users on delete cascade,
  provider    text not null check (provider in ('oidc', 'saml')),
  subject     text not null,
  created_at  timestamptz not null default now(),
  used_at     timestamptz,
  unique (provider, subject)
);
create index on sso_links (user_id);

create table sso_requests (
  id          text primary key,
  provider    text not null,
  value       text not null,
  expires_at  timestamptz not null
);
create index on sso_requests (expires_at);
