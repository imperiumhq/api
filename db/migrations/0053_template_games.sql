create table games (
  id         text primary key check (id ~ '^[a-z0-9][a-z0-9_-]{0,39}$'),
  name       text not null default '' check (length(name) <= 64),
  kind       text check (kind in ('game', 'voice', 'bot', 'app')),
  enabled    boolean not null default true,
  sort       int,
  updated_at timestamptz not null default now()
);

alter table templates add column enabled boolean not null default true;
alter table templates add column sort int;
alter table templates add column defaults jsonb not null default '{}' check (jsonb_typeof(defaults) = 'object');

alter table templates add column store_repo text;
alter table templates add column store_path text;
alter table templates add column store_commit text;
alter table templates add column store_sha text;
alter table templates add column store_license text;
alter table templates add column store_skip text;
create index templates_store on templates (store_repo, store_path) where store_repo is not null;

create table template_versions (
  id          bigint generated always as identity primary key,
  template_id bigint not null references templates on delete cascade,
  actor_id    bigint references users on delete set null,
  reason      text not null check (reason in ('edit', 'import', 'store', 'restore')),
  data        jsonb not null,
  origin      jsonb,
  created_at  timestamptz not null default now()
);
create index template_versions_of on template_versions (template_id, id desc);
