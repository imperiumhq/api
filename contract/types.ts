import type { AdminPermission, EnterpriseFeature } from './permissions'

export type Id = string
export type Time = string

export type Page<T> = { items: T[]; next: string | null }
export type PeopleCounts = { active: number; invited: number; suspended: number; staffWithoutTwoFactor: number }
export type ApiError = { error: { code: string; message: string; field?: string } }

export type Power = 'running' | 'starting' | 'stopping' | 'offline'
export type NodeSays = {
  status: 'ready' | 'node_starting' | 'docker_down' | 'installing' | 'install_failed' | 'install_interrupted' | 'suspended' | 'moving' | 'restoring' | null
  detail: string | null
  startError: string | null
  work: { action: string; step: string; percent: number | null; text: string | null } | null
  disk: { limitMiB: number | null; usedMiB: number; trashMiB: number; over: boolean } | null
  pendingRestart: string[]
  unmet: { what: string; reason: string }[]
}
export type LivePower = Power | 'crashed' | 'unknown'
export type ServerStatus = 'installing' | 'install_failed' | 'reinstall_failed' | 'suspended' | 'restoring' | 'transferring' | null

export type TaskKind = 'game' | 'version' | 'modpack' | 'reinstall' | 'restore' | 'transfer'
export type ServerTask = { id: string; kind: TaskKind; subject: string; state: 'running' | 'done' | 'failed'; steps: string[]; step: string | null; result: Record<string, unknown> | null; error: string | null; startedAt: Time; finishedAt: Time | null }
export type TaskStarted = { task: string; state: 'running' }

export type Me = { id: Id; username: string; email: string; name: string; admin: boolean; twoFactor: boolean; emailVerified: boolean; appearance: Record<string, unknown>; hasPassword: boolean; createdAt: Time; avatar: string | null; locale: string; timeZone: string; pendingEmail: string | null; adminRole: MyAdminRole | null; canCreate: boolean; staff: string | null }
export type MyAdminRole = { id: Id; name: string; permissions: AdminPermission[] }
export type RecoveryCodes = { enabled: boolean; remaining: number }
export type ApiKey = { id: Id; name: string; prefix: string; scopes: string[]; allowedIps: string[]; createdAt: Time; usedAt: Time | null; usedIp: string | null; expiresAt: Time | null }
export type AdminApiKey = ApiKey & { application: boolean; owner: { id: Id; username: string; suspended: boolean } }
export type PersonKeys = {
  passkeys: { id: Id; name: string; createdAt: Time; usedAt: Time | null }[]
  apiKeys: (ApiKey & { application: boolean })[]
  sshKeys: { id: Id; name: string; fingerprint: string; createdAt: Time; usedAt: Time | null }[]
}
export type LimitKey = 'servers' | 'memoryMiB' | 'diskMiB' | 'cpuPct' | 'databases' | 'backups' | 'ports'
export type PersonLimits = Record<LimitKey, number>
export type PersonUsage = Record<LimitKey, number>
export type MyLimits = { canCreate: boolean; staff: boolean; limits: PersonLimits; used: PersonUsage }
export type UserLimits = { defaults: PersonLimits; own: Record<LimitKey, number | null>; used: PersonUsage; staff: boolean }
export type NoticeKind = 'backup' | 'crash' | 'invite' | 'update' | 'login' | 'node' | 'plugin'
export type NotificationPref = { event: NoticeKind; email: boolean; push: boolean; discord: boolean }
export type QuietHours = { from: string; to: string; tz: string }
export type NotificationSettings = { prefs: NotificationPref[]; email: { ready: boolean; reason: 'off' | 'unverified' | null }; discord: { set: boolean; error: string | null }; quietHours: QuietHours | null }

export type ServerCard = {
  id: Id
  name: string
  game: string
  software: string
  version: string
  icon: string | null
  address: string
  node: string
  status: ServerStatus
  power: LivePower
  players: number | null
  slots: number | null
  folder: string | null
  tags: string[]
  pinned: boolean
  owner: boolean
  ownerName: string
  limits: CardLimits
  cpuPct: number | null
  memMiB: number | null
}

