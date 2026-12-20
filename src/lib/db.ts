import { SQL } from 'bun'

export const sql = new SQL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/imperium')

export type Sql = typeof sql
