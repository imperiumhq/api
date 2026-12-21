alter table subdomains add column state text not null default 'waiting' check (state in ('waiting', 'live', 'failed'));
alter table subdomains add column error text;
alter table subdomains add column tries int not null default 0;
alter table subdomains add column next_at timestamptz not null default now();
alter table subdomains add column cf_zone text;
alter table subdomains add column record_ids text[] not null default '{}';
alter table subdomains add column changed_at timestamptz not null default now();

create table dns_removals (
  id         bigint generated always as identity primary key,
  cf_zone    text not null,
  record_id  text not null,
  name       text not null default '',
  tries      int not null default 0,
  error      text,
  next_at    timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (cf_zone, record_id)
);
