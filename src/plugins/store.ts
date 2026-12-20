import { mkdir, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve, sep } from 'node:path'
import { token } from '../lib/crypto'
import { safePath } from './sdk/manifest'

export type FileInfo = { size: number; sri: string }

export const dataDir = () => resolve(process.env.DATA_DIR || join(process.cwd(), 'data'))

export const pluginRoot = () => join(dataDir(), 'plugins')

export const versionKey = (hash: string) => hash.slice(0, 16)

export function packageDir(id: string, hash: string) {
  return join(pluginRoot(), id, versionKey(hash))
}

export function packageFile(id: string, hash: string) {
  return `${packageDir(id, hash)}.imp`
}

export const sri = (data: Uint8Array) => `sha384-${new Bun.CryptoHasher('sha384').update(data).digest('base64')}`

export const sha256 = (data: Uint8Array) => new Bun.CryptoHasher('sha256').update(data).digest('hex')

function inside(root: string, rel: string) {
  if (!safePath(rel)) throw new Error(`Unsafe path ${rel}`)
  const full = resolve(root, rel)
  if (!full.startsWith(root + sep)) throw new Error(`Unsafe path ${rel}`)
  return full
}

export async function writePackage(id: string, hash: string, files: Map<string, Uint8Array>, original: Uint8Array) {
  const root = join(pluginRoot(), id)
  await mkdir(root, { recursive: true, mode: 0o755 })
  const tmp = join(pluginRoot(), `.tmp-${token(12)}`)
  await mkdir(tmp, { mode: 0o755 })
  try {
    for (const [rel, data] of files) {
      const full = inside(tmp, rel)
      await mkdir(dirname(full), { recursive: true, mode: 0o755 })
      await writeFile(full, data, { flag: 'wx', mode: 0o644 })
    }
    const dest = packageDir(id, hash)
    await rm(dest, { recursive: true, force: true })
    await rename(tmp, dest)
    await writeFile(packageFile(id, hash), original, { mode: 0o644 })
    return dest
  } catch (e) {
    await rm(tmp, { recursive: true, force: true })
    throw e
  }
}

export async function pruneVersions(id: string, keep: string) {
  const root = join(pluginRoot(), id)
  const entries = await readdir(root).catch(() => [] as string[])
  for (const e of entries) if (e !== versionKey(keep) && e !== `${versionKey(keep)}.imp`) await rm(join(root, e), { recursive: true, force: true })
}

export async function removePackage(id: string) {
  if (!/^[a-z0-9.-]+$/.test(id)) return
  await rm(join(pluginRoot(), id), { recursive: true, force: true })
}

export function assetPath(id: string, hash: string, rel: string) {
  return inside(packageDir(id, hash), rel)
}
