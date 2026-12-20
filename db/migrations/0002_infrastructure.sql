create table locations (
  id         bigint generated always as identity primary key,
  short      text not null unique,
  name       text not null,
  created_at timestamptz not null default now()
);

create table nodes (
  id             bigint generated always as identity primary key,
  uuid           uuid not null unique default gen_random_uuid(),
  location_id    bigint references locations on delete set null,
  name           text not null unique,
  fqdn           text not null,
  public         boolean not null default true,
  maintenance    boolean not null default false,
  daemon_version text,
  cert_fingerprint text,
  memory_mib     bigint not null,
  memory_over    int not null default 0 check (memory_over >= -1),
  disk_mib       bigint not null,
  disk_over      int not null default 0 check (disk_over >= -1),
  cpu_threads    int,
  facts          jsonb not null default '{}',
  last_seen_at   timestamptz,
  created_at     timestamptz not null default now()
);

create table node_enrol_tokens (
  token_hash  text primary key,
  node_id     bigint references nodes on delete cascade,
  created_by  bigint references users on delete set null,
  expires_at  timestamptz not null,
  used_at     timestamptz
);

create table allocations (
  id         bigint generated always as identity primary key,
  node_id    bigint not null references nodes on delete cascade,
  ip         inet not null,
  alias      text,
  port       int not null check (port between 1 and 65535),
  dedicated  boolean not null default false,
  server_id  bigint,
  note       text not null default '',
  unique (node_id, ip, port)
);
create index on allocations (server_id);

create table templates (
  id           bigint generated always as identity primary key,
  uuid         uuid not null unique default gen_random_uuid(),
  game         text not null,
  software     text not null,
  name         text not null,
  description  text not null default '',
  author       text not null default '',
  images       jsonb not null default '{}',
  startup      text not null,
  stop         text not null default 'stop',
  config_files jsonb not null default '{}',
  config_startup jsonb not null default '{}',
  config_logs  jsonb not null default '{}',
  install_image  text,
  install_entry  text,
  install_script text,
  features     text[] not null default '{}',
  file_denylist text[] not null default '{}',
  source       jsonb,
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now(),
  unique (game, software, name)
);

create table template_variables (
  id          bigint generated always as identity primary key,
  template_id bigint not null references templates on delete cascade,
  env         text not null check (env ~ '^[A-Z_][A-Z0-9_]*$'),
  name        text not null,
  description text not null default '',
  default_value text not null default '',
  rules       text not null default '',
  user_viewable boolean not null default true,
  user_editable boolean not null default true,
  sort        int not null default 0,
  unique (template_id, env)
);

create table database_hosts (
  id        bigint generated always as identity primary key,
  name      text not null,
  host      text not null,
  port      int not null default 3306,
  username  text not null,
  password_enc bytea not null,
  node_id   bigint references nodes on delete set null,
  max_databases int
);

create table backup_destinations (
  id        bigint generated always as identity primary key,
  name      text not null,
  kind      text not null check (kind in ('local', 's3', 'b2')),
  config_enc bytea,
  is_default boolean not null default false
);
create unique index one_default_destination on backup_destinations (is_default) where is_default;

create table mounts (
  id        bigint generated always as identity primary key,
  name      text not null unique,
  source    text not null,
  target    text not null,
  read_only boolean not null default true,
  user_mountable boolean not null default false
);
create table mount_nodes (mount_id bigint references mounts on delete cascade, node_id bigint references nodes on delete cascade, primary key (mount_id, node_id));
create table mount_templates (mount_id bigint references mounts on delete cascade, template_id bigint references templates on delete cascade, primary key (mount_id, template_id));