export type CardLimits = { memoryMiB: number; cpuPct: number; diskMiB: number }

export type Limits = { memoryMiB: number; swapMiB: number; diskMiB: number; cpuPct: number; databases: number; backups: number; ports: number }

export type CreateServerBody = {
  name: string
  description?: string
  template: string
  node?: string
  location?: string
  memory: number
  disk: number
  cpu?: number
  swap?: number
  image?: string
  variables?: Record<string, string>
  port?: number
  subdomain?: string | { name: string; zone: string }
  owner?: string
  databases?: number
  backups?: number
  ports?: number
  startup?: string
  allocation?: string
  allocations?: string[]
  threads?: string | null
  ioWeight?: number
  oomKiller?: boolean
  pids?: number | null
  start?: boolean
  eula?: boolean
  backup?: { cron: string; timezone?: string }
  externalId?: string | null
}

export type Server = ServerCard & {
  uuid: string
  description: string
  limits: Limits
  permissions: string[]
  features: string[]
  autoUpdate: boolean
  crashRestart: boolean
  parent: Id | null
  children: { id: Id; name: string }[]
  task: ServerTask | null
  sync: { waiting: boolean; since: Time | null; error: string | null }
  nodeSays: NodeSays | null
  maintenance: boolean
  suspended: { at: Time | null; reason: string } | null
}

export type Stats = { power: Power; cpuPct: number; memMiB: number; diskMiB: number; rxBytes: number; txBytes: number; uptimeSecs: number; players: number | null }

export type Allocation = { id: Id; ip: string; alias: string | null; port: number; primary: boolean; note: string; variable: string | null }
export type CustomDomain = { id: Id; domain: string; kind: 'game' | 'web'; port: number; status: 'pending' | 'checking' | 'active' | 'failed'; error: string | null; records: DnsRecord[] }
export type DnsRecord = { type: 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'SRV'; name: string; value: string; optional?: boolean }

export type BackupUpload = { state: 'waiting' | 'sending' | 'stored' | 'failed'; storage: string; pct: number; error: string | null; retryAt: Time | null }
export type Backup = {
  id: Id
  name: string
  bytes: number | null
  ok: boolean | null
  locked: boolean
  error: string | null
  createdAt: Time
  completedAt: Time | null
  making: { pct: number | null } | null
  source: 'manual' | 'schedule'
  offsite: boolean
  upload: BackupUpload | null
  restore: { state: 'running' | 'done' | 'failed'; error: string | null } | null
}
export type Losses = {
  server: { id: Id; name: string }
  splits: { id: Id; name: string }[]
  databases: number
  addresses: string[]
  backups: { count: number; locked: number; nodes: { name: string; count: number; bytes: number }[]; storages: { name: string; count: number; bytes: number }[] }
}
export type StorageTest = { ok: boolean; node: string | null; checks: { name: 'multipart' | 'write' | 'read' | 'delete'; ok: boolean; error: string | null }[]; message: string }
export type ScheduleStep = { action: 'command' | 'power' | 'backup' | 'delete_files' | 'wait' | 'announce'; payload: string; delaySecs: number; continueOnFailure: boolean }
export type Schedule = { id: Id; name: string; cron: string; timezone: string; enabled: boolean; onlyWhenOnline: boolean; lastRunAt: Time | null; nextRunAt: Time | null; lastOk: boolean | null; lastError: string | null; waiting: { since: Time; reason: string | null } | null; paused: string | null; steps: ScheduleStep[] }
export type ScheduleRun = { id: Id; startedAt: Time; finishedAt: Time | null; ok: boolean; skipped: boolean; error: string | null }

export type MailState = 'sent' | 'failed' | 'skipped'
export type MailLogEntry = { id: Id; kind: string; to: string; subject: string; state: MailState; provider: string; providerId: string | null; error: string | null; at: Time; user: { id: Id; username: string } | null; resentBy: string | null; canResend: boolean }
export type Member = { id: Id; user: { id: Id; username: string; email: string }; permissions: string[]; createdAt: Time }
export type MyInvite = { id: Id; server: string; by: string | null; permissions: string[]; expiresAt: Time }
export type Invite = { email: string; permissions: string[]; expiresAt: Time }

