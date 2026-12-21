export const webhookEvents = ['server.created', 'server.installed', 'server.started', 'server.stopped', 'server.crashed', 'server.suspended', 'server.unsuspended', 'server.deleted', 'backup.finished', 'user.created', 'user.deleted', 'node.offline', 'node.online'] as const

export type WebhookEvent = (typeof webhookEvents)[number]

export type Webhook = { id: string; name: string; host: string; events: WebhookEvent[]; enabled: boolean; createdBy: string | null; createdAt: string; lastOkAt: string | null; failingSince: string | null; lastError: string | null; waiting: number }

export type WebhookDelivery = { id: string; eventId: string; event: WebhookEvent | 'ping'; state: 'waiting' | 'sent' | 'failed'; tries: number; status: number | null; error: string | null; tookMs: number | null; nextAt: string | null; at: string; doneAt: string | null; payload: Record<string, unknown> }
