const hex = /%([0-9a-f]{2})/gi

function bare(path: string) {
  let now = path
  for (let i = 0; i < 8; i++) {
    const next = now.replace(hex, (_, h: string) => String.fromCharCode(parseInt(h, 16)))
    if (next === now) return now
    now = next
  }
  return null
}

export function plainPath(path: string) {
  const text = bare(path)
  return text !== null && !/[\\\u0000-\u001f\u007f]/.test(text) && !text.split('/').some((part) => part === '.' || part === '..')
}