export type Activity = { id: Id; event: string; subject: string; actor: { kind: string; name: string } | null; properties: Record<string, unknown>; ip: string | null; at: Time }
export type AccountActivity = Activity & { server: Id | null; serverName: string | null }

export type ContentKind = 'plugin' | 'mod' | 'datapack' | 'modpack' | 'workshop' | 'addon' | 'resource' | 'bedrock_pack' | 'framework'
export type ContentSource = 'modrinth' | 'hangar' | 'curseforge' | 'spigot' | 'steam' | 'github' | 'cfx' | 'umod' | 'upload' | 'url'
export type Installed = { id: Id; kind: ContentKind; source: ContentSource; projectId: string; versionId: string | null; versionName: string | null; name: string; path: string; world: string | null; enabled: boolean; sort: number; latest: string | null; latestName: string | null; dependsOn: Id[] }
export type ContentSearchHit = { projectId: string; name: string; description: string; author: string; version: string | null; downloads: number; iconUrl: string | null; url: string }
export type WorkshopCollection = { id: string; title: string; items: { id: string; title: string; updatedAt: Time | null; found: boolean }[] }
export type VersionChange = { software: string; version: string; build: string | null; variables: Record<string, string>; template: Id; backup: Id | null } & TaskStarted

export type GamePlayer = { id: Id; gameId: string; name: string; online: boolean; ping: number | null; sessionSecs: number | null; playtimeSecs: number; identifiers: Record<string, string>; watched: boolean; banned: boolean; firstSeen: Time; lastSeen: Time }
export type ActionField = { key: string; label: string; type: 'text' | 'number' | 'toggle' | 'select' | 'player' | 'destination'; required?: boolean; placeholder?: string; min?: number; max?: number; options?: { value: string; label: string }[] }
export type PlayerProvider = { id: string; actions: { id: GameAction; inputs: ActionField[] }[] }
export type FileTask = { id: string; kind: 'pull' | 'copy' | 'compress' | 'decompress'; state: 'running' | 'done' | 'failed'; result: { path?: string | null; bytes?: number | null; verified?: boolean; entries?: number | null } | null; error: string | null }
export type GameAction = 'message' | 'warn' | 'mute' | 'unmute' | 'kick' | 'ban' | 'unban' | 'teleport' | 'heal' | 'freeze' | 'unfreeze' | 'kill' | 'strip' | 'revive' | 'slay' | 'respawn' | 'op' | 'deop' | 'whitelist_add' | 'whitelist_remove' | 'note'
export type Ban = { id: Id; playerId: Id | null; identifier: string; name: string; reason: string; by: string | null; at: Time; until: Time | null; liftedAt?: Time | null }
export type PlayerLists = { ops: { uuid: string; name: string; level: number }[]; whitelist: { uuid: string; name: string }[] }
export type PlayerNote = { id: Id; kind: 'note' | 'warning' | 'watch'; body: string; by: string | null; at: Time }
export type Broadcast = { id: Id; message: string; everyMins: number; enabled: boolean }

export type GitRepo = { id: Id; name: string; repository: string; branch: string; sourceDir: string; targetDir: string; mode: 'overwrite' | 'mirror'; keep: string[]; private: boolean; autoDeploy: boolean; after: 'none' | 'restart' | 'command'; command: string; webhookUrl: string }
export type Deploy = { id: Id; repo: Id; commit: string; message: string; trigger: 'push' | 'manual' | 'test'; author: string; status: 'queued' | 'running' | 'success' | 'failed'; error: string | null; startedAt: Time; finishedAt: Time | null }

export type UsagePoint = { t: Time; cpu: number | null; cpuPeak: number | null; mem: number | null; disk: number | null; rx: number | null; tx: number | null; players: number | null }

export type Job = { id: Id; kind: string; status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; progress: number | null; step: string | null; error: string | null }

