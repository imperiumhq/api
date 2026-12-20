alter table servers add column listed_public boolean not null default false;

create table branding_assets (
  kind       text primary key check (kind in ('login-background')),
  hash       text not null,
  mime       text not null check (mime in ('image/png', 'image/jpeg', 'image/webp')),
  bytes      bytea not null,
  width      int not null,
  height     int not null,
  updated_at timestamptz not null default now(),
  updated_by bigint references users on delete set null
);
