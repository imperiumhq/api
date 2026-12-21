create table plugin_content_exports (
  plugin_id   text not null references plugins on delete cascade,
  server_id   bigint not null references servers on delete cascade,
  exported_at timestamptz not null default now(),
  primary key (plugin_id, server_id)
);
create index on plugin_content_exports (server_id);
