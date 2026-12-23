const NAMES = /pass|pwd|secret|token|key|licen[cs]e|credential|gslt|steam_acc|(database|db|mysql|mariadb|postgres|redis|mongo)\w*_(url|uri|dsn|connection)|connection_string|webhook/i
const LOGIN = /(:\/\/[^\s/:@]*:)[^\s@/]+(?=@)/g

export const isSecret = (env: string, value: string) => NAMES.test(env) || value.search(LOGIN) >= 0
export const hideLogin = (value: string) => value.replace(LOGIN, '$1***')
