create table announcements (
  id          bigint generated always as identity primary key,
  title       text not null,
  body        text not null default '',
  tone        text not null default 'info' check (tone in ('info', 'warn', 'bad')),
  link_label  text not null default '',
  link_url    text not null default '',
  audience    text not null default 'everyone' check (audience in ('everyone', 'servers', 'staff')),
  nodes       bigint[] not null default '{}',
  games       text[] not null default '{}',
  dismissible boolean not null default true,
  starts_at   timestamptz not null default now(),
  ends_at     timestamptz check (ends_at > starts_at),
  created_by  bigint references users on delete set null,
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now()
);
create index announcements_ends on announcements (ends_at);

create table announcement_dismissals (
  announcement_id bigint not null references announcements on delete cascade,
  user_id         bigint not null references users on delete cascade,
  at              timestamptz not null default now(),
  primary key (announcement_id, user_id)
);

create index activity_events on activity (event text_pattern_ops, id desc);
create index activity_actor_events on activity (actor_id, id desc);
