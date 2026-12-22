alter table nodes
  add column tls_seen_at timestamptz,
  add column plain_allowed boolean not null default false,
  add column tls_offered text,
  add column tls_offered_at timestamptz,
  add column key_fixed boolean not null default false;

update nodes set tls_seen_at = encrypted_at where tls_cert is not null;

alter table ptero_takeovers
  add column token_enc bytea,
  add column paired_at timestamptz;

update ptero_takeovers t set paired_at = t.changed_at from nodes n where n.id = t.node_id and n.token_enc is not null;
