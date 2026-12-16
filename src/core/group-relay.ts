// Controlled internal group multi-bot relay: eligibility, security & anti-loop validation,
// and cache-friendly relay context/handoff prompt builders. Pure module (zero Node built-ins).
import { tr } from '../i18n'
import { truncateRunes } from '../feishu/cards'
import {
  DEFAULT_GROUP_RELAY_MAX_ROUNDS,
  HARD_MAX_GROUP_RELAY_ROUNDS,
  MIN_GROUP_RELAY_MAX_ROUNDS,
  type BotProfile,
  type BridgeRequestRecord,
  type GlobalSettings,
  type OwnerPairingState
} from '../types'
import { resolveBotRoutes } from './routes'
import type { BotDispatchRelayContext } from './webhook'

const MAX_WEBHOOK_URL_LEN = 2048
const MAX_ROOT_PROMPT_RUNES = 400
/** Previous replies longer than this are inlined as a short head summary + lazy `op="ctx"` pointer. */
export const PREV_ANSWER_INLINE_MAX_RUNES = 400
export const PREV_ANSWER_SUMMARY_RUNES = 300
const MAX_HANDOFF_TASK_RUNES = 400
const defaultHandoffTask = () => tr('Continue from the previous bot’s group reply.', '请基于上一位机器人的群聊回复继续接力处理。')
const MULTI_TARGET_SEPARATOR_RE = /[,，;；、\r\n]/
const LINE_BREAKS_RE = /\r\n|[\r\u0085\u000b\u000c\u2028\u2029]/g

export type RelayRejectCode =
  | 'relay_disabled'
  | 'relay_group_only'
  | 'relay_owner_dm_blocked'
  | 'relay_fanout_blocked'
  | 'relay_invalid_target'
  | 'relay_unauthorized'
  | 'relay_max_rounds'
  | 'self_relay_forbidden'
  | 'relay_target_not_found'
  | 'relay_target_ambiguous'
  | 'relay_target_ineligible'
  | 'relay_target_offline'
  | 'relay_target_no_webhook'

export interface RelayBotLookupEnv {
  bots: readonly BotProfile[]
  getOwnerState: (botId: string) => OwnerPairingState
  isBotOnline: (botId: string) => boolean
}

export type RelayValidationResult =
  | {
      ok: true
      targetBot: BotProfile
      targetOwnerState: OwnerPairingState
      targetRouteName: string
      targetWebhookUrl: string
      nextDepth: number
      maxRounds: number
      rootRequestId: string
      nextChain: string[]
    }
  | {
      ok: false
      code: RelayRejectCode
      message: string
    }

const splitAllowedChatIds = (raw: string): string[] =>
  Array.from(new Set(raw.split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean)))

export const isGroupRelayEnabled = (settings: GlobalSettings): boolean => settings.enableGroupRelay !== false

/** Clamps configured max rounds into `[1, HARD_MAX_GROUP_RELAY_ROUNDS]` to prevent misconfigured infinite loops. */
export function resolveGroupRelayMaxRounds(settings: GlobalSettings): number {
  const raw = settings.groupRelayMaxRounds
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_GROUP_RELAY_MAX_ROUNDS
  return Math.max(MIN_GROUP_RELAY_MAX_ROUNDS, Math.min(HARD_MAX_GROUP_RELAY_ROUNDS, Math.round(raw)))
}

export function isValidHttpWebhookUrl(raw: string | undefined): boolean {
  const clean = raw?.trim() ?? ''
  if (!clean || clean.length > MAX_WEBHOOK_URL_LEN || /[\r\n]/.test(clean)) return false
  try {
    const u = new URL(clean)
    return (u.protocol === 'http:' || u.protocol === 'https:') && Boolean(u.host)
  } catch {
    return false
  }
}

