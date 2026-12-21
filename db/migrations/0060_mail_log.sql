create table mail_log (
  id          bigint generated always as identity primary key,
  kind        text not null,
  recipient   citext not null,
  user_id     bigint references users on delete cascade,
  subject     text not null default '',
  state       text not null check (state in ('sent', 'failed', 'skipped')),
  provider    text not null default '',
  provider_id text,
  error       text,
  resent_by   bigint references users on delete set null,
  created_at  timestamptz not null default now()
);
create index on mail_log (created_at);
create index on mail_log (user_id);
create index mail_log_wrong on mail_log (id) where state <> 'sent';
