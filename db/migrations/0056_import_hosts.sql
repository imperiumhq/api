create table import_hosts (
  server_id   bigint not null references servers on delete cascade,
  host        text not null,
  port        int not null,
  fingerprint text not null,
  kind        text not null default '',
  trusted_by  bigint references users on delete set null,
  trusted_at  timestamptz not null default now(),
  primary key (server_id, host, port)
);

alter table imports add column source text;
alter table imports add column files_skipped int;