const ownersCompatible = (sourceOwner: OwnerPairingState, targetOwner: OwnerPairingState): boolean => {
  if (!sourceOwner.ownerOpenId || !targetOwner.ownerOpenId) return false
  if (sourceOwner.ownerUnionId && targetOwner.ownerUnionId && sourceOwner.ownerUnionId !== targetOwner.ownerUnionId) {
    return false
  }
  return true
}

/** Lists enabled, online, authorized peer bots that can legally receive a group relay in `chatId`. */
export function listEligibleRelayPeers(params: {
  sourceBot: BotProfile
  sourceOwnerState: OwnerPairingState
  chatId: string
  env: RelayBotLookupEnv
}): BotProfile[] {
  const { sourceBot, sourceOwnerState, chatId, env } = params
  if (!sourceOwnerState.ownerOpenId || sourceBot.groupReplyMode === 'owner-dm') return []
  return env.bots.filter((bot) => {
    if (bot.id === sourceBot.id || bot.appId === sourceBot.appId) return false
    if (bot.domain !== sourceBot.domain) return false
    if (bot.groupReplyMode === 'owner-dm') return false
    if (!splitAllowedChatIds(bot.allowedChatIds).includes(chatId)) return false
    if (!ownersCompatible(sourceOwnerState, env.getOwnerState(bot.id))) return false
    if (!env.isBotOnline(bot.id)) return false
    const { defaultRoute } = resolveBotRoutes(bot)
    return isValidHttpWebhookUrl(defaultRoute.webhookUrl)
  })
}

const normalizeTargetToken = (raw: string): string => raw.trim().replace(/^[@/]/, '').trim()

function matchesBotIdentifier(bot: BotProfile, cleanToken: string): boolean {
  const lower = cleanToken.toLowerCase()
  if (bot.id === cleanToken) return true
  if (bot.name.trim().toLowerCase() === lower) return true
  const { defaultRoute } = resolveBotRoutes(bot)
  return defaultRoute.name.trim().toLowerCase() === lower
}

function resolveTargetBot(otherBots: readonly BotProfile[], cleanToken: string): BotProfile[] {
  const byId = otherBots.filter((b) => b.id === cleanToken)
  if (byId.length > 0) return byId
  const lower = cleanToken.toLowerCase()
  const byName = otherBots.filter((b) => b.name.trim().toLowerCase() === lower)
  if (byName.length > 0) return byName
  return otherBots.filter((b) => resolveBotRoutes(b).defaultRoute.name.trim().toLowerCase() === lower)
}

