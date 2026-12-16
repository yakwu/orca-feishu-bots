// Versioned JSON config backup export & strict import validation.
// NEVER reads, accepts, or serializes `appSecret` (secrets stay strictly in OS vault `secrets:own`).
import { tr } from '../i18n'
import { utf8ByteLength } from '../feishu/cards'
import {
  CONFIG_BACKUP_SCHEMA_VERSION,
  DEFAULT_GROUP_REPLY_MODE,
  DEFAULT_SESSION_MODE,
  FEISHU_OPEN_DOMAIN,
  isGroupReplyMode,
  LARK_OPEN_DOMAIN,
  type BotCoreFields,
  type BotProfile,
  type BotSessionMode,
  type ConfigBackupDomain,
  type ConfigBackupOwnerV1,
  type ConfigBackupV1,
  type OwnerPairingState
} from '../types'
import { normalizeMemberIds, parseAllowedChatIds } from './allowlist'
import { parseExtraBotRoutes, VALID_BOT_NAME_RE } from './routes'
import { isPlainObject } from './utils'

export const MAX_IMPORT_BYTES = 180_000
export const MAX_IMPORT_BOTS = 50
export const MAX_ROUTES_PER_BOT = 30
export const MAX_ALLOWED_GROUPS = 200
const MAX_NAME_LEN = 80, MAX_ID_LEN = 128, MAX_OWNER_NAME_LEN = 40, MAX_WEBHOOK_URL_LEN = 2048
const VALID_ID_RE = /^[^\s\x00-\x1f]{1,128}$/

export interface ValidatedImportBot extends BotCoreFields { owner: OwnerPairingState | null }
export interface ValidatedConfigBackup {
  schemaVersion: typeof CONFIG_BACKUP_SCHEMA_VERSION
  exportedAt?: string
  bots: ValidatedImportBot[]
}

export const domainToBackupKey = (domain: string): ConfigBackupDomain =>
  domain.trim().toLowerCase().includes('larksuite.com') ? 'lark' : 'feishu'

export function backupDomainToUrl(raw: unknown): string | null {
  if (typeof raw !== 'string') return null
  const n = raw.trim().toLowerCase().replace(/\/+$/, '')
  return n === 'feishu' || n === FEISHU_OPEN_DOMAIN ? FEISHU_OPEN_DOMAIN : n === 'lark' || n === LARK_OPEN_DOMAIN ? LARK_OPEN_DOMAIN : null
}

const pickDefined = <T extends Record<string, unknown>>(obj: T): Partial<T> =>
  Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>

function buildOwnerRecord(
  vals: Pick<OwnerPairingState, 'ownerOpenId' | 'ownerDmChatId' | 'ownerUnionId' | 'ownerName' | 'pairedAt' | 'expectedOwnerOpenId' | 'expectedOwnerUnionId' | 'expectedOwnerAppId' | 'expectedOwnerSetAt'>,
  appId: string
): ConfigBackupOwnerV1 | null {
  if (vals.ownerOpenId) {
    return pickDefined({
      ownerOpenId: vals.ownerOpenId, ownerDmChatId: vals.ownerDmChatId,
      ownerUnionId: vals.ownerUnionId, ownerName: vals.ownerName, pairedAt: vals.pairedAt
    }) as ConfigBackupOwnerV1
  }
  if (vals.expectedOwnerOpenId || vals.expectedOwnerUnionId) {
    return pickDefined({
      expectedOwnerOpenId: vals.expectedOwnerOpenId, expectedOwnerUnionId: vals.expectedOwnerUnionId,
      expectedOwnerAppId: vals.expectedOwnerAppId ?? appId, expectedOwnerSetAt: vals.expectedOwnerSetAt, ownerName: vals.ownerName
    }) as ConfigBackupOwnerV1
  }
  return null
}

