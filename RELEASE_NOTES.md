# Imperium API 0.5.0-beta.2.1

**This is a security update for 0.5.0-beta.2. Update the panel now.** The details follow with beta 3.

It fixes how the panel checks sessions and requests. After the update, look through your admins, API keys, SSH keys, passkeys and connected accounts, and remove what you do not know.

## Good to know

- Some people have to sign in once more after the update.
- Use https for the panel. Without it, a sign-in only works from the address it was made at, so people have to sign in again when their address changes.
- If the panel answers that something "came from another page", set `PANEL_URL` to the address you open it at.

## Upgrade

Update the panel first, then every node, by running the installer again on each machine:

```sh
curl -fsSL https://rcon.sh | sudo sh
```

It backs up the database before it changes anything.
