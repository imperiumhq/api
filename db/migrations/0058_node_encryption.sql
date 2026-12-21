alter table nodes
  add column tls_cert text,
  add column encrypted_at timestamptz,
  add column paired_at timestamptz,
  add column token_next_enc bytea,
  add column key_changed_at timestamptz;

alter table node_enrol_tokens add column token_enc bytea;