export function buildConfigBackup(
  bots: readonly BotProfile[],
  getOwnerState: (botId: string) => OwnerPairingState,
  now = Date.now()
): ConfigBackupV1 {
  const clean = (s?: string) => s?.trim() || undefined
  const ts = (n?: number) => (typeof n === 'number' && Number.isFinite(n) ? n : undefined)
  return {
    schemaVersion: CONFIG_BACKUP_SCHEMA_VERSION,
    exportedAt: new Date(now).toISOString(),
    includesAppSecrets: false,
    bots: bots.map((bot) => {
      const o = getOwnerState(bot.id)
      return {
        name: bot.name, appId: bot.appId, domain: domainToBackupKey(bot.domain), targetBot: bot.targetBot,
        webhookUrl: bot.webhookUrl,
        ...(bot.fastWebhookUrl?.trim() ? { fastWebhookUrl: bot.fastWebhookUrl.trim() } : {}),
        botRoutes: parseExtraBotRoutes(bot.botRoutes).map(({ name, webhookUrl }) => ({ name, webhookUrl })),
        allowedGroups: parseAllowedChatIds(bot.allowedChatIds),
        groupTriggerPolicy: bot.groupTriggerPolicy ?? 'owner-only',
        allowedMemberOpenIds: bot.allowedMemberOpenIds ?? '',
        allowGroupPrefixWithoutMention: Boolean(bot.allowGroupPrefixWithoutMention),
        groupReplyMode: isGroupReplyMode(bot.groupReplyMode) ? bot.groupReplyMode : DEFAULT_GROUP_REPLY_MODE,
        sessionMode: bot.sessionMode === 'new' ? 'new' : DEFAULT_SESSION_MODE,
        autoConnect: bot.autoConnect !== false,
        owner: buildOwnerRecord({
          ownerOpenId: clean(o.ownerOpenId), ownerDmChatId: clean(o.ownerDmChatId), ownerUnionId: clean(o.ownerUnionId),
          ownerName: clean(o.ownerName), pairedAt: ts(o.pairedAt),
          expectedOwnerOpenId: clean(o.expectedOwnerOpenId), expectedOwnerUnionId: clean(o.expectedOwnerUnionId),
          expectedOwnerAppId: clean(o.expectedOwnerAppId), expectedOwnerSetAt: ts(o.expectedOwnerSetAt)
        }, bot.appId)
      }
    })
  }
}

export const serializeConfigBackup = (backup: ConfigBackupV1): string => JSON.stringify(backup, null, 2)

// --- Declarative validators (preserving exact Chinese errors) ---

function reqStr(raw: unknown, missingMsg: string, invalidMsg: string, maxLen: number, re?: RegExp): string {
  if (typeof raw !== 'string') throw new Error(missingMsg)
  const v = raw.trim()
  if (!v || v.length > maxLen || (re && !re.test(v))) throw new Error(invalidMsg)
  return v
}

function optId(raw: unknown, label: string): string | undefined {
  if (raw === undefined || raw === null || raw === '') return undefined
  if (typeof raw !== 'string') throw new Error(tr('{0} must be a string', '{0}必须是字符串', label))
  const v = raw.trim()
  if (!v) return undefined
  if (v.length > MAX_ID_LEN || !VALID_ID_RE.test(v)) throw new Error(tr('Invalid format for {0}', '{0}格式无效', label))
  return v
}

function optTs(raw: unknown, label: string): number | undefined {
  if (raw === undefined || raw === null) return undefined
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw < 0) throw new Error(tr('{0} must be a numeric timestamp', '{0}必须是有效的时间戳数字', label))
  return Math.round(raw)
}

function optBool(raw: unknown, label: string, fallback: boolean): boolean {
  if (raw === undefined) return fallback
  if (typeof raw !== 'boolean') throw new Error(tr('{0} must be a boolean', '{0}必须是布尔值', label))
  return raw
}

