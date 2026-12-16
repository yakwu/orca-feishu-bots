import { tr } from '../i18n'

export const parseAllowedChatIds = (raw: string): string[] =>
  Array.from(new Set(raw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)))

export const validMemberIds = (ids: readonly string[]): boolean =>
  ids.every(id => /^ou_[\w-]{1,125}$/.test(id))

export function normalizeMemberIds(raw: unknown): string {
  if (raw === undefined) return ''
  if (typeof raw !== 'string') throw new Error(tr('allowedMemberOpenIds must be a string', 'allowedMemberOpenIds 必须是字符串'))
  const ids = parseAllowedChatIds(raw)
  if (!validMemberIds(ids)) throw new Error(tr('Enter member open_id values starting with ou_ in allowedMemberOpenIds.', '成员 open_id（allowedMemberOpenIds）格式无效，请填写 ou_ 开头的 ID。'))
  return ids.join('\n')
}
