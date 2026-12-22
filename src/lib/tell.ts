import { sql, type Sql } from './db'

export const tellAdmins = (title: string, body: string, db: Sql = sql, quietDays = 0) => db`
  insert into notifications (user_id, kind, title, body) select id, 'node', ${title}, ${body} from users
  where admin and suspended_at is null and not exists (select 1 from notifications n where n.user_id = users.id and n.title = ${title} and n.created_at > now() - make_interval(days => ${quietDays}))`
