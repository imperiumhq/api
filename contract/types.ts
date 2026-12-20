import type { AdminPermission, EnterpriseFeature } from './permissions'

export type Id = string
export type Time = string

export type Page<T> = { items: T[]; next: string | null }
export type ApiError = { error: { code: string; message: string; field?: string } }

export type Power = 'running' | 'starting' | 'stopping' | 'offline'
export type ServerStatus = 'installing' | 'install_failed' | 'reinstall_failed' | 'suspended' | 'restoring' | 'transferring' | null

export type Me = { id: Id; username: string; email: string; name: string; admin: boolean; twoFactor: boolean; emailVerified: boolean; appearance: Record<string, unknown>; hasPassword: boolean; createdAt: Time; avatar: string | null; locale: string; timeZone: string; pendingEmail: string | null; adminRole: MyAdminRole | null }
export type MyAdminRole = { id: Id; name: string; permissions: AdminPermission[] }
export type RecoveryCodes = { enabled: boolean; remaining: number }
export type NotificationPref = { event: 'backup' | 'crash' | 'invite' | 'update' | 'login' | 'node'; email: boolean; push: boolean; discord: boolean }
export type QuietHours = { from: string; to: string; tz: string }
export type NotificationSettings = { prefs: NotificationPref[]; webhookUrl: string | null; quietHours: QuietHours | null; weeklySummary: boolean }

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
  power: Power
  players: number
  slots: number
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
}

export type Stats = { power: Power; cpuPct: number; memMiB: number; diskMiB: number; rxBytes: number; txBytes: number; uptimeSecs: number; players: number | null }

export type Allocation = { id: Id; ip: string; alias: string | null; port: number; primary: boolean; note: string; variable: string | null }
export type CustomDomain = { id: Id; domain: string; kind: 'game' | 'web'; port: number; status: 'pending' | 'checking' | 'active' | 'failed'; error: string | null; records: DnsRecord[] }
export type DnsRecord = { type: 'A' | 'AAAA' | 'CNAME' | 'TXT' | 'SRV'; name: string; value: string; optional?: boolean }

export type Backup = { id: Id; name: string; bytes: number | null; ok: boolean | null; locked: boolean; error: string | null; createdAt: Time; completedAt: Time | null }
export type ScheduleStep = { action: 'command' | 'power' | 'backup' | 'delete_files' | 'wait' | 'announce'; payload: string; delaySecs: number; continueOnFailure: boolean }
export type Schedule = { id: Id; name: string; cron: string; timezone: string; enabled: boolean; onlyWhenOnline: boolean; lastRunAt: Time | null; nextRunAt: Time | null; steps: ScheduleStep[] }

export type Member = { id: Id; user: { id: Id; username: string; email: string }; permissions: string[]; createdAt: Time }
export type Invite = { email: string; permissions: string[]; expiresAt: Time }

export type Activity = { id: Id; event: string; subject: string; actor: { kind: string; name: string } | null; properties: Record<string, unknown>; ip: string | null; at: Time }
export type AccountActivity = Activity & { server: Id | null; serverName: string | null }

export type ContentKind = 'plugin' | 'mod' | 'datapack' | 'modpack' | 'workshop' | 'addon' | 'resource' | 'bedrock_pack' | 'framework'
export type ContentSource = 'modrinth' | 'hangar' | 'curseforge' | 'spigot' | 'steam' | 'github' | 'cfx' | 'umod' | 'upload' | 'url'
export type Installed = { id: Id; kind: ContentKind; source: ContentSource; projectId: string; versionId: string | null; versionName: string | null; name: string; path: string; world: string | null; enabled: boolean; sort: number; latest: string | null; latestName: string | null; dependsOn: Id[] }
export type ContentSearchHit = { projectId: string; name: string; description: string; author: string; version: string | null; downloads: number; iconUrl: string | null; url: string }
export type WorkshopCollection = { id: string; title: string; items: { id: string; title: string; updatedAt: Time | null; found: boolean }[] }
export type VersionChange = { software: string; version: string; build: string | null; variables: Record<string, string>; template: Id; backup: Id | null }

export type GamePlayer = { id: Id; gameId: string; name: string; online: boolean; ping: number | null; sessionSecs: number | null; playtimeSecs: number; identifiers: Record<string, string>; watched: boolean; banned: boolean; firstSeen: Time; lastSeen: Time }
export type GameAction = 'message' | 'warn' | 'mute' | 'unmute' | 'kick' | 'ban' | 'unban' | 'teleport' | 'heal' | 'freeze' | 'unfreeze' | 'kill' | 'strip' | 'revive' | 'slay' | 'respawn' | 'op' | 'deop' | 'whitelist_add' | 'whitelist_remove' | 'note'
export type Ban = { id: Id; playerId: Id | null; identifier: string; name: string; reason: string; by: string | null; at: Time; until: Time | null; liftedAt?: Time | null }
export type PlayerLists = { ops: { uuid: string; name: string; level: number }[]; whitelist: { uuid: string; name: string }[] }
export type PlayerNote = { id: Id; kind: 'note' | 'warning' | 'watch'; body: string; by: string | null; at: Time }
export type Broadcast = { id: Id; message: string; everyMins: number; enabled: boolean }

export type GitRepo = { id: Id; name: string; repository: string; branch: string; sourceDir: string; targetDir: string; mode: 'overwrite' | 'mirror'; keep: string[]; private: boolean; autoDeploy: boolean; after: 'none' | 'restart' | 'command'; command: string; webhookUrl: string }
export type Deploy = { id: Id; repo: Id; commit: string; message: string; trigger: 'push' | 'manual' | 'test'; author: string; status: 'queued' | 'running' | 'success' | 'failed'; error: string | null; startedAt: Time; finishedAt: Time | null }

export type UsagePoint = { t: Time; cpu: number | null; cpuPeak: number | null; mem: number | null; disk: number | null; rx: number | null; tx: number | null; players: number | null }

export type Job = { id: Id; kind: string; status: 'queued' | 'running' | 'done' | 'failed' | 'cancelled'; progress: number | null; step: string | null; error: string | null }

export type TemplateChoice = { id: Id; game: string; software: string; name: string; description: string; images: { label: string; image: string }[]; variables: { env: string; name: string; description: string; defaultValue: string; rules: string; userEditable: boolean }[] }
export type LocationChoice = { id: Id; short: string; name: string; country: string; nodes: number; freeMemoryMiB: number | null; freeDiskMiB: number | null; freePorts: number }
export type SftpDetails = { host: string; port: number; username: string }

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

export type Branding = { name: string; logoUrl: string | null; accent: string | null; hideAttribution: boolean }
export type BrandingSettings = { name: string; logoUrl: string; accent: string; hideAttribution: boolean; hideAttributionLicensed: boolean }
export type AuthMethods = { password: boolean; passkey: boolean; oauth: ('discord' | 'github' | 'google')[]; sso: { id: 'oidc' | 'saml'; name: string }[]; registration: 'open' | 'invite' | 'off' }
