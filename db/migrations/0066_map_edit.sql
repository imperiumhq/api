update server_members set permissions = array_append(permissions, 'map.edit') where 'map.teleport' = any(permissions) and not 'map.edit' = any(permissions);
update server_invites set permissions = array_append(permissions, 'map.edit') where 'map.teleport' = any(permissions) and not 'map.edit' = any(permissions);
