create table sftp_revocations (
  id          bigint generated always as identity primary key,
  user_uuid   uuid,
  server_uuid uuid,
  created_at  timestamptz not null default now(),
  check (user_uuid is not null or server_uuid is not null)
);

create function sftp_revoke_member() returns trigger language plpgsql as $$
begin
  insert into sftp_revocations (user_uuid, server_uuid)
  select u.uuid, s.uuid from users u, servers s where u.id = old.user_id and s.id = old.server_id;
  return null;
end $$;
create trigger sftp_member_changed after update of permissions, user_id, server_id on server_members for each row when (old.* is distinct from new.*) execute function sftp_revoke_member();
create trigger sftp_member_removed after delete on server_members for each row execute function sftp_revoke_member();

create function sftp_revoke_user() returns trigger language plpgsql as $$
begin
  insert into sftp_revocations (user_uuid) values (old.uuid);
  return null;
end $$;
create trigger sftp_user_changed after update of password_hash, suspended_at, admin, username on users for each row
  when (old.password_hash is distinct from new.password_hash or old.suspended_at is distinct from new.suspended_at or old.admin is distinct from new.admin or old.username is distinct from new.username)
  execute function sftp_revoke_user();
create trigger sftp_user_removed after delete on users for each row execute function sftp_revoke_user();

create function sftp_revoke_key() returns trigger language plpgsql as $$
begin
  insert into sftp_revocations (user_uuid) select uuid from users where id = old.user_id;
  return null;
end $$;
create trigger sftp_key_removed after delete on ssh_keys for each row execute function sftp_revoke_key();

create function sftp_revoke_server() returns trigger language plpgsql as $$
begin
  insert into sftp_revocations (server_uuid) values (old.uuid);
  return null;
end $$;
create trigger sftp_server_changed after update of owner_id, status on servers for each row
  when (old.owner_id is distinct from new.owner_id or (new.status is distinct from old.status and new.status in ('suspended', 'installing', 'restoring', 'transferring')))
  execute function sftp_revoke_server();
