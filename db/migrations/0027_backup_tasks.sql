alter table backups add column task text check (task is null or char_length(task) <= 64);
create index on backups (created_at) where completed_at is null and task is not null;
