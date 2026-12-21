alter table server_invites add column id bigint generated always as identity unique;
create index server_invites_email on server_invites (email) where accepted_at is null;
