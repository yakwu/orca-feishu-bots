export const parseAllowedChatIds = (raw: string): string[] =>
  Array.from(new Set(raw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)))

export const validMemberIds = (ids: readonly string[]): boolean =>
  ids.every(id => /^ou_[\w-]{1,125}$/.test(id))
