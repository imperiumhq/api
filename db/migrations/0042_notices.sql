alter table notifications add column routed_at timestamptz;
alter table notifications add column mailed boolean not null default false;
update notifications set routed_at = now();
create index notifications_unrouted on notifications (id) where routed_at is null;

create table notification_sends (
  id              bigint generated always as identity primary key,
  notification_id bigint not null references notifications on delete cascade,
  user_id         bigint not null references users on delete cascade,
  channel         text not null check (channel in ('email', 'discord')),
  state           text not null default 'waiting' check (state in ('waiting', 'sent', 'failed')),
  tries           int not null default 0,
  error           text,
  next_at         timestamptz not null default now(),
  done_at         timestamptz,
  unique (notification_id, channel)
);
create index notification_sends_due on notification_sends (next_at) where state = 'waiting';
create index notification_sends_last on notification_sends (user_id, channel, done_at desc) where state = 'sent';

alter table users add column notify_webhook_enc bytea;
alter table users add column notify_webhook_error text;
