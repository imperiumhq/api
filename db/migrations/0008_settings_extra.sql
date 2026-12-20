alter table custom_domains add column if not exists verify_token text not null default substr(md5(random()::text || clock_timestamp()::text), 1, 20);
