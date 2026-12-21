alter table servers add column self_made boolean not null default false;
create index servers_self_made on servers (owner_id) where self_made;
