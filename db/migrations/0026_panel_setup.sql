create table panel_setup (
  id              boolean primary key default true check (id),
  state           text not null default 'open' check (state in ('open', 'later', 'finished')),
  steps           jsonb not null default '{}',
  finished_at     timestamptz,
  finished_by     bigint references users on delete set null,
  claimed_at      timestamptz,
  code_hash       text,
  code_expires_at timestamptz,
  updated_at      timestamptz not null default now()
);

create function panel_setup_claimed() returns trigger language plpgsql as $$
begin
  insert into panel_setup (id, claimed_at) values (true, now())
    on conflict (id) do update set claimed_at = coalesce(panel_setup.claimed_at, now()), code_hash = null, code_expires_at = null
    where panel_setup.claimed_at is null or panel_setup.code_hash is not null;
  return null;
end $$;

create trigger panel_setup_claimed after insert or update of admin on users for each row when (new.admin) execute function panel_setup_claimed();

insert into panel_setup (id, state, finished_at, claimed_at)
select true,
  case when used then 'finished' else 'open' end,
  case when used then now() end,
  case when exists (select 1 from users where admin) then now() end
from (
  select exists (select 1 from servers)
    or (select count(*) from users) > 1
    or exists (select 1 from panel_settings where key not like 'demo.%')
    or exists (select 1 from branding_assets) as used
) s;
