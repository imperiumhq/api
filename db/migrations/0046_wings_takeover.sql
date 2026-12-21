create table ptero_takeovers (
  node_id     bigint primary key references nodes on delete cascade,
  import_id   uuid not null references ptero_imports on delete cascade,
  token_hash  text not null unique,
  expires_at  timestamptz not null,
  state       text not null default 'waiting' check (state in ('waiting', 'checked', 'paired', 'moving', 'partly', 'done', 'failed', 'rolling_back', 'rolled_back')),
  servers     jsonb not null default '{}',
  facts       jsonb not null default '{}',
  message     text,
  created_by  bigint references users on delete set null,
  created_at  timestamptz not null default now(),
  changed_at  timestamptz not null default now()
);

create table ptero_moves (
  server_id   bigint primary key references servers on delete cascade,
  import_id   uuid not null references ptero_imports on delete cascade,
  from_node   bigint not null references nodes on delete cascade,
  to_node     bigint not null references nodes on delete cascade,
  allocations jsonb not null,
  old_allocations jsonb not null,
  was_running boolean not null default false,
  state       text not null default 'sending' check (state in ('sending', 'done', 'failed', 'put_back')),
  error       text,
  bytes       bigint not null default 0,
  started_by  bigint references users on delete set null,
  started_at  timestamptz not null default now(),
  finished_at timestamptz
);
create index on ptero_moves (import_id);
