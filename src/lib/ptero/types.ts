export type SourceKind = 'mysql' | 'dump' | 'api'
export type ImportState = 'reading' | 'ready' | 'importing' | 'imported' | 'failed' | 'undoing' | 'undone' | 'finished'
export type GroupId = 'locations' | 'templates' | 'users' | 'keys' | 'nodes' | 'allocations' | 'hosts' | 'mounts' | 'servers' | 'people' | 'schedules' | 'databases' | 'backups' | 'activity'

export type Choice = {
  nodes: string[] | null
  servers: boolean
  users: 'all' | 'needed'
  admins: boolean
  templates: 'all' | 'used'
  schedules: boolean
  databases: boolean
  mounts: boolean
  backups: boolean
  backupStorage: string | null
  activity: boolean
  timezone: string
}

export type Problem = { level: 'stop' | 'warn' | 'note'; group: GroupId | 'panel'; title: string; body: string; items: string[]; total: number }
export type GroupCount = { id: GroupId; found: number; fresh: number; matched: number; left: number }
export type SourceNode = { id: string; name: string; fqdn: string; servers: number; chosen: boolean }
export type KeyState = 'ok' | 'missing' | 'wrong' | 'unneeded'

export type Preview = { flavour: 'pterodactyl' | 'pelican'; key: KeyState; groups: GroupCount[]; nodes: SourceNode[]; admins: string[]; problems: Problem[]; blocked: boolean }
export type Progress = { step: GroupId | 'reading' | 'saving' | 'undo'; detail: string; done: number; total: number; part: number; parts: number }
export type Tally = { created: number; updated: number; same: number; skipped: number }
export type Report = { groups: Partial<Record<GroupId, Tally>>; problems: Problem[]; gone: string[]; undone?: { removed: number; kept: string[] } }

export type TakeoverState = 'waiting' | 'checked' | 'paired' | 'moving' | 'partly' | 'done' | 'failed' | 'rolling_back' | 'rolled_back'
export type Machine = {
  id: string
  name: string
  fqdn: string
  servers: { id: string; uuid: string; name: string; state: 'wings' | 'moving' | 'imperium' | 'failed' | 'elsewhere'; note: string | null; bytes: number }[]
  linked: boolean
  online: boolean
  takeover: { state: TakeoverState; message: string | null; changedAt: string; expiresAt: string } | null
  canSend: boolean
}

export type ImportView = {
  id: string
  state: ImportState
  failedAt: 'reading' | 'importing' | 'undoing' | null
  kind: SourceKind
  label: string
  canReread: boolean
  hasKey: boolean
  choice: Choice
  preview: Preview | null
  progress: Progress | null
  report: Report | null
  error: string | null
  readAt: string | null
  importedAt: string | null
  finishedAt: string | null
  machines: Machine[]
}