function httpUrl(raw: unknown, label: string, required: boolean): string {
  if (raw === undefined || raw === null || raw === '') { if (required) throw new Error(tr('{0} is required', '{0}不能为空', label)); return '' }
  if (typeof raw !== 'string') throw new Error(tr('{0} must be a string', '{0}必须是字符串', label))
  const v = raw.trim()
  if (!v) { if (required) throw new Error(tr('{0} is required', '{0}不能为空', label)); return '' }
  if (v.length > MAX_WEBHOOK_URL_LEN) throw new Error(tr('{0} exceeds {1} characters', '{0}长度超过上限（{1} 字符）', label, MAX_WEBHOOK_URL_LEN))
  let parsed: URL
  try { parsed = new URL(v) } catch { throw new Error(tr('{0} must be an HTTP or HTTPS URL', '{0}格式无效（必须为 http:// 或 https:// 链接）', label)) }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
    throw new Error(tr('{0} requires HTTP or HTTPS', '{0}协议无效（仅支持 http:// 或 https://）', label))
  }
  return v
}

function arrOf<T>(raw: unknown, typeErr: string, max: number, maxErr: string, fn: (item: unknown, i: number) => T): T[] {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) throw new Error(typeErr)
  if (raw.length > max) throw new Error(maxErr)
  return raw.map(fn)
}

function validateOwner(raw: unknown, appId: string, p: string): OwnerPairingState | null {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) throw new Error(tr('{0}: owner must be an object or null', '{0}的 owner 字段必须是对象或 null', p))
  const expectedOwnerAppId = optId(raw.expectedOwnerAppId, tr('{0}: owner.expectedOwnerAppId', '{0}的 owner.expectedOwnerAppId', p))
  if (expectedOwnerAppId !== undefined && expectedOwnerAppId !== appId) {
    throw new Error(tr('{0}: owner.expectedOwnerAppId ({1}) differs from appId ({2})', '{0}的 owner.expectedOwnerAppId ({1}) 与机器人 appId ({2}) 不一致', p, expectedOwnerAppId, appId))
  }
  let ownerName: string | undefined
  if (raw.ownerName !== undefined && raw.ownerName !== null) {
    if (typeof raw.ownerName !== 'string') throw new Error(tr('{0}: owner.ownerName must be a string', '{0}的 owner.ownerName 必须是字符串', p))
    const clean = raw.ownerName.trim()
    if (clean.length > MAX_OWNER_NAME_LEN) throw new Error(tr('{0}: owner.ownerName exceeds {1} characters', '{0}的 owner.ownerName 长度不能超过 {1} 字符', p, MAX_OWNER_NAME_LEN))
    if (clean) ownerName = clean
  }
  return buildOwnerRecord({
    ownerOpenId: optId(raw.ownerOpenId, tr('{0}: owner.ownerOpenId', '{0}的 owner.ownerOpenId', p)),
    ownerDmChatId: optId(raw.ownerDmChatId, tr('{0}: owner.ownerDmChatId', '{0}的 owner.ownerDmChatId', p)),
    ownerUnionId: optId(raw.ownerUnionId, tr('{0}: owner.ownerUnionId', '{0}的 owner.ownerUnionId', p)),
    expectedOwnerOpenId: optId(raw.expectedOwnerOpenId, tr('{0}: owner.expectedOwnerOpenId', '{0}的 owner.expectedOwnerOpenId', p)),
    expectedOwnerUnionId: optId(raw.expectedOwnerUnionId, tr('{0}: owner.expectedOwnerUnionId', '{0}的 owner.expectedOwnerUnionId', p)),
    expectedOwnerAppId,
    pairedAt: optTs(raw.pairedAt, tr('{0}: owner.pairedAt', '{0}的 owner.pairedAt', p)),
    expectedOwnerSetAt: optTs(raw.expectedOwnerSetAt, tr('{0}: owner.expectedOwnerSetAt', '{0}的 owner.expectedOwnerSetAt', p)),
    ownerName
  }, appId)
}

