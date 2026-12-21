export type AnnouncementTone = 'info' | 'warn' | 'bad'
export type AnnouncementAudience = 'everyone' | 'servers' | 'staff'
export type Announcement = { id: string; title: string; body: string; tone: AnnouncementTone; link: { label: string; url: string } | null; dismissible: boolean }
export type AdminAnnouncement = Announcement & { audience: AnnouncementAudience; nodes: string[]; games: string[]; startsAt: string; endsAt: string | null; state: 'planned' | 'showing' | 'over'; dismissed: number; createdBy: string | null; createdAt: string }

export type AdminDomains = { token: 'saved' | 'server' | null; zones: { zone: string; subdomains: number }[]; fromServer: boolean; failing: number }
export type AdminSubdomain = { id: string; address: string; server: { id: string; name: string }; owner: string; state: 'waiting' | 'live' | 'failed'; error: string | null; changedAt: string }
export type AdminCustomDomain = { id: string; domain: string; kind: 'game' | 'web'; server: { id: string; name: string }; owner: string; status: string; error: string | null; createdAt: string }

export type AdminActivityKind = 'signin' | 'account' | 'server'
export type AdminActivity = { id: string; kind: AdminActivityKind; event: string; subject: string; failed: boolean; actor: { id: string | null; name: string; kind: string }; server: { id: string; name: string } | null; properties: Record<string, unknown>; ip: string | null; at: string }

export type AdminBackup = { id: string; name: string; server: { id: string; name: string }; owner: string; storage: string | null; bytes: number | null; state: 'running' | 'done' | 'failed'; stored: 'node' | 'storage' | 'sending' | 'stuck' | null; error: string | null; locked: boolean; source: string; createdAt: string }
export type AdminBackupTotals = { count: number; bytes: number; failed: number; stuck: number }