export type TemplateDefaults = { memoryMiB?: number; cpuPct?: number; diskMiB?: number }
export type TemplateChoice = { id: Id; game: string; software: string; name: string; description: string; images: { label: string; image: string }[]; defaults: TemplateDefaults; variables: { env: string; name: string; description: string; defaultValue: string; rules: string; userEditable: boolean }[] }
export type GameKind = 'game' | 'voice' | 'bot' | 'app'
export type GameInfo = { id: string; name: string; ownName: boolean; kind: GameKind; enabled: boolean; order: number | null; templates: number; servers: number; memoryMiB: number | null; cpuPct: number | null; diskMiB: number | null }
export type TemplatePart = 'description' | 'author' | 'images' | 'startup' | 'stop' | 'ready' | 'files' | 'logs' | 'install' | 'features' | 'denylist' | 'variables'
export type TemplateChange = { part: TemplatePart; before: string; after: string }
export type EggReading = {
  name: string
  game: string
  software: string
  description: string
  author: string
  images: { label: string; image: string }[]
  startup: string
  stop: string
  ready: string[]
  files: string[]
  features: string[]
  installImage: string | null
  installEntrypoint: string | null
  installScript: string | null
  variables: { env: string; name: string; description: string; defaultValue: string; rules: string; userViewable: boolean; userEditable: boolean }[]
  notes: string[]
}
export type LostValue = { env: string; name: string; servers: number }
export type TemplateMatch = { id: Id; name: string; game: string; software: string; servers: number; changes: TemplateChange[]; mine: TemplatePart[] | null; lost: LostValue[] }
export type EggPreview = { name: string; egg: unknown; reading: EggReading | null; match: TemplateMatch | null; error: string | null }
export type TemplateOrigin = { repo: string; path: string; commit: string; sha: string; license: string; print: string }
export type TemplateVersion = { id: Id; reason: 'edit' | 'import' | 'store' | 'restore'; by: string | null; at: Time; origin: TemplateOrigin | null }
export type StoreRepo = { id: Id; repo: string; branch: string | null; license: string; enabled: boolean; commit: string | null; eggs: number; skipped: number; error: string | null; syncedAt: Time | null; syncing: boolean }
export type StoreUpdate = { template: Id; name: string; game: string; software: string; servers: number; repo: string }
export type StoreView = { repos: StoreRepo[]; total: number; updates: StoreUpdate[]; token: boolean; pausedUntil: Time | null }
export type StoreEgg = { id: Id; name: string; description: string; author: string; game: string; software: string; repo: string; path: string; installed: { id: Id; name: string }[] }
export type StoreEggs = { items: StoreEgg[]; total: number }
export type StoreEggDetail = StoreEgg & { commit: string; sha: string; license: string; format: string; exportedAt: Time | null; link: string; licenseLink: string; reading: EggReading; similar: { id: Id; name: string }[] }
export type TemplateUpdate = { egg: Id; sha: string; commit: string; repo: string; path: string; license: string; link: string; notes: string[]; skipped: boolean; match: TemplateMatch }
export type LocationChoice = { id: Id; short: string; name: string; country: string; nodes: number; freeMemoryMiB: number | null; freeDiskMiB: number | null; freePorts: number }
export type SftpDetails = { host: string; port: number; username: string; fingerprint: string | null; passwords: boolean; ready: boolean; message: string | null }

export type LiveCounts = Record<LivePower, number>
export type LiveRow = { id: Id; status: ServerStatus; power: LivePower; players: number | null; cpuPct: number; memMiB: number; diskMiB: number; waiting: boolean }
export type AdminLive = { at: Time; total: number; newest: Id | null; silent: Id[]; servers: LiveRow[] }
export type Problem = { id: string; tone: 'bad' | 'warn'; kind: 'crash' | 'node' | 'backup' | 'disk' | 'update' | 'ports' | 'mail'; title: string; body: string; at: Time | null; to: string }

export type LicenseState = 'none' | 'active' | 'grace' | 'expired' | 'invalid'
export type LicensePayload = { id: string; customer: string; email: string; plan: 'enterprise'; features: string[]; seats: number; issuedAt: Time; expiresAt: Time }
export type LicenseStatus = {
  state: LicenseState
  license: LicensePayload | null
  error: string | null
  keyConfigured: boolean
  features: EnterpriseFeature[]
  graceEndsAt: Time | null
  nodes: { used: number; seats: number | null; over: boolean }
}