/** Validates all hard safety, authorization, anti-loop, and anti-fanout constraints before creating a relay request. */
export function validateGroupRelayRequest(params: {
  sourceRecord: BridgeRequestRecord
  sourceBot: BotProfile
  sourceOwnerState: OwnerPairingState
  rawTo: unknown
  settings: GlobalSettings
  env: RelayBotLookupEnv
}): RelayValidationResult {
  const { sourceRecord, sourceBot, sourceOwnerState, rawTo, settings, env } = params

  if (!isGroupRelayEnabled(settings)) {
    return { ok: false, code: 'relay_disabled', message: tr('Group relay is off in plugin settings.', '群聊多机器人接力已在插件设置中关闭。') }
  }
  if (sourceRecord.chatType !== 'group') {
    return { ok: false, code: 'relay_group_only', message: tr('Relay is available only in group chats.', '内部接力仅支持群聊会话，私聊不会触发接力。') }
  }
  if (sourceRecord.ownerDm || sourceBot.groupReplyMode === 'owner-dm') {
    return { ok: false, code: 'relay_owner_dm_blocked', message: tr('This bot replies privately to the owner and cannot relay in a group.', '当前机器人处于 Owner 私聊回复模式，不支持群聊公开接力。') }
  }
  if (sourceRecord.relayToRequestId) {
    return { ok: false, code: 'relay_fanout_blocked', message: tr('This request has already been handed off. Each reply can reach one bot.', '该请求已触发过一次接力转交，单次回复最多只能转交 1 个目标机器人。') }
  }
  if (typeof rawTo !== 'string') {
    return { ok: false, code: 'relay_fanout_blocked', message: tr('Specify one bot name as a string in to.', '单次回复最多只能转交 1 个目标机器人（to 必须是单个机器人名称字符串）。') }
  }
  const cleanTo = normalizeTargetToken(rawTo)
  if (!cleanTo) {
    return { ok: false, code: 'relay_invalid_target', message: tr('Enter a target bot name.', '转交目标机器人名称不能为空。') }
  }
  const exactBotMatch = env.bots.some((b) => matchesBotIdentifier(b, cleanTo))
  if (MULTI_TARGET_SEPARATOR_RE.test(cleanTo) && !exactBotMatch) {
    return { ok: false, code: 'relay_fanout_blocked', message: tr('Choose a single bot for this handoff.', '单次回复最多只能转交 1 个目标机器人，请勿同时指定多个目标。') }
  }

  // Re-verify origin authorization: only Owner-initiated / Owner-authorized group requests may spawn relays.
  if (
    !sourceOwnerState.ownerOpenId ||
    sourceRecord.senderRole === 'member' ||
    sourceRecord.senderOpenId !== sourceOwnerState.ownerOpenId ||
    !splitAllowedChatIds(sourceBot.allowedChatIds).includes(sourceRecord.chatId)
  ) {
    return { ok: false, code: 'relay_unauthorized', message: tr('Relay blocked. The source request failed authorization.', '当前请求的来源权限校验未通过，已拦截群聊接力。') }
  }

  const maxRounds = resolveGroupRelayMaxRounds(settings)
  const currentDepth = Math.max(0, Math.floor(sourceRecord.relayDepth ?? 0))
  const nextDepth = currentDepth + 1
  if (nextDepth > maxRounds) {
    return {
      ok: false,
      code: 'relay_max_rounds',
      message: tr('Relay limit reached ({0}/{1}).', '已达到群聊接力最大轮次上限（{0}/{1}），停止继续转交。', currentDepth, maxRounds)
    }
  }

  if (matchesBotIdentifier(sourceBot, cleanTo)) {
    return {
      ok: false,
      code: 'self_relay_forbidden',
      message: tr('{0} cannot hand off to itself.', '禁止自转交：不能将接力任务转交给当前机器人（{0}）自身。', sourceBot.name)
    }
  }

  const otherBots = env.bots.filter((b) => b.id !== sourceBot.id)
  const matches = resolveTargetBot(otherBots, cleanTo)
  if (matches.length === 0) {
    return { ok: false, code: 'relay_target_not_found', message: tr('No bot named “{0}” found.', '未找到名为「{0}」的已配置机器人。', cleanTo) }
  }
  if (matches.length > 1) {
    return { ok: false, code: 'relay_target_ambiguous', message: tr('Multiple bots match “{0}”. Use a more specific name.', '目标「{0}」匹配到多个机器人，请使用更明确的名称。', cleanTo) }
  }

  const targetBot = matches[0]
  if (targetBot.appId === sourceBot.appId) {
    return {
      ok: false,
      code: 'self_relay_forbidden',
      message: tr('{0} uses the same Feishu app as the current bot.', '禁止自转交：目标机器人（{0}）与当前机器人共享同一飞书应用。', targetBot.name)
    }
  }
  if (targetBot.domain !== sourceBot.domain) {
    return {
      ok: false,
      code: 'relay_target_ineligible',
      message: tr('{0} is in a different region.', '目标机器人（{0}）属于不同开放平台区域，无法在同一群聊接力。', targetBot.name)
    }
  }
  const targetOwnerState = env.getOwnerState(targetBot.id)
  if (!targetOwnerState.ownerOpenId) {
    return {
      ok: false,
      code: 'relay_target_ineligible',
      message: tr('Pair {0} with an owner first.', '目标机器人（{0}）尚未完成 Owner 认主，无法接力。', targetBot.name)
    }
  }
  if (!ownersCompatible(sourceOwnerState, targetOwnerState)) {
    return {
      ok: false,
      code: 'relay_target_ineligible',
      message: tr('{0} has a different owner.', '目标机器人（{0}）绑定的 Owner 身份与当前机器人不一致，已拦截接力。', targetBot.name)
    }
  }
  if (!splitAllowedChatIds(targetBot.allowedChatIds).includes(sourceRecord.chatId)) {
    return {
      ok: false,
      code: 'relay_target_ineligible',
      message: tr('This group is outside the allowlist for {0}.', '目标机器人（{0}）未将该群加入白名单，无法接力。', targetBot.name)
    }
  }
  if (targetBot.groupReplyMode === 'owner-dm') {
    return {
      ok: false,
      code: 'relay_target_ineligible',
      message: tr('{0} replies privately to the owner and cannot relay in a group.', '目标机器人（{0}）处于 Owner 私聊回复模式，不支持群聊公开接力。', targetBot.name)
    }
  }
  if (!env.isBotOnline(targetBot.id)) {
    return {
      ok: false,
      code: 'relay_target_offline',
      message: tr('{0} is disabled or offline.', '目标机器人（{0}）当前未启用或未连接，无法接力。', targetBot.name)
    }
  }
  const { defaultRoute } = resolveBotRoutes(targetBot)
  if (!isValidHttpWebhookUrl(defaultRoute.webhookUrl)) {
    return {
      ok: false,
      code: 'relay_target_no_webhook',
      message: tr('Configure a valid Orca webhook URL for {0}.', '目标机器人（{0}）未配置有效的 Orca Webhook URL，无法接力。', targetBot.name)
    }
  }

  const rootRequestId = sourceRecord.rootRequestId ?? sourceRecord.requestId
  const prevChain = sourceRecord.relayChain?.length ? sourceRecord.relayChain : [sourceBot.name]
  return {
    ok: true,
    targetBot,
    targetOwnerState,
    targetRouteName: defaultRoute.name,
    targetWebhookUrl: defaultRoute.webhookUrl,
    nextDepth,
    maxRounds,
    rootRequestId,
    nextChain: [...prevChain, targetBot.name]
  }
}

