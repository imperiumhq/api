const alnum = 'abcdefghijkmnopqrstuvwxyzABCDEFGHJKLMNPQRSTUVWXYZ23456789'

export function randomText(length: number, chars = alnum) {
  let out = ''
  while (out.length < length) {
    for (const b of crypto.getRandomValues(new Uint8Array(length * 2))) {
      if (b >= 256 - (256 % chars.length)) continue
      out += chars[b % chars.length]
      if (out.length === length) break
    }
  }
  return out
}
