alter table imports add column beat_at timestamptz;
alter table imports add column files_done int;
alter table git_deploys add column beat_at timestamptz;
create index imports_open on imports (started_at) where finished_at is null;
create index git_deploys_open on git_deploys (started_at) where finished_at is null;
