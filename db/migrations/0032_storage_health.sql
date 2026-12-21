alter table backup_destinations
  add column failing_since timestamptz,
  add column failing_error text,
  add column told_at timestamptz;
