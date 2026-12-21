import { mkdir, open, type FileHandle } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { frameReader, type Frame } from './frames'
import { relative } from './paths'

const root = process.argv[2] ?? ''
const LIMIT = 80 * 1024 * 1024
let total = 0
const state: { file: FileHandle | null } = { file: null }

async function take(f: Frame) {
  if (f.kind === 'F') {
    await state.file?.close()
    const path = new TextDecoder().decode(f.data)
    if (!relative(path)) throw new Error('The package has an unsafe path.')
    const full = join(root, path)
    await mkdir(dirname(full), { recursive: true, mode: 0o700 })
    state.file = await open(full, 'wx', 0o600)
  } else if (f.kind === 'D') {
    total += f.data.length
    if (total > LIMIT) throw new Error('The package is too big.')
    if (!state.file) throw new Error('File data came before a file.')
    await state.file.writeFile(f.data)
  }
}

const queue: Frame[] = []
const feed = frameReader((f) => void queue.push(f))
for await (const chunk of Bun.stdin.stream()) {
  feed(chunk)
  while (queue.length) await take(queue.shift()!)
}
await state.file?.close()
