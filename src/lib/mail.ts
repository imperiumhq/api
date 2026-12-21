import { sql, type Sql } from './db'
import { render, type Email } from './email'
import { ApiError } from './http'
import { hasFeature } from './license'
import { mailReady, panelUrl as savedUrl, sendMail, setting } from './settings'

export type Brand = { name: string; url: string; logo: string; accent: string; label: boolean }

export type Content = Pick<Email, 'preheader' | 'heading' | 'paragraphs' | 'button' | 'rows' | 'notice'> & { subject: string }

export type Mail = { to: string; subject: string; text: string; html?: string; link?: string; compose?: (b: Brand) => Content }

export type Rendered = { to: string; subject: string; text: string; html: string }

export const outbox: Mail[] = []

export const panelUrl = () => (process.env.PANEL_URL ?? 'http://localhost:5191').replace(/\/+$/, '')

export const panelLink = (path: string, base = panelUrl()) => `${base.replace(/\/+$/, '')}/#${path.startsWith('/') ? path : `/${path}`}`

export const siteUrl = async (db: Sql = sql) => (await savedUrl(undefined, db)) || panelUrl()

export const siteLink = async (path: string, db: Sql = sql) => panelLink(path, await siteUrl(db))

export const pages = {
  signup: (invite: string, email: string) => `/signup?invite=${encodeURIComponent(invite)}&email=${encodeURIComponent(email)}`,
  verify: (token: string) => `/verify?token=${encodeURIComponent(token)}`,
  reset: (token: string) => `/reset?token=${encodeURIComponent(token)}`,
  join: (token: string) => `/invite?account=${encodeURIComponent(token)}`,
  twoFactor: '/2fa',
}

export const CDN = 'https://cdn.imperiumpanel.com/@v1.2.0/email'

const ACCENT = /^#[0-9a-f]{6}$/i

const fallbackBrand = (): Brand => ({ name: 'Imperium', url: panelUrl(), logo: '', accent: '', label: true })

export async function brand(db: Sql = sql): Promise<Brand> {
  try {
    const g = await setting<{ name: string; url: string }>('general', db)
    const b = await setting<{ logo: string; accent: string; hideAttribution: boolean }>('branding', db)
    const hidden = !!b.hideAttribution && (await hasFeature('white-label', db))
    return {
      name: g.name?.trim() || 'Imperium',
      url: (process.env.PANEL_URL ?? (g.url || panelUrl())).replace(/\/+$/, ''),
      logo: b.logo || '',
      accent: ACCENT.test(b.accent ?? '') ? b.accent.toLowerCase() : '',
      label: !hidden,
    }
  } catch {
    return fallbackBrand()
  }
}

const light = (hex: string) => {
  const [r, g, b] = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4))
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b! > 0.45
}

