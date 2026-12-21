create table store_repos (
  id          bigint generated always as identity primary key,
  repo        text not null check (repo ~ '^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9._-]{1,100}$'),
  branch      text,
  license     text not null default '',
  enabled     boolean not null default true,
  commit_sha  text,
  skipped     int not null default 0,
  error       text,
  wanted_at   timestamptz,
  synced_at   timestamptz,
  lease_until timestamptz,
  created_at  timestamptz not null default now()
);
create unique index store_repos_repo on store_repos (lower(repo));

create table store_eggs (
  id          bigint generated always as identity primary key,
  repo_id     bigint not null references store_repos on delete cascade,
  path        text not null,
  slot        text not null,
  sha         text not null,
  commit_sha  text not null,
  print       text not null,
  format      text not null,
  name        text not null,
  author      text not null default '',
  description text not null default '',
  game        text not null,
  software    text not null,
  exported_at timestamptz,
  egg         jsonb not null,
  unique (repo_id, path)
);
create index store_eggs_slot on store_eggs (repo_id, slot);

create table store_state (
  one          boolean primary key default true check (one),
  token_enc    bytea,
  paused_until timestamptz
);

alter table templates add column store_print text;

insert into store_repos (repo) values
  ('pelican-eggs/minecraft'),
  ('pelican-eggs/games-steamcmd'),
  ('pelican-eggs/games-standalone'),
  ('pelican-eggs/voice'),
  ('pelican-eggs/chatbots'),
  ('pelican-eggs/generic'),
  ('pelican-eggs/software'),
  ('pelican-eggs/database');
