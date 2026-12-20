alter table nodes add column api_url text;
alter table nodes add column token_enc bytea;
alter table nodes add column link_mode text not null default 'http' check (link_mode in ('http', 'link'));
