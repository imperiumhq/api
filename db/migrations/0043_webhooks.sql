create table webhooks (
  id            bigint generated always as identity primary key,
  name          text not null,
  url_enc       bytea not null,
  host          text not null,
  secret_enc    bytea not null,
  events        text[] not null default '{}',
  enabled       boolean not null default true,
  created_by    bigint references users on delete set null,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  last_ok_at    timestamptz,
  failing_since timestamptz,
  last_error    text
);

create table webhook_deliveries (
  id         bigint generated always as identity primary key,
  webhook_id bigint not null references webhooks on delete cascade,
  event_id   uuid not null default gen_random_uuid(),
  event      text not null,
  payload    jsonb not null,
  state      text not null default 'waiting' check (state in ('waiting', 'sent', 'failed')),
  tries      int not null default 0,
  status     int,
  error      text,
  took_ms    int,
  next_at    timestamptz not null default now(),
  created_at timestamptz not null default now(),
  done_at    timestamptz
);
create index webhook_deliveries_due on webhook_deliveries (next_at) where state = 'waiting';
create index webhook_deliveries_list on webhook_deliveries (webhook_id, id desc);