const neutralizeRelayText = (text: string): string =>
  text
    .replace(LINE_BREAKS_RE, '\n')
    .replace(/<<</g, '‹‹‹')
    .replace(/>>>/g, '›››')
    .replace(/\[(\s*owner\s+request\s*)\]/gi, '($1)')

export function buildRelayHandoffPrompt(params: {
  rootPrompt?: string
  fromBotName: string
  previousAnswer: string
  /** Request id of the previous bot's reply; long replies are fetched lazily via `feishu(op="ctx", id)`. */
  previousRequestId: string
  handoffTask?: string
}): string {
  const sections: string[] = []
  const cleanRoot = params.rootPrompt?.trim() ? truncateRunes(neutralizeRelayText(params.rootPrompt.trim()), MAX_ROOT_PROMPT_RUNES) : ''
  if (cleanRoot) {
    sections.push(`[Original Owner request]\n${cleanRoot}`)
  }
  const prev = neutralizeRelayText(params.previousAnswer.trim())
  const prevRunes = Array.from(prev).length
  const cleanPrev = !prev
    ? tr('(Previous bot finished replying)', '（上一位机器人已完成回复）')
    : prevRunes <= PREV_ANSWER_INLINE_MAX_RUNES
      ? prev
      : `${truncateRunes(prev, PREV_ANSWER_SUMMARY_RUNES)}\n[RefContext: previous reply ~${prevRunes} runes; call feishu(op="ctx", id="${params.previousRequestId}") for full text if needed]`
  sections.push(`[Previous reply from ${params.fromBotName}]\n${cleanPrev}`)
  const cleanTask = truncateRunes((params.handoffTask ?? '').trim() || defaultHandoffTask(), MAX_HANDOFF_TASK_RUNES)
  sections.push(`[Handoff task from ${params.fromBotName}]\n${cleanTask}`)
  return sections.join('\n\n')
}