export type AdminRole = { id: Id; name: string; description: string; permissions: AdminPermission[]; members: number; createdAt: Time; updatedAt: Time }

export type Secret = { set: boolean }
export type SsoDomainRules = { allowedDomains: string[]; requireFor: string[]; defaultRole: Id | null }
export type OidcSettings = SsoDomainRules & { enabled: boolean; name: string; issuer: string; clientId: string; secret: Secret; scopes: string }
export type SamlSettings = SsoDomainRules & { enabled: boolean; name: string; entryPoint: string; idpIssuer: string; idpCert: string; spEntityId: string }
export type SsoSettings = { oidc: OidcSettings; saml: SamlSettings; callbacks: { oidc: string; saml: string; metadata: string } }
export type ScimStatus = { enabled: boolean; baseUrl: string; createdAt: Time | null; lastUsedAt: Time | null }
export type AuditRetention = { days: number | null }

export type LoginStyle = 'centered' | 'split' | 'bleed' | 'minimal' | 'console' | 'showcase'
export type LoginLook = { style: LoginStyle; tagline: string; background: string | null; showServers: boolean }
export type CustomizeGroup = 'mode' | 'layout' | 'accent' | 'fonts' | 'shape' | 'consoleBar' | 'themes' | 'look'
export type CustomizeValues = {
  theme: 'light' | 'dark' | 'system'
  layout: 'side' | 'top'
  accent: 'blue' | 'cobalt' | 'teal' | 'emerald' | 'orange' | 'rose' | 'graphite'
  font: 'geist' | 'inter' | 'manrope' | 'jakarta' | 'dyslexic'
  mono: 'geist' | 'jetbrains' | 'plex'
  density: 'compact' | 'cozy' | 'roomy'
  radius: 'sharp' | 'subtle' | 'default' | 'round' | 'soft'
  consoleBar: boolean
}
export type CustomizePolicy = { enabled: boolean; version: number; groups: Record<CustomizeGroup, boolean>; values: CustomizeValues; themes: string[] }
export type CustomizeReset = CustomizePolicy & { cleared: number }
export type Branding = { name: string; logoUrl: string | null; faviconUrl: string | null; accent: string | null; hideAttribution: boolean; login: LoginLook; customize: CustomizePolicy }
export type BrandingSettings = { name: string; logoUrl: string; accent: string; hideAttribution: boolean; hideAttributionLicensed: boolean; login: LoginLook }
export type PublicServer = { name: string; game: string; status: 'online' | 'starting' | 'offline'; players: number | null }
export type AuthMethods = { password: boolean; passkey: boolean; oauth: ('discord' | 'github' | 'google')[]; sso: { id: 'oidc' | 'saml'; name: string }[]; registration: 'open' | 'invite' | 'off'; setup: boolean; captcha: { siteKey: string } | null }

export type UpdateChannel = 'stable' | 'beta'
export type UpdateState = 'waiting' | 'running' | 'done' | 'failed' | 'rolled_back' | 'stuck' | 'restored'
export type UpdateStep = 'check' | 'download' | 'backup' | 'install' | 'health' | 'rollback'
export type UpdateNode = { id: Id; name: string; from: string | null; state: 'waiting' | 'running' | 'done' | 'failed' | 'skipped'; error: string | null }
export type UpdateRun = {
  id: string
  kind: 'panel' | 'nodes'
  from: string
  to: string
  state: UpdateState
  step: UpdateStep | null
  steps: { step: UpdateStep; at: Time }[]
  message: string | null
  migrations: string[]
  backup: { id: string; at: Time; bytes: number } | null
  nodes: UpdateNode[]
  actor: string | null
  startedAt: Time
  finishedAt: Time | null
}
export type UpdateRelease = { version: string; channel: UpdateChannel; releasedAt: Time; notes: string; needsInstaller: boolean }
export type Updates = {
  installed: string
  withdrawn: string | null
  helper: boolean
  panelHere: boolean
  checks: { enabled: boolean; forcedOff: boolean; channel: UpdateChannel; checkedAt: Time | null; error: string | null }
  latest: UpdateRelease | null
  nodeTarget: string | null
  nodes: { id: Id; name: string; version: string | null; online: boolean; behind: boolean; selfUpdate: boolean }[]
  current: UpdateRun | null
  history: UpdateRun[]
  confirm: { password: boolean; passkey: boolean }
}

