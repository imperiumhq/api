# Imperium API 0.5.0-beta.2

**This is a security update for 0.5.0-beta.1. Update the panel and every node now.**

The most serious problem is in the daemon: on a node with v0.5.0-beta.1, somebody who could upload files to one server could take over the whole machine. v0.5.0-beta.1.1 of the daemon is not a safe version to stay on either, so every node needs beta.2. See the notes of the daemon.

A sandboxed plugin could also reach parts of the panel outside its own routes, as the person who had it open. That is fixed. If you used a plugin you do not fully trust on beta.1, check your list of admins and your API keys.

Accounts made by staff with limited rights now keep an unconfirmed address.

In the API, a changed or reset password now also ends pending email changes and reset links. If an account was taken over or its password leaked, change the password again after the update and check its email address.

## Upgrade

Run the installer again on the panel's machine, then on every node:

```sh
curl -fsSL https://rcon.sh | sudo sh
```

It backs up the database to `/opt/imperium/backups` before it changes anything. Do not change the version in `.env` by hand: that skips the backup and the check, and leaves the daemon and new parts of the panel out.

## Before you upgrade

- **Update the panel and the API together.** The plugin fix needs both. The installer does this.
- With the staff two-factor rule on, admins without two-factor lose access to other people's servers until they turn it on.
- Trusting a plugin asks for your password, a passkey or a two-factor code. Admins who only use single sign-on have to add one first, under Account, Security.
- Schedules with a backup step pause when the server is allowed 0 backups, or when they run more often than every 15 minutes. The owner gets a notification and the Automation page says why.
- Subusers with only schedule or GitHub rights can no longer add command or power steps.
- **API keys are stricter.** A key can only do what its scopes say, on every admin route too, and most keys can no longer change the account they belong to. Deleting a server is a right of its own. Check the keys of your billing system and scripts, and make new ones where a call answers 403.
- Deleting a server with locked backups answers `409 locked_backups` until the call sends `?locked=1`.
- Schedules run in their own time zone and stay at the same local time when the clocks change.
- A plugin update that asks for new permissions or sites, or is not signed like the version before it, is turned off until an admin approves it.
- Going back to beta.1 is not simple. Once a node is encrypted, the older panel can't reach it.

## New

- Sandboxed plugins run in their own container without a network, secrets or the panel's files.
- Databases are really made on your MySQL or MariaDB server, and subdomains are really written to Cloudflare.
- Import a whole Pterodactyl panel, then hand its machines over from Wings.
- Usage history, crash reports, notifications by email and Discord, webhooks and announcements.
- Limits per person, roles in parts, and keys for the whole panel.
- A store for templates, and backup storage on any S3 service.
- Updates of the panel and its nodes from Admin, starting with the version after this one.

## Known gaps

- Web domains for game servers need the port. There is no proxy for them yet.
- An import from another host is stopped when the API restarts while it runs.
- Enterprise SAML sign-in is not tied to the browser that started it yet.
