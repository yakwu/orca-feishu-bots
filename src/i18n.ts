export type Language = 'en' | 'zh-CN'

export type LanguagePreference = Language | 'auto'

// Orca runs the panel and worker in separate contexts. Each follows the same settings snapshot.
let language: Language = 'en'

export function isLanguage(value: unknown): value is Language {
  return value === 'en' || value === 'zh-CN'
}

export function isLanguagePreference(value: unknown): value is LanguagePreference {
  return value === 'auto' || isLanguage(value)
}

export function languagePreference(value: unknown): LanguagePreference {
  if (value === undefined) return 'auto'
  return isLanguagePreference(value) ? value : 'en'
}

export function localeLanguage(locale: unknown): Language | undefined {
  if (typeof locale !== 'string' || !locale.trim()) return undefined
  return /^zh(?:[-_.@]|$)/i.test(locale.trim()) ? 'zh-CN' : 'en'
}

export function resolveLanguage(value: unknown, fallback: Language = 'en'): Language {
  const preference = languagePreference(value)
  return preference === 'auto' ? fallback : preference
}

export function setLanguage(value: unknown): void {
  language = resolveLanguage(value)
}

/** Substitute once so user-provided text, including braces and dollar signs, stays literal. */
export function tr(en: string, zh: string, ...values: unknown[]): string {
  const template = language === 'zh-CN' ? zh : en
  if (!values.length) return template
  return template.replace(/\{(\d+)\}/g, (_, index) => String(values[Number(index)]))
}
