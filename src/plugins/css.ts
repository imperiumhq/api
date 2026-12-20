import { FONT_EXT, IMAGE_EXT, safePath } from './sdk/manifest'

export class CssError extends Error {}

const MAX = 512 * 1024

const BANNED: [RegExp, string][] = [
  [/@import\b/, '@import is not allowed. Put everything in one stylesheet.'],
  [/@charset\b|@namespace\b|@document\b/, 'Only plain rules, @media, @supports, @font-face, @keyframes and @layer are allowed.'],
  [/expression\s*\(/, 'expression() is not allowed.'],
  [/javascript\s*:|vbscript\s*:/, 'Script URLs are not allowed.'],
  [/-moz-binding|behavior\s*:/, 'Bindings and behaviours are not allowed.'],
  [/image-set\s*\(|(^|[^a-z-])image\s*\(|(^|[^a-z-])src\s*\(|cross-fade\s*\(/, 'Load images with url() and a file from the package.'],
  [/<\/?\s*style|<!--|-->/, 'Stylesheets cannot contain HTML.'],
]

const decode = (s: string) => s.replace(/\\([0-9a-fA-F]{1,6})\s?/g, (_, h: string) => String.fromCodePoint(Math.min(parseInt(h, 16) || 0xfffd, 0x10ffff))).replace(/\\([\s\S])/g, '$1')

function resolveRel(base: string, ref: string) {
  const dir = base.includes('/') ? base.slice(0, base.lastIndexOf('/')).split('/') : []
  const out = [...dir]
  for (const part of ref.split('/')) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      if (!out.length) return null
      out.pop()
    } else out.push(part)
  }
  return out.join('/')
}

function balanced(css: string) {
  let depth = 0
  let quote = ''
  for (let i = 0; i < css.length; i++) {
    const ch = css[i]
    if (quote) {
      if (ch === '\\') i++
      else if (ch === quote) quote = ''
      else if (ch === '\n') return false
      continue
    }
    if (ch === '"' || ch === "'") quote = ch
    else if (ch === '{') depth++
    else if (ch === '}' && --depth < 0) return false
  }
  return depth === 0 && !quote
}

export function sanitizeCss(raw: string, cssPath: string, files: Set<string>) {
  if (raw.length > MAX) throw new CssError('The stylesheet is over 512 KB.')
  if (raw.includes('\u0000')) throw new CssError('The stylesheet has a NUL byte.')
  const stripped = raw.replace(/\/\*[\s\S]*?\*\//g, '')
  if (stripped.includes('/*')) throw new CssError('The stylesheet has a comment that never ends.')
  const lower = stripped.toLowerCase()
  const decoded = decode(stripped).toLowerCase()
  for (const [re, message] of BANNED) if (re.test(lower) || re.test(decoded)) throw new CssError(message)
  const rawUrls = lower.match(/url\s*\(/g)?.length ?? 0
  const decodedUrls = decoded.match(/url\s*\(/g)?.length ?? 0
  if (rawUrls !== decodedUrls) throw new CssError('Write url() plainly, without escapes.')
  if (!balanced(stripped)) throw new CssError('The stylesheet has unbalanced braces or quotes.')
  const urlRe = /url\(\s*(?:"([^"]*)"|'([^']*)'|([^)"'\s]*))\s*\)/gi
  const found = [...stripped.matchAll(urlRe)]
  if (found.length !== rawUrls) throw new CssError('Every url() must hold one plain path to a file in the package.')
  for (const m of found) {
    const ref = (m[1] ?? m[2] ?? m[3] ?? '').trim()
    if (!ref || ref.includes('\\') || /^[a-z][a-z0-9+.-]*:/i.test(ref) || ref.startsWith('//') || ref.startsWith('/') || ref.startsWith('#') || /[?#]/.test(ref)) throw new CssError(`url(${ref}) must point at a file in the package.`)
    const target = resolveRel(cssPath, ref)
    if (!target || !safePath(target) || !files.has(target)) throw new CssError(`url(${ref}) points at a file that is not in the package.`)
    const ext = target.slice(target.lastIndexOf('.') + 1).toLowerCase()
    if (!FONT_EXT.includes(ext) && !IMAGE_EXT.includes(ext)) throw new CssError(`url(${ref}) must be a font or an image.`)
  }
  return `@layer imperium-theme {\n${stripped.trim()}\n}\n`
}
