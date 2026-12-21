alter table servers add column accept_eula boolean not null default false;
alter table nodes add column sftp_port int check (sftp_port between 1 and 65535);
