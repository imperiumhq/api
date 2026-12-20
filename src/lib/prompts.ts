export type PromptRule = { id: string; games: string[] | 'any'; patterns: string[]; flags: string; whileRunning: boolean }

export const steamGames = ['gmod', 'rust', 'valheim', 'palworld', 'terraria', 'cs2', 'srcds', 'ark', '7dtd', 'dayz']
const sourceGames = ['gmod', 'cs2', 'srcds', 'tf2']

const rule = (id: string, games: string[] | 'any', patterns: RegExp[], whileRunning = false): PromptRule => ({ id, games, patterns: patterns.map((p) => p.source), flags: 'i', whileRunning })

export const promptRules: PromptRule[] = [
  rule(
    'license',
    ['fivem', 'redm'],
    [/no license key was specified/i, /sv_licensekey is not set/i, /could not authenticate server license key/i, /server license key authentication failed/i, /invalid license key/i, /license key is invalid/i],
    true,
  ),
  rule('eula', ['minecraft'], [/you need to agree to the eula in order to run the server/i]),
  rule('java', ['minecraft'], [/requires running the server with java \d+/i, /java\.lang\.unsupportedclassversionerror/i, /unsupported major\.minor version/i, /has been compiled by a more recent version of the java runtime/i]),
  rule('gslt', sourceGames, [/invalid game server login token/i, /no steam login token/i, /no steam account token was specified/i, /sv_setsteamaccount/i, /\bgslt\b.*\b(invalid|expired|missing|banned)\b/i], true),
  rule('steamDisk', steamGames, [/steamcmd needs 250mb of free disk space to update/i, /0x202 after update job/i]),
  rule('pidLimit', 'any', [/unable to create (new )?native thread/i, /pthread_create failed/i, /resource temporarily unavailable.*thread/i, /failed to create thread/i]),
  rule('hytale', ['hytale'], [/hytale.*(sign in|authenticat).*code/i, /oauth\.accounts\.hytale\.com/i], true),
]

export const promptsFor = (game: string) => promptRules.filter((r) => r.games === 'any' || r.games.includes(game))

export const findPrompt = (id: string) => promptRules.find((r) => r.id === id)
