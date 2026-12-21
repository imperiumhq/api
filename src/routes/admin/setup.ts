import { Hono } from 'hono'
import type { SetupStepId, SetupStepState } from '../../../contract/types'
import { admin as requireAdmin } from '../../lib/auth'
import { sql } from '../../lib/db'
import { bad, body } from '../../lib/http'
import { setupRow, setupSteps, setupView, stepStates } from '../../lib/setup'
import { audit, isObj } from './common'

export const setup = new Hono()

setup.get('/admin/setup', async (c) => {
  requireAdmin(c)
  return c.json(await setupView())
})

setup.put('/admin/setup', async (c) => {
  const user = requireAdmin(c)
  const b = await body(c)
  for (const k of Object.keys(b)) if (!['steps', 'state'].includes(k)) throw bad(`${k} is not part of the setup.`, k)
  if (b.steps === undefined && b.state === undefined) throw bad('Send steps or state.')
  if (b.state !== undefined && b.state !== 'later' && b.state !== 'finished') throw bad('state must be later or finished.', 'state')
  const steps = b.steps === undefined ? {} : b.steps
  if (!isObj(steps)) throw bad('steps must be an object.', 'steps')
  for (const [k, v] of Object.entries(steps)) {
    if (!setupSteps.includes(k as SetupStepId)) throw bad(`${k} is not a setup step.`, 'steps')
    if (!stepStates.includes(v as SetupStepState)) throw bad(`steps.${k} must be one of ${stepStates.join(', ')}.`, `steps.${k}`)
  }
  await sql.begin(async (tx) => {
    const was = await setupRow(tx, true)
    const next = { ...was.steps, ...(steps as Partial<Record<SetupStepId, SetupStepState>>) }
    const state = was.state === 'finished' ? 'finished' : ((b.state as 'later' | 'finished' | undefined) ?? was.state)
    const moved = Object.keys(steps).filter((k) => (was.steps[k as SetupStepId] ?? 'todo') !== steps[k])
    if (!moved.length && state === was.state) return
    const done = state === 'finished' && was.state !== 'finished'
    await tx`update panel_setup set steps = ${next}, state = ${state}, updated_at = now(),
      finished_at = case when ${done} then now() else finished_at end, finished_by = case when ${done} then ${user.id}::bigint else finished_by end where id`
    if (moved.length) await audit(c, 'setup.step', moved.join(', '), Object.fromEntries(moved.map((k) => [k, was.steps[k as SetupStepId] ?? 'todo'])), Object.fromEntries(moved.map((k) => [k, steps[k]])), tx)
    if (state !== was.state) await audit(c, state === 'finished' ? 'setup.finish' : 'setup.later', '', { state: was.state }, { state, steps: next }, tx)
  })
  return c.json(await setupView())
})
