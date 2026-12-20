alter table users add column time_zone text not null default 'UTC';
alter table users add column avatar_url text;
alter table users add column notify_webhook_url text;
alter table users add column quiet_hours jsonb;
alter table users add column weekly_summary boolean not null default false;
