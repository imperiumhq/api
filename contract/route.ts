import type { AdminPermission, Permission } from './permissions'

export type Via = 'panel' | 'daemon' | 'both'
export type Route = { method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; perm?: Permission | AdminPermission | 'admin' | 'self' | 'public' | 'scim'; via: Via; daemon?: string }

export const r = (method: Route['method'], path: string, perm: Route['perm'], via: Via = 'panel', daemon?: string): Route => ({ method, path, perm, via, daemon })
export const s = (method: Route['method'], path: string, perm: Route['perm'], via: Via = 'panel', daemon?: string) => r(method, `/servers/:id${path}`, perm, via, daemon)

