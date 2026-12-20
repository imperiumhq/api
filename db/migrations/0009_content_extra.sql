alter table content_installs add column version_name text;
alter table content_installs add column files text[] not null default '{}';