export function attachGroupRelayPromptContext(params: {
  record: BridgeRequestRecord
  sourceBot: BotProfile
  sourceOwnerState: OwnerPairingState
  promptBody: string
  settings: GlobalSettings
  env: RelayBotLookupEnv
}): { text: string; relay?: BotDispatchRelayContext } {
  const { record, sourceBot, sourceOwnerState, promptBody, settings, env } = params
  if (record.senderRole === 'member' || record.chatType !== 'group' || record.ownerDm || sourceBot.groupReplyMode === 'owner-dm') {
    return { text: promptBody }
  }

  const enabled = isGroupRelayEnabled(settings)
  const depth = Math.max(0, Math.floor(record.relayDepth ?? 0))
  const maxRounds = record.relayMaxRounds ?? resolveGroupRelayMaxRounds(settings)
  if (!enabled && depth === 0) return { text: promptBody }

  const peers = enabled
    ? listEligibleRelayPeers({ sourceBot, sourceOwnerState, chatId: record.chatId, env })
    : []
  if (depth === 0 && peers.length === 0) return { text: promptBody }

  const peerNames = peers.map((p) => p.name)
  const canRelay = enabled && depth < maxRounds && peerNames.length > 0
  const rootRequestId = record.rootRequestId ?? record.requestId
  const relayChain = record.relayChain?.length ? record.relayChain : [sourceBot.name]

  const relay: BotDispatchRelayContext = {
    enabled,
    can_relay: canRelay,
    relay_depth: depth,
    max_rounds: maxRounds,
    root_request_id: rootRequestId,
    relay_chain: relayChain,
    ...(record.relayFromBotName ? { from_bot: record.relayFromBotName } : {}),
    available_peers: canRelay ? peerNames : []
  }

  let header: string
  if (canRelay) {
    const chainPart = depth > 0 ? ` chain: ${relayChain.join(' -> ')}; from: ${record.relayFromBotName ?? 'Bot'};` : ''
    header =
      `[GroupRelay: round ${depth}/${maxRounds};${chainPart} peers: ${peerNames.join(', ')}; ` +
      `to hand off after your reply, call feishu(op="done", id="${record.requestId}", t="<your reply>", to="<peer>", msg="<task>"). ` +
      `Hand off at most 1 peer only when needed; plain @mentions in t do NOT trigger relay.]`
  } else {
    const stopReason =
      depth >= maxRounds
        ? `round ${depth}/${maxRounds} (FINAL ROUND — DO NOT RELAY)`
        : !enabled
          ? `round ${depth}/${maxRounds} (relay disabled — DO NOT RELAY)`
          : `round ${depth}/${maxRounds} (no eligible peers — DO NOT RELAY)`
    header =
      `[GroupRelay: ${stopReason}; chain: ${relayChain.join(' -> ')}; ` +
      `finish with feishu(op="done", id="${record.requestId}", t="<your reply>") WITHOUT "to".]`
  }

  // Dynamic relay metadata (round, request id) goes last so the prompt prefix stays cache-stable.
  return { text: `${promptBody}\n\n${header}`, relay }
}

export function formatRelayCardNote(record: Pick<BridgeRequestRecord, 'relayDepth' | 'relayMaxRounds' | 'relayChain' | 'relayFromBotName' | 'targetBot'>): string | undefined {
  if (!record.relayDepth || record.relayDepth <= 0) return undefined
  const chain = record.relayChain?.length
    ? record.relayChain.join(' → ')
    : `${record.relayFromBotName ?? 'Bot'} → ${record.targetBot}`
  const maxPart = record.relayMaxRounds ? `${record.relayDepth}/${record.relayMaxRounds}` : String(record.relayDepth)
  return tr('Group relay · {0} (round {1})', '群聊接力 · {0}（第 {1} 轮）', chain, maxPart)
}
