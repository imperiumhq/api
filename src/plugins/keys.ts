import type { PublicKeys } from './sdk/signature'

export type RegistryKey = { name: string; spki: string }

export const REGISTRY_KEYS: Record<string, RegistryKey> = {
  'imp-2026-1': { name: 'Imperium registry', spki: 'MCowBQYDK2VwAyEAWKaRGnLKyziN2W3Gx7nmWgyd3jj3mkOOZ7taeX8PZwE=' },
}

export const TEST_REGISTRY_KEY_ID = 'imp-test-1'

export const TEST_REGISTRY_KEY: RegistryKey = { name: 'Imperium test key (tests only, never trusted in production)', spki: 'MCowBQYDK2VwAyEAr01lxHUkPZgqIa5u7YUHE7m3LcUwDUL1qvceMfFWux0=' }

function pinned(): Record<string, RegistryKey> {
  return process.env.NODE_ENV === 'test' ? { ...REGISTRY_KEYS, [TEST_REGISTRY_KEY_ID]: TEST_REGISTRY_KEY } : REGISTRY_KEYS
}

export function registryKeys(): PublicKeys {
  return Object.fromEntries(Object.entries(pinned()).map(([id, k]) => [id, k.spki]))
}

export const signerName = (keyId: string | null) => (keyId ? (pinned()[keyId]?.name ?? null) : null)
