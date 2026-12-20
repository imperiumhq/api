alter table plugin_revocations add column checked_at timestamptz;
update plugin_revocations set checked_at = fetched_at where last_error is null;
