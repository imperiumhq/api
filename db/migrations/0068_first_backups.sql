update servers s set backup_limit = 1
where s.backup_limit = 0 and not s.self_made
  and not exists (select 1 from ptero_links l where l.kind = 'server' and l.target = s.id)
  and exists (
    select 1 from schedules c
    where c.id = (select min(f.id) from schedules f where f.server_id = s.id) and c.name = 'Backup'
      and (select array_agg(t.action || t.payload order by t.sort) from schedule_steps t where t.schedule_id = c.id) = array['backup']
      and not exists (select 1 from activity a where a.server_id = s.id and a.event = 'schedule.create' and a.properties->>'schedule' = c.id::text)
  );
