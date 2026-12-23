alter table admin_roles add column scim_made boolean not null default false;

update admin_roles r set scim_made = true
where r.external_id is not null or r.description = 'Made by your identity provider.'
  or exists (select 1 from audit_log a where a.action = 'scim.group_create' and a.target = r.name::text);
