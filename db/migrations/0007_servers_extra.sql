alter table backups add column if not exists daemon_id text;
alter table schedules add column if not exists daemon_id uuid;
alter table crash_reports add column if not exists log text not null default '';
alter table crash_reports add column if not exists reason text not null default '';
alter table crash_reports add column if not exists exit_code bigint;
alter table crash_reports add column if not exists oom_killed boolean not null default false;
alter table crash_reports add column if not exists shared_url text;
create unique index if not exists crash_reports_server_file on crash_reports (server_id, file);
