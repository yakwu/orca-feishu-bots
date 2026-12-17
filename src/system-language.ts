import { execFile } from 'node:child_process'
import { localeLanguage, type Language } from './i18n'

function readCommand(command: string, args: string[]): Promise<string> {
  return new Promise(resolve => {
    execFile(command, args, { timeout: 1500, windowsHide: true }, (error, output) => resolve(error ? '' : output))
  })
}

export async function detectSystemLanguage(
  platform = process.platform,
  env = process.env,
  run = readCommand,
  intl = () => Intl.DateTimeFormat().resolvedOptions().locale
): Promise<Language> {
  try {
    let locale: string | undefined
    if (platform === 'darwin') {
      const languages = await run('/usr/bin/defaults', ['read', '-g', 'AppleLanguages'])
      locale = languages.match(/^\s*\(\s*"?([\w-]+)/)?.[1]
    } else if (platform === 'win32') {
      locale = await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '(Get-UICulture).Name'])
    } else {
      locale = [env.LC_ALL, env.LC_MESSAGES, env.LANG].find(value => value?.trim())
    }
    const language = localeLanguage(locale)
    if (language) return language
  } catch { /* 系统命令不可用时继续尝试 Intl。 */ }
  try {
    return localeLanguage(intl()) ?? 'en'
  } catch {
    return 'en'
  }
}

let cached: Promise<Language> | undefined
export function systemLanguage(): Promise<Language> {
  return cached ??= detectSystemLanguage()
}
