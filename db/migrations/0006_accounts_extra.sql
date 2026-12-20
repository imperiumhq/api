alter table users add column totp_pending bytea;
alter table users add column totp_last_step bigint not null default 0;

create table webauthn_challenges (
  id          text primary key,
  user_id     bigint references users on delete cascade,
  challenge   text not null,
  expires_at  timestamptz not null
);
create index on webauthn_challenges (expires_at);

create index on email_tokens (user_id, purpose);
