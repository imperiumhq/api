alter table plugin_jobs add column cron text check (cron is null or char_length(cron) between 1 and 100);
alter table plugin_jobs add column timezone text check (timezone is null or char_length(timezone) between 1 and 64);
