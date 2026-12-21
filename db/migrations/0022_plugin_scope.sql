create table plugin_server_settings (
  plugin_id  text not null references plugins on delete cascade,
  server_id  bigint not null references servers on delete cascade,
  key        text not null check (length(key) between 1 and 40),
  value      jsonb,
  secret_enc text,
  updated_by bigint references users on delete set null,
  updated_at timestamptz not null default now(),
  primary key (plugin_id, server_id, key)
);
create index on plugin_server_settings (server_id);

create table plugin_server_kv (
  plugin_id  text not null references plugins on delete cascade,
  server_id  bigint not null references servers on delete cascade,
  key        text not null check (length(key) between 1 and 200),
  value      jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (plugin_id, server_id, key)
);
create index on plugin_server_kv (server_id);

alter table activity drop constraint activity_actor_kind_check;
alter table activity add constraint activity_actor_kind_check check (actor_kind in ('user', 'api', 'schedule', 'daemon', 'system', 'webhook', 'plugin'));
