import { Hono } from 'hono'
import { databases } from './settings/databases'
import { game } from './settings/game'
import { general } from './settings/general'
import { github, hook } from './settings/github'
import { imports } from './settings/imports'
import { network } from './settings/network'
import { people } from './settings/people'
import { secrets } from './settings/secrets'
import { startup } from './settings/startup'

export const settings = new Hono()

settings.post('/hooks/github/:repo', hook)
for (const r of [startup, network, databases, people, secrets, game, imports, github, general]) settings.route('/', r)