export function parseAndValidateConfigBackup(rawJson: string): ValidatedConfigBackup {
  if (typeof rawJson !== 'string' || !rawJson.trim()) throw new Error(tr('Paste the JSON configuration to import', '请粘贴要导入的 JSON 配置内容'))
  if (utf8ByteLength(rawJson) > MAX_IMPORT_BYTES) throw new Error(tr('Configuration exceeds {0} KB', '配置内容过大（超过 {0} KB 上限）', Math.floor(MAX_IMPORT_BYTES / 1000)))
  let parsed: unknown
  try { parsed = JSON.parse(rawJson) } catch { throw new Error(tr('Invalid JSON. Check that the backup is complete.', 'JSON 格式无效，请检查内容是否完整')) }
  if (!isPlainObject(parsed)) throw new Error(tr('The configuration must be a JSON object', '配置根节点必须是 JSON 对象'))
  if (parsed.schemaVersion !== CONFIG_BACKUP_SCHEMA_VERSION) throw new Error(tr('Unsupported backup version. Expected schemaVersion: {0}', '不支持的配置版本（仅支持 schemaVersion: {0}）', CONFIG_BACKUP_SCHEMA_VERSION))
  if (parsed.includesAppSecrets !== false) throw new Error(tr('Set includesAppSecrets to false and remove all App Secrets before importing', '备份文件必须声明 includesAppSecrets: false，不支持导入明文密钥'))
  if (parsed.exportedAt !== undefined && typeof parsed.exportedAt !== 'string') throw new Error(tr('exportedAt must be an ISO date string', 'exportedAt 必须是 ISO 时间字符串'))
  if (!Array.isArray(parsed.bots) || parsed.bots.length === 0) throw new Error(tr('Provide at least one bot in the bots array', '配置中未包含任何机器人（bots 必须是非空数组）'))
  if (parsed.bots.length > MAX_IMPORT_BOTS) throw new Error(tr('Import up to {0} bots at a time', '单次最多导入 {0} 个机器人配置', MAX_IMPORT_BOTS))

  const seenAppIds = new Set<string>()
  const bots = parsed.bots.map((rawBot, i): ValidatedImportBot => {
    const p = tr('Bot {0}', '第 {0} 个机器人', i + 1)
    if (!isPlainObject(rawBot)) throw new Error(tr('{0} must be a JSON object', '{0}必须是 JSON 对象', p))
    if ('appSecret' in rawBot && rawBot.appSecret !== undefined) {
      throw new Error(tr('{0} contains an appSecret. Remove this field and enter the secret in the panel after import.', '{0}包含明文 appSecret，导入配置禁止携带密钥，请删除该字段并在导入后于面板安全补填', p))
    }
    const appId = reqStr(rawBot.appId, tr('{0}: valid appId required', '{0}缺少有效的 appId', p), tr('{0}: invalid appId format', '{0}的 appId 格式无效', p), MAX_ID_LEN, VALID_ID_RE)
    if (seenAppIds.has(appId)) throw new Error(tr('Duplicate App ID: {0}', '导入配置中存在重复的 App ID: {0}', appId))
    seenAppIds.add(appId)

    const domain = backupDomainToUrl(rawBot.domain)
    if (!domain) throw new Error(tr('{0}: domain must be feishu or lark', '{0}的 domain 无效（仅支持 feishu 或 lark）', p))
    const seenRoutes = new Set<string>()
    const botRoutes = arrOf(rawBot.botRoutes, tr('{0}: botRoutes must be an array', '{0}的 botRoutes 必须是数组', p), MAX_ROUTES_PER_BOT, tr('{0}: limit of {1} secondary routes exceeded', '{0}的次要路由数量不能超过 {1} 条', p, MAX_ROUTES_PER_BOT), (item, j) => {
      const lbl = tr('{0}, secondary route {1}', '{0}的第 {1} 条次要路由', p, j + 1)
      if (!isPlainObject(item)) throw new Error(tr('{0} must be an object', '{0}必须是对象', lbl))
      const rName = reqStr(item.name, tr('{0}: valid name required', '{0}缺少有效的 name', lbl), tr('{0}: invalid bot name', '{0}的 Bot 名称格式无效', lbl), MAX_NAME_LEN, VALID_BOT_NAME_RE)
      if (seenRoutes.has(rName.toLowerCase())) throw new Error(tr('{0}: duplicate secondary route name: {1}', '{0}的次要路由存在重复名称: {1}', p, rName))
      seenRoutes.add(rName.toLowerCase())
      return `${rName}=${httpUrl(item.webhookUrl, tr('{0}: webhookUrl', '{0}的 webhookUrl', lbl), true)}`
    }).join('\n')

    const allowedChatIds = Array.from(new Set(
      arrOf(rawBot.allowedGroups, tr('{0}: allowedGroups must be an array of strings', '{0}的 allowedGroups 必须是字符串数组', p), MAX_ALLOWED_GROUPS, tr('{0}: limit of {1} allowed groups exceeded', '{0}的白名单群数量不能超过 {1} 个', p, MAX_ALLOWED_GROUPS), (entry, j) =>
        reqStr(entry, tr('{0}: allowed group ID {1} must be a string', '{0}的第 {1} 个白名单群 ID 必须是字符串', p, j + 1), tr('{0}: invalid allowed group ID {1}', '{0}的第 {1} 个白名单群 ID 格式无效', p, j + 1), MAX_ID_LEN, VALID_ID_RE)
      )
    )).join('\n')

    const groupTriggerPolicy = rawBot.groupTriggerPolicy ?? 'owner-only'
    if (groupTriggerPolicy !== 'owner-only' && groupTriggerPolicy !== 'allowed-members' && groupTriggerPolicy !== 'all-members') {
      throw new Error(tr('{0}: invalid groupTriggerPolicy', '{0}的 groupTriggerPolicy 无效', p))
    }
    const members = normalizeMemberIds(rawBot.allowedMemberOpenIds)
    const mode = rawBot.groupReplyMode
    if (mode !== undefined && !isGroupReplyMode(mode)) {
      throw new Error(tr('{0}: groupReplyMode must be in-place, thread or owner-dm', '{0}的 groupReplyMode 仅支持 in-place、thread 或 owner-dm', p))
    }
    const sessionMode = rawBot.sessionMode
    if (sessionMode !== undefined && sessionMode !== 'chat' && sessionMode !== 'new') {
      throw new Error(tr('{0}: sessionMode must be chat or new', '{0}的 sessionMode 仅支持 chat 或 new', p))
    }
    const fastWebhookUrl = httpUrl(rawBot.fastWebhookUrl, tr('{0}: fastWebhookUrl', '{0}的 fastWebhookUrl', p), false)

    return {
      name: reqStr(rawBot.name, tr('{0}: valid name required', '{0}缺少有效的 name', p), tr('{0}: enter a name of 1–{1} characters', '{0}的名称不能为空且不能超过 {1} 字符', p, MAX_NAME_LEN), MAX_NAME_LEN),
      appId, domain,
      targetBot: reqStr(rawBot.targetBot, tr('{0}: valid targetBot required', '{0}缺少有效的 targetBot', p), tr('{0}: invalid targetBot format', '{0}的 targetBot 格式无效', p), MAX_NAME_LEN, VALID_BOT_NAME_RE),
      webhookUrl: httpUrl(rawBot.webhookUrl, tr('{0}: webhookUrl', '{0}的 webhookUrl', p), false),
      ...(fastWebhookUrl ? { fastWebhookUrl } : {}),
      botRoutes, allowedChatIds, groupTriggerPolicy, allowedMemberOpenIds: members,
      allowGroupPrefixWithoutMention: optBool(rawBot.allowGroupPrefixWithoutMention, tr('{0}: allowGroupPrefixWithoutMention', '{0}的 allowGroupPrefixWithoutMention', p), false),
      groupReplyMode: mode ?? DEFAULT_GROUP_REPLY_MODE,
      sessionMode: (sessionMode ?? DEFAULT_SESSION_MODE) as BotSessionMode,
      autoConnect: optBool(rawBot.autoConnect, tr('{0}: autoConnect', '{0}的 autoConnect', p), true),
      owner: validateOwner(rawBot.owner, appId, p)
    }
  })

  return { schemaVersion: CONFIG_BACKUP_SCHEMA_VERSION, exportedAt: parsed.exportedAt, bots }
}
