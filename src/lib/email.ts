export type Header = { color: string; ink?: string; image?: string; logo?: { src: string; alt: string; width?: number; height: number }; name?: string }

export type Email = {
  preheader: string
  heading: string
  paragraphs: string[]
  button?: { label: string; url: string }
  rows?: [string, string][]
  notice?: string
  fallbackLink?: string
  footer: string[]
  header: Header
  accent?: { fill: string; border: string; ink?: string }
}

const sans = "-apple-system, BlinkMacSystemFont, 'Segoe UI', Helvetica, Arial, sans-serif"
const mono = 'ui-monospace, SFMono-Regular, Menlo, monospace'

export const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`)

const dark = `
:root { color-scheme: light dark; supported-color-schemes: light dark; }
@media (prefers-color-scheme: dark) {
  .bg { background-color: #0a0a0a !important; }
  .card { background-color: #141414 !important; border-color: #2a2a2a !important; }
  .h { color: #ededed !important; }
  .p { color: #a3a3a3 !important; }
  .m { color: #7a7a7a !important; }
  .kv { background-color: #1c1c1c !important; }
  .kv td { border-color: #2a2a2a !important; }
  .v { color: #ededed !important; }
  .note { background-color: #2a2008 !important; color: #e9c46a !important; }
  .hr { border-color: #2a2a2a !important; }
  .raw { color: #ededed !important; }
}
@media only screen and (max-width: 480px) {
  .pad { padding-left: 20px !important; padding-right: 20px !important; }
}`

function header(h: Header) {
  const inner = h.logo
    ? `<img src="${esc(h.logo.src)}" alt="${esc(h.logo.alt)}"${h.logo.width ? ` width="${h.logo.width}"` : ''} height="${h.logo.height}" style="display:block;height:${h.logo.height}px;${h.logo.width ? `width:${h.logo.width}px;` : 'width:auto;'}max-width:200px;border:0;outline:none;text-decoration:none;color:#ffffff;font-family:${sans};font-size:14px;font-weight:600;">`
    : `<span style="font-family:${sans};font-size:15px;line-height:20px;font-weight:600;letter-spacing:-0.01em;color:${h.ink ?? '#ffffff'};">${esc(h.name ?? '')}</span>`
  const bg = h.image ? ` background="${esc(h.image)}"` : ''
  const css = h.image ? `background-color:${h.color};background-image:url('${esc(h.image)}');background-size:cover;background-position:center;` : `background-color:${h.color};`
  return `<tr><td class="pad" height="96" bgcolor="${h.color}"${bg} style="${css}height:96px;padding:20px 24px;vertical-align:top;border-radius:9px 9px 0 0;">${inner}</td></tr>`
}

function button(b: { label: string; url: string }, a: { fill: string; border: string; ink?: string }) {
  return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:16px 0 0;"><tr><td bgcolor="${a.fill}" style="background-color:${a.fill};border:1px solid ${a.border};border-radius:7px;mso-padding-alt:7px 14px;"><a href="${esc(b.url)}" target="_blank" style="display:inline-block;padding:7px 14px;font-family:${sans};font-size:13px;line-height:18px;font-weight:500;color:${a.ink ?? '#ffffff'};text-decoration:none;border-radius:7px;">${esc(b.label)}</a></td></tr></table>`
}

function rows(list: [string, string][]) {
  const tr = list
    .map(([k, v], i) => {
      const line = i ? 'border-top:1px solid #e3e3e0;' : ''
      return `<tr><td style="${line}padding:10px 12px;font-family:${sans};font-size:12px;line-height:18px;color:#8a8a8a;" class="m">${esc(k)}</td><td align="right" style="${line}padding:10px 12px;font-family:${sans};font-size:13px;line-height:18px;color:#171717;text-align:right;word-break:break-word;" class="v">${esc(v)}</td></tr>`
    })
    .join('')
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="kv" bgcolor="#f7f7f6" style="margin:16px 0 0;background-color:#f7f7f6;border-radius:8px;border-collapse:separate;">${tr}</table>`
}

function notice(text: string) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:16px 0 0;"><tr><td class="note" bgcolor="#fdf6e7" style="background-color:#fdf6e7;color:#7a5200;font-family:${sans};font-size:12px;line-height:18px;padding:10px 14px;border-radius:7px;">${esc(text)}</td></tr></table>`
}

function fallback(link: string) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:20px 0 0;"><tr><td class="hr" style="border-top:1px solid #e3e3e0;padding:16px 0 0;font-family:${sans};font-size:12px;line-height:18px;color:#8a8a8a;"><span class="m" style="color:#8a8a8a;">If the button does not work, copy this link into your browser:</span><br><a href="${esc(link)}" target="_blank" class="raw" style="color:#171717;text-decoration:none;word-break:break-all;">${esc(link)}</a></td></tr></table>`
}

export function render(e: Email): { html: string; text: string } {
  const accent = e.accent ?? { fill: '#2563ff', border: '#1647d6' }
  const body = [
    `<h1 class="h" style="margin:0 0 4px;font-family:${sans};font-size:16px;line-height:24px;font-weight:500;letter-spacing:-0.02em;color:#171717;">${esc(e.heading)}</h1>`,
    ...e.paragraphs.map((p, i) => `<p class="p" style="margin:${i ? '12px' : '0'} 0 0;font-family:${sans};font-size:13px;line-height:20px;color:#5c5c5c;">${esc(p)}</p>`),
    e.rows?.length ? rows(e.rows) : '',
    e.button ? button(e.button, accent) : '',
    e.notice ? notice(e.notice) : '',
    e.fallbackLink ? fallback(e.fallbackLink) : '',
  ].join('')
  const filler = '&#847;&zwnj;&nbsp;'.repeat(40)
  const html = `<!DOCTYPE html>
<html lang="en" xmlns="http://www.w3.org/1999/xhtml" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<meta name="x-apple-disable-message-reformatting">
<title>${esc(e.heading)}</title>
<!--[if mso]><noscript><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml></noscript><![endif]-->
<style>${dark}</style>
</head>
<body class="bg" style="margin:0;padding:0;background-color:#ffffff;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%;">
<div style="display:none;max-height:0;max-width:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:#ffffff;">${esc(e.preheader)}${filler}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="bg" bgcolor="#ffffff" style="background-color:#ffffff;">
<tr><td align="center" style="padding:32px 16px;">
<!--[if mso]><table role="presentation" width="440" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" class="card" bgcolor="#ffffff" style="max-width:440px;background-color:#ffffff;border:1px solid #e3e3e0;border-radius:10px;border-collapse:separate;">
${header(e.header)}
<tr><td class="pad" style="padding:24px 24px 24px;">${body}</td></tr>
</table>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:440px;">
<tr><td align="center" class="m" style="padding:16px 8px 0;font-family:${mono};font-size:11px;line-height:16px;color:#8a8a8a;text-align:center;">${e.footer.map(esc).join('<br>')}</td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`
  const text = [
    e.heading,
    '',
    ...e.paragraphs.flatMap((p) => [p, '']),
    ...(e.rows?.length ? [...e.rows.map(([k, v]) => `${k}: ${v}`), ''] : []),
    ...(e.button ? [`${e.button.label}:`, e.button.url, ''] : []),
    ...(e.notice ? [e.notice, ''] : []),
    ...(e.fallbackLink && e.fallbackLink !== e.button?.url ? [e.fallbackLink, ''] : []),
    '--',
    ...e.footer,
  ].join('\n')
  return { html, text }
}
