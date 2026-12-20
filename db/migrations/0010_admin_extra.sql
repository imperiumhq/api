alter table locations add column country text not null default '';
alter table locations add column note text not null default '';

alter table mounts add column description text not null default '';

create table server_transfers (
  id            bigint generated always as identity primary key,
  server_id     bigint not null references servers on delete cascade,
  from_node     bigint not null references nodes on delete cascade,
  to_node       bigint not null references nodes on delete cascade,
  allocation_id bigint references allocations on delete set null,
  started_by    bigint references users on delete set null,
  started_at    timestamptz not null default now(),
  finished_at   timestamptz,
  ok            boolean,
  error         text
);
create unique index one_open_transfer on server_transfers (server_id) where finished_at is null;
create index on server_transfers (allocation_id) where finished_at is null;
