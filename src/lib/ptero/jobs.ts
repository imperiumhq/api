import { isDemo } from '../../demo/mode'
import { sql } from '../db'
import { resumeImports } from './flow'
import { followMoves, sendSchedules } from './machines'

export async function importJobs() {
  if (isDemo()) return {}
  await sql`delete from ptero_unlocks where until < now()`
  return { resumed: await resumeImports(), moved: await followMoves(), schedules: await sendSchedules() }
}
