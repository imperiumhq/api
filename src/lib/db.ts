import { SQL } from 'bun'

export const sql = new SQL(process.env.DATABASE_URL ?? 'postgres://postgres:postgres@localhost:5432/imperium')

export type Sql = typeof sql

type Part = Bun.SQL.Query<unknown>

export const allOf = (parts: (Part | null | false | '')[]) => parts.reduce<Part>((all, p) => (p ? sql`${all} and ${p}` : all), sql`true`)
