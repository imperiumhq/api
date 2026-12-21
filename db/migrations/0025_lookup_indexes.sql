create index usage_samples_at on usage_samples using brin (at);
create index game_actions_player on game_actions (player_id, created_at desc);
create index game_bans_player on game_bans (player_id, created_at desc);
create index game_player_notes_player on game_player_notes (player_id, created_at desc);
create index notifications_server on notifications (server_id);
create index servers_template on servers (template_id);
create index audit_log_actor on audit_log (actor_id, id desc);
