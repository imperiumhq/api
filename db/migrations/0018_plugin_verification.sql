alter table plugins drop constraint plugins_signature_check;
alter table plugins add constraint plugins_signature_check check (signature in ('verified', 'unverified', 'invalid'));
alter table plugins add column signature_json text;
alter table plugins add column signed_at timestamptz;
alter table plugins add column verified_at timestamptz;
alter table plugins add column revoked_reason text;

create table plugin_revocations (
  id         integer primary key check (id = 1),
  issued_at  timestamptz,
  entries    jsonb not null default '[]',
  fetched_at timestamptz not null default now(),
  last_error text
);