export type SetupStepId = 'panel' | 'access' | 'email' | 'node' | 'backups' | 'games'
export type SetupStepState = 'todo' | 'done' | 'skipped'
export type SetupChecks = { mail: boolean; storage: boolean; nodes: number; nodesOnline: number; freePorts: number; templates: number; servers: number }
export type SetupState = { state: 'open' | 'later' | 'finished'; start: boolean; steps: { id: SetupStepId; state: SetupStepState }[]; finishedAt: Time | null; checks: SetupChecks }

export type PluginPermission = 'ui.server' | 'ui.admin' | 'ui.account' | 'servers.read' | 'servers.power' | 'console.read' | 'console.write' | 'files.read' | 'files.write' | 'players.read' | 'players.manage' | 'users.read' | 'nodes.read' | 'storage' | 'routes' | 'jobs' | 'events' | 'network'
export type PluginAsset = { url: string; integrity: string }
export type PluginSettingDef = { key: string; type: 'text' | 'number' | 'toggle' | 'select' | 'color' | 'secret'; label: string; description?: string; default?: string | number | boolean; min?: number; max?: number; options?: { value: string; label: string }[] }
export type PluginVerification = {
  status: 'verified' | 'unverified' | 'invalid'
  label: 'Verified by Imperium' | 'Unverified, not reviewed by Imperium' | 'Signature invalid'
  keyId: string | null
  signer: string | null
  signedAt: Time | null
  verifiedAt: Time | null
  revoked: string | null
}
type PluginBase = { id: string; name: string; version: string; description: string; author: { name: string; url?: string; email?: string } | null; icon: PluginAsset | null; signature: 'verified' | 'unverified' | 'invalid'; verification: PluginVerification }
export type ClientPlugin = PluginBase & { kind: 'plugin'; trusted: boolean; permissions: PluginPermission[]; client: PluginAsset | null; settings: Record<string, unknown> }
export type ClientTheme = PluginBase & {
  kind: 'theme'
  defaultTheme: boolean
  theme: { tweaks: Record<string, string>; tokens: { light?: Record<string, string>; dark?: Record<string, string> }; css: PluginAsset | null; logo: PluginAsset | null; fonts: (PluginAsset & { family: string; weight: string | null; style: 'normal' | 'italic' | null })[] }
}
export type PluginRuntime = { state: 'starting' | 'running' | 'stopping' | 'restarting' | 'stopped'; isolation: 'sandbox' | 'process' | null; logs: string[] }
export type AdminPlugin = (ClientPlugin | ClientTheme) & {
  manifest: Record<string, unknown>
  enabled: boolean
  trusted: boolean
  requested: PluginPermission[]
  permissions: PluginPermission[]
  network: string[]
  settingsSchema: PluginSettingDef[]
  settings: Record<string, unknown>
  packageHash: string
  signedBy: string | null
  disabledReason: string | null
  installedAt: Time
  updatedAt: Time
  enabledAt: Time | null
  runtime: PluginRuntime
}
export type PluginPolicy = { verifiedOnly: boolean; forced: boolean; revocations: { enabled: boolean; url: string | null; issuedAt: Time | null; checkedAt: Time | null; entries: number; error: string | null } }
export type PluginList = { items: (ClientPlugin | ClientTheme | AdminPlugin)[]; theme: ClientTheme | null; policy?: PluginPolicy }
export type PluginInstallResult = { plugin: AdminPlugin; update: boolean; addedPermissions: PluginPermission[]; review: { permissions: PluginPermission[]; network: string[]; signature: 'verified' | 'unverified' | 'invalid'; unverified: boolean; verification: PluginVerification } }
