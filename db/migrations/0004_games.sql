create table game_players (
  id          bigint generated always as identity primary key,
  server_id   bigint not null references servers on delete cascade,
  game_id     text not null,
  name        text not null,
  identifiers jsonb not null default '{}',
  first_seen  timestamptz not null default now(),
  last_seen   timestamptz not null default now(),
  playtime_secs bigint not null default 0,
  watched     boolean not null default false,
  unique (server_id, game_id)
);
create index on game_players (server_id, last_seen desc);

create table game_bans (
  id         bigint generated always as identity primary key,
  server_id  bigint not null references servers on delete cascade,
  player_id  bigint references game_players on delete set null,
  identifier text not null,
  name       text not null default '',
  reason     text not null default '',
  by_user    bigint references users on delete set null,
  created_at timestamptz not null default now(),
  expires_at timestamptz,
  lifted_at  timestamptz,
  lifted_by  bigint references users on delete set null
);
create index on game_bans (server_id) where lifted_at is null;

create table game_player_notes (
  id         bigint generated always as identity primary key,
  server_id  bigint not null references servers on delete cascade,
  player_id  bigint not null references game_players on delete cascade,
  kind       text not null check (kind in ('note', 'warning', 'watch')),
  body       text not null,
  by_user    bigint references users on delete set null,
  created_at timestamptz not null default now()
);

create table game_actions (
  id         bigint generated always as identity primary key,
  server_id  bigint not null references servers on delete cascade,
  player_id  bigint references game_players on delete set null,
  action     text not null check (action in ('message','warn','mute','unmute','kick','ban','unban','teleport','heal','freeze','unfreeze','kill','strip','revive','slay','respawn','note','server')),
  by_user    bigint references users on delete set null,
  reason     text,
  detail     jsonb not null default '{}',
  command    text not null default '',
  created_at timestamptz not null default now()
);
create index on game_actions (server_id, created_at desc);

create table broadcasts (
  id         bigint generated always as identity primary key,
  server_id  bigint not null references servers on delete cascade,
  message    text not null,
  every_mins int not null check (every_mins > 0),
  enabled    boolean not null default true,
  last_sent_at timestamptz
);

create table map_places (
  id        bigint generated always as identity primary key,
  server_id bigint not null references servers on delete cascade,
  world     text not null default 'overworld',
  name      text not null,
  x         double precision not null,
  z         double precision not null,
  kind      text not null default 'place'
);

create table content_installs (
  id          bigint generated always as identity primary key,
  server_id   bigint not null references servers on delete cascade,
  kind        text not null check (kind in ('plugin', 'mod', 'datapack', 'modpack', 'workshop', 'addon', 'resource', 'bedrock_pack', 'framework')),
  source      text not null check (source in ('modrinth', 'hangar', 'curseforge', 'spigot', 'steam', 'github', 'cfx', 'umod', 'upload', 'url')),
  project_id  text not null,
  version_id  text,
  name        text not null,
  path        text not null,
  world       text,
  enabled     boolean not null default true,
  sort        int not null default 0,
  sha512      text,
  depends_on  bigint[] not null default '{}',
  installed_by bigint references users on delete set null,
  installed_at timestamptz not null default now(),
  updated_at   timestamptz,
  unique (server_id, kind, source, project_id, world)
);
create index on content_installs (server_id, kind);

create table server_secrets (
  server_id bigint not null references servers on delete cascade,
  key       text not null check (key in ('gslt', 'cfx_license', 'rcon_password', 'rustmaps_key', 'companion_token', 'steam_web_key', 'curseforge_key')),
  value_enc bytea not null,
  updated_at timestamptz not null default now(),
  primary key (server_id, key)
);

create table server_game_state (
  server_id bigint not null references servers on delete cascade,
  key       text not null,
  value     jsonb not null,
  updated_at timestamptz not null default now(),
  primary key (server_id, key)
);

create table prompt_dismissals (
  user_id   bigint not null references users on delete cascade,
  server_id bigint not null references servers on delete cascade,
  prompt    text not null,
  until     timestamptz,
  primary key (user_id, server_id, prompt)
);
