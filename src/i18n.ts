export type Language = 'en' | 'zh-CN'

// Orca runs the panel and worker in separate contexts. Each follows the same settings snapshot.
let language: Language = 'en'

export function isLanguage(value: unknown): value is Language {
  return value === 'en' || value === 'zh-CN'
}

export function resolveLanguage(value: unknown): Language {
  return isLanguage(value) ? value : 'en'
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
