alter table nodes add column backup_destination_id bigint references backup_destinations on delete set null;

alter table backups
  add column node_id bigint references nodes on delete set null,
  add column source text not null default 'manual' check (source in ('manual', 'schedule')),
  add column via text not null default 'node' check (via in ('node', 'panel')),
  add column on_node boolean not null default true,
  add column object jsonb,
  add column upload_state text check (upload_state in ('waiting', 'sending', 'stored', 'failed')),
  add column upload_id text,
  add column part_size bigint,
  add column uploaded bigint not null default 0,
  add column upload_error text,
  add column upload_tries int not null default 0,
  add column upload_next_at timestamptz,
  add column stored_at timestamptz,
  add column restore_state text check (restore_state in ('running', 'done', 'failed')),
  add column restore_error text,
  add column restore_task text,
  add column restore_at timestamptz,
  add column busy_until timestamptz;

update backups b set node_id = s.node_id from servers s where s.id = b.server_id;

create index backups_unsettled on backups (upload_next_at) where upload_state in ('waiting', 'sending') or completed_at is null or restore_state = 'running';
create index backups_scheduled on backups (server_id) where source = 'schedule';

create table backup_removals (
  id             bigint generated always as identity primary key,
  destination_id bigint not null references backup_destinations on delete cascade,
  object         jsonb not null,
  upload_id      text,
  tries          int not null default 0,
  next_at        timestamptz not null default now()
);

create function backup_removed() returns trigger language plpgsql as $$
begin
  insert into backup_removals (destination_id, object, upload_id) values (old.destination_id, old.object, old.upload_id);
  return old;
end $$;

create trigger backup_removed before delete on backups for each row
  when (old.object is not null and old.destination_id is not null) execute function backup_removed();