export function theme(b: Brand, c: Content): { subject: string; html: string; text: string } {
  const custom = !!(b.logo || b.accent) || b.name !== 'Imperium'
  const color = b.accent || '#1647d6'
  const ink = b.accent && light(b.accent) ? '#171717' : undefined
  const header: Email['header'] = custom
    ? { color, ink, ...(b.logo ? { logo: { src: b.logo, alt: b.name, height: 24 } } : { name: b.name }) }
    : { color: '#1647d6', image: `${CDN}/header-band.png`, logo: { src: `${CDN}/logo-white.png`, alt: 'Imperium', width: 80, height: 20 } }
  const host = b.url.replace(/^https?:\/\//, '')
  const footer = [host ? `${b.name} · ${host}` : b.name]
  if (b.label) footer.push(b.name === 'Imperium' ? 'Sent by your Imperium panel' : `Sent by ${b.name}, powered by Imperium`)
  const { subject, ...rest } = c
  const out = render({ ...rest, header, footer, fallbackLink: c.button?.url, accent: b.accent ? { fill: b.accent, border: b.accent, ink } : undefined })
  return { subject, ...out }
}

export function compose(to: string, build: (b: Brand) => Content, link?: string): Mail {
  return { to, ...theme(fallbackBrand(), build(fallbackBrand())), compose: build, ...(link ? { link } : {}) }
}

export async function finish(mail: Mail, db: Sql = sql): Promise<Mail> {
  if (!mail.compose) return mail
  const { compose: build, ...rest } = mail
  const b = await brand(db)
  return { ...rest, ...theme(b, build(b)) }
}

export async function rendered(mail: Mail, db: Sql = sql): Promise<Rendered> {
  const m = await finish(mail, db)
  return { to: m.to, subject: m.subject, text: m.text, html: m.html ?? '' }
}

export async function send(mail: Mail) {
  if (process.env.NODE_ENV === 'test') {
    outbox.push(await finish(mail))
    return
  }
  await deliver(mail)
}

export async function deliver(mail: Mail, db: Sql = sql): Promise<'sent' | 'skipped' | 'failed'> {
  if (!(await mailReady(db))) {
    if (process.env.NODE_ENV !== 'production') console.log(`mail to ${mail.to} was not sent because mail is not set up: ${mail.subject}${mail.link ? `\n  ${mail.link}` : ''}`)
    else console.warn(`mail to ${mail.to} was not sent: set up mail in the admin settings or set RESEND_API_KEY and MAIL_FROM`)
    return 'skipped'
  }
  const { link: _link, compose: _compose, ...out } = await finish(mail, db)
  try {
    await sendMail(out, db)
    return 'sent'
  } catch (err) {
    console.error(`mail to ${mail.to} failed: ${err instanceof ApiError || err instanceof Error ? err.message : 'unknown error'}`)
    return 'failed'
  }
}

export function linkMail(to: string, subject: string, intro: string, label: string, link: string, outro = ''): Mail {
  return compose(to, () => ({ subject, preheader: intro, heading: subject, paragraphs: [intro], button: { label, url: link }, ...(outro ? { notice: outro } : {}) }), link)
}

export const mails = {
  verify: (to: string, username: string, link: string, welcome = false) =>
    compose(
      to,
      (b) => ({
        subject: 'Confirm your email address',
        preheader: welcome ? `Confirm your email to finish setting up your ${b.name} account.` : `Confirm the email address for your ${b.name} account.`,
        heading: welcome ? `Welcome to ${b.name}` : 'Confirm your email',
        paragraphs: [welcome ? `Hi ${username}, confirm your email address to finish setting up your account.` : `Confirm the email address for the ${b.name} account ${username}.`],
        button: { label: 'Confirm email address', url: link },
        notice: 'The link works for 48 hours. If you did not ask for this, ignore this email.',
      }),
      link,
    ),
  reset: (to: string, username: string, link: string) =>
    compose(
      to,
      (b) => ({
        subject: 'Reset your password',
        preheader: `Choose a new password for your ${b.name} account.`,
        heading: 'Reset your password',
        paragraphs: [`Someone asked to reset the password for the ${b.name} account ${username}.`],
        button: { label: 'Choose a new password', url: link },
        notice: 'The link works for one hour. If it was not you, ignore this email. Your password stays the same.',
      }),
      link,
    ),
  serverAccess: (to: string, actor: string, server: string, link: string) =>
    compose(
      to,
      (b) => ({
        subject: `You now have access to ${server}`,
        preheader: `${actor} added you to ${server}.`,
        heading: 'You have a new server',
        paragraphs: [`${actor} added you to ${server} on ${b.name}.`],
        button: { label: 'Open the server', url: link },
      }),
      link,
    ),
  serverInvite: (to: string, actor: string, server: string, days: number, link: string) =>
    compose(
      to,
      (b) => ({
        subject: `You're invited to ${server}`,
        preheader: `${actor} invited you to help run ${server}.`,
        heading: `Join ${server}`,
        paragraphs: [`${actor} invited you to help run ${server} on ${b.name}.`],
        button: { label: 'Accept the invite', url: link },
        notice: `The invite works for ${days} days. If you do not know ${actor}, ignore this email.`,
      }),
      link,
    ),
  emailChange: (to: string, username: string, link: string) =>
    compose(
      to,
      (b) => ({
        subject: 'Confirm your new email address',
        preheader: `Confirm this address for your ${b.name} account.`,
        heading: 'Confirm your new email',
        paragraphs: [`Someone asked to use this address for the ${b.name} account ${username}. If that was you, confirm it.`],
        button: { label: 'Confirm email address', url: link },
        notice: 'The link works for 24 hours. If it was not you, ignore this email.',
      }),
      link,
    ),
  emailChanging: (to: string, next: string) =>
    compose(to, (b) => ({
      subject: 'Your email address is changing',
      preheader: `Someone asked to move your ${b.name} account to a new address.`,
      heading: 'Your email address is changing',
      paragraphs: [`Someone asked to change the email address on your ${b.name} account. The change happens once the new address is confirmed.`],
      rows: [['New address', next]],
      notice: 'If that was not you, change your password now.',
    })),
  accountInvite: (to: string, name: string, link: string) =>
    compose(
      to,
      (b) => ({
        subject: `You have been invited to ${b.name}`,
        preheader: 'An admin made you an account. Choose a password to sign in.',
        heading: `You're invited to ${b.name}`,
        paragraphs: [`Hi ${name}, an admin made you an account. Choose a password to sign in.`],
        button: { label: 'Choose a password', url: link },
        notice: 'The link works for 7 days.',
      }),
      link,
    ),
  test: (to: string) =>
    compose(to, (b) => ({
      subject: `${b.name} test mail`,
      preheader: 'If you can read this, mail works.',
      heading: 'Mail works',
      paragraphs: [`This is a test mail from ${b.name}. If you can read it, mail is set up.`],
      rows: [['Panel', b.name], ...(b.url ? ([['Address', b.url]] as [string, string][]) : [])],
    })),
}
