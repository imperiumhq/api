alter table schedules alter column daemon_id type text using daemon_id::text;

alter table game_actions drop constraint game_actions_action_check;
alter table game_actions add constraint game_actions_action_check check (action in ('message','warn','mute','unmute','kick','ban','unban','teleport','heal','freeze','unfreeze','kill','strip','revive','slay','respawn','note','server','op','deop','whitelist_add','whitelist_remove'));
