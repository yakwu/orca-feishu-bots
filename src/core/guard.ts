// Security guard: Owner pairing (6-digit code / prebound creator / cross-bot union_id reuse),
// paired `/pair` interception, group allowlist & mention/prefix rules, and notify boundary re-checks.
import { tr } from '../i18n'
import { createHash, randomInt } from 'node:crypto'
import { parseAllowedChatIds, validMemberIds } from './allowlist'
import type { FeishuIncomingMessage } from '../feishu/types'
import type { BotCoreFields, BotRouteEntry, ConversationBinding, FeishuChatType, OwnerPairingState, PendingPairingCode } from '../types'

export const PAIRING_TTL_MS = 10 * 60 * 1000
export const PAIRING_MAX_ATTEMPTS = 5

export const generatePairingCode = (now: number): PendingPairingCode => ({
  code: String(randomInt(100000, 1000000)),
  createdAt: now,
  expiresAt: now + PAIRING_TTL_MS,
  attempts: 0,
  maxAttempts: PAIRING_MAX_ATTEMPTS
})

export { parseAllowedChatIds }

export function stripLeadingMentions(text: string): string {
  let out = text.trim()
  while (/^@[^\s]+\s*/.test(out)) out = out.replace(/^@[^\s]+\s*/, '').trimStart()
  return out.trim()
}

export const isPairCommand = (text: string): boolean => /^\/pair(?=$|[\s:：])/i.test(text.trim())

export type LocalCommandName = 'status' | 'bots' | 'cancel' | 'help'

export function extractLocalCommand(text: string, options: { stripMentions?: boolean } = {}): LocalCommandName | null {
  const clean = options.stripMentions === false ? text.trim() : stripLeadingMentions(text)
  const m = /^\/(status|bots|cancel|help)\s*$/i.exec(clean)
  return m ? (m[1].toLowerCase() as LocalCommandName) : null
}

export function extractPairingAttempt(text: string): string | null {
  const clean = text.trim()
  return /^\/pair\s+(\d{6})$/i.exec(clean)?.[1] ?? (/^\d{6}$/.test(clean) ? clean : null)
}

export function extractBotRouteCommand(
  text: string,
  routes: readonly BotRouteEntry[],
  options: { stripMentions?: boolean } = {}
): { matched: true; route: BotRouteEntry; prompt: string } | { matched: false; prompt: string } {
  const clean = options.stripMentions === false ? text.trim() : stripLeadingMentions(text)
  if (!clean.startsWith('/')) return { matched: false, prompt: clean }

  const body = clean.slice(1), bodyLower = body.toLowerCase()
  // Longest-first (case-insensitive) so multi-word bot names beat shorter prefixes.
  const candidates = routes.map((route) => ({ route, name: route.name.trim() })).filter((x) => x.name).sort((a, b) => b.name.length - a.name.length)

  for (const { route, name } of candidates) {
    if (!bodyLower.startsWith(name.toLowerCase())) continue
    const rest = body.slice(name.length)
    if (!rest) return { matched: true, route, prompt: '' }
    const boundary = /^(?:[\s]+[:：]?\s*|[:：]\s*)([\s\S]*)$/.exec(rest)
    if (boundary) return { matched: true, route, prompt: boundary[1].trim() }
  }
  return { matched: false, prompt: clean }
}

export const buildBotScope = (domain: string, botId: string, appId: string): string =>
  `${domain.replace(/\/+$/, '')}|${botId}|${appId}`

/** Derives an opaque SHA-256 `conversation_key` (`conv_*`) so `chat_id` and `app_id` never leak. */
export function buildConversationKey(p: {
  domain: string; botId: string; appId: string; targetBot: string
  chatId: string; chatType: FeishuChatType; threadId?: string; rootId?: string; messageId: string
}): { tenantAppScope: string; threadOrRootId: string; conversationKey: string } {
  const tenantAppScope = `${buildBotScope(p.domain, p.botId, p.appId)}|${p.targetBot.trim().toLowerCase()}`
  const threadOrRootId = p.threadId ? `thread:${p.threadId}` : p.rootId ? `root:${p.rootId}` : p.chatType === 'p2p' ? `dm:${p.chatId}` : `msg:${p.messageId}`
  const digest = createHash('sha256').update(`${tenantAppScope}|${p.chatId}|${threadOrRootId}`).digest('hex').slice(0, 32)
  return { tenantAppScope, threadOrRootId, conversationKey: `conv_${digest}` }
}

export type NotifyTargetDecision =
  | { allowed: true }
  | { allowed: false; reason: 'owner_unpaired' | 'not_owner_dm' | 'group_not_allowed' | 'app_changed'; message: string }

/** Re-checks Owner pairing, bot/app scope, and group allowlist at send time. Never echoes `chat_id`. */
export function evaluateNotifyTarget(
  target: Pick<ConversationBinding, 'chatId' | 'chatType' | 'tenantAppScope'>,
  ctx: { ownerState: OwnerPairingState; allowedChatIds: readonly string[]; botScope: string }
): NotifyTargetDecision {
  if (!ctx.ownerState.ownerOpenId) {
    return { allowed: false, reason: 'owner_unpaired', message: tr('No Owner is paired for this bot; proactive messages are disabled until pairing completes.', '请先完成 Owner 认主，再发送主动通知。') }
  }
  if (target.tenantAppScope !== ctx.botScope && !target.tenantAppScope.startsWith(`${ctx.botScope}|`)) {
    return { allowed: false, reason: 'app_changed', message: tr('This conversation belongs to a different or reconfigured Feishu app and can no longer be messaged.', '飞书应用已变更，无法向该会话发送消息。') }
  }
  if (target.chatType === 'p2p') {
    return ctx.ownerState.ownerDmChatId && target.chatId === ctx.ownerState.ownerDmChatId
      ? { allowed: true }
      : { allowed: false, reason: 'not_owner_dm', message: tr("This direct-message conversation is not the paired Owner's DM.", '该私聊与已绑定的 Owner 不匹配。') }
  }
  return ctx.allowedChatIds.includes(target.chatId)
    ? { allowed: true }
    : { allowed: false, reason: 'group_not_allowed', message: tr('This group conversation is no longer in the allowedChatIds allowlist.', '该群已移出白名单。') }
}

export type GuardDecision =
  | { action: 'dispatch'; targetBot: string; webhookUrl: string; promptText: string; replyInThreadPreferred: boolean; routeExplicit?: boolean }
  | { action: 'local_command'; command: LocalCommandName; replyInThreadPreferred: boolean }
  | { action: 'pair_success'; nextOwnerState: OwnerPairingState; replyText: string; via: 'code' | 'prebound' }
  | {
      action: 'reply_only'
      nextOwnerState?: OwnerPairingState
      replyText: string
      reason: 'pairing_required' | 'pairing_invalid' | 'pairing_expired' | 'pairing_locked' | 'already_paired' | 'unauthorized_sender' | 'empty_prompt'
    }
  | { action: 'ignore'; reason: 'non_user_sender' | 'group_not_allowed' | 'group_missing_mention_or_prefix' }

type MemberPolicy = Partial<Pick<BotCoreFields, 'groupTriggerPolicy' | 'allowedMemberOpenIds' | 'groupReplyMode'>>

export function normalizeMemberIds(raw: unknown): string {
  if (raw === undefined) return ''
  if (typeof raw !== 'string') throw new Error(tr('allowedMemberOpenIds must be a string', 'allowedMemberOpenIds 必须是字符串'))
  const ids = parseAllowedChatIds(raw)
  if (!validMemberIds(ids)) throw new Error(tr('Enter member open_id values starting with ou_ in allowedMemberOpenIds.', '成员 open_id（allowedMemberOpenIds）格式无效，请填写 ou_ 开头的 ID。'))
  return ids.join('\n')
}

export function permitsGroupMember(policy: MemberPolicy, openId: string): boolean {
  if (!openId.trim() || policy.groupReplyMode === 'owner-dm') return false
  return policy.groupTriggerPolicy === 'all-members' ||
    (policy.groupTriggerPolicy === 'allowed-members' && parseAllowedChatIds(policy.allowedMemberOpenIds ?? '').includes(openId))
}

export interface GuardContext extends MemberPolicy {
  ownerState: OwnerPairingState
  allowedChatIds: readonly string[]
  defaultRoute: BotRouteEntry
  routes: readonly BotRouteEntry[]
  botOpenId?: string
  allowGroupPrefixWithoutMention?: boolean
  appId: string
  now: number
}

const omitPendingCode = ({ pendingCode: _drop, ...rest }: OwnerPairingState): OwnerPairingState => rest

function evaluatePairingVerification(msg: FeishuIncomingMessage, ownerState: OwnerPairingState, now: number, defaultBotName: string): GuardDecision {
  const attempt = extractPairingAttempt(msg.text), pending = ownerState.pendingCode
  if (!attempt) {
    return { action: 'reply_only', reason: 'pairing_required', replyText: tr('Generate a six-digit code in Orca’s Feishu Bots panel, then send `/pair <code>` in this DM to pair the bot.', '当前机器人尚未完成 Owner 认主。请在 Orca「Feishu Bots」面板生成 6 位配对码，然后在本私聊发送 `/pair <配对码>` 完成绑定。') }
  }
  if (!pending) {
    return { action: 'reply_only', reason: 'pairing_required', replyText: tr('No active code. Generate a six-digit code in Orca’s Feishu Bots panel and try again.', '当前没有有效的配对码。请先在 Orca「Feishu Bots」面板生成新的 6 位配对码后再发送。') }
  }
  if (now > pending.expiresAt) {
    return { action: 'reply_only', reason: 'pairing_expired', nextOwnerState: omitPendingCode(ownerState), replyText: tr('The code expired after 10 minutes. Generate another in Orca’s Feishu Bots panel.', '该配对码已过期（有效期 10 分钟）。请在 Orca「Feishu Bots」面板重新生成配对码。') }
  }
  if (attempt === pending.code) {
    const isSameOwner = Boolean(ownerState.ownerOpenId && msg.senderOpenId === ownerState.ownerOpenId)
    const unionId = msg.senderUnionId || (isSameOwner ? ownerState.ownerUnionId : undefined)
    const ownerName = isSameOwner ? ownerState.ownerName : undefined
    return {
      action: 'pair_success', via: 'code',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId, ownerDmChatId: msg.chatId,
        ...(unionId ? { ownerUnionId: unionId } : {}), ...(ownerName ? { ownerName } : {}),
        pairedAt: now
      },
      replyText: tr('Paired! You are the sole owner of {0}. Send a DM or mention the bot in an allowed group.', '配对成功！已将当前飞书账号绑定为本机 Orca Bot ({0}) 的唯一 Owner。现在可直接私聊发送需求，或在白名单群内 `@机器人` 触发。', defaultBotName)
    }
  }
  const nextAttempts = pending.attempts + 1
  if (nextAttempts >= pending.maxAttempts) {
    return { action: 'reply_only', reason: 'pairing_locked', nextOwnerState: omitPendingCode(ownerState), replyText: tr('Code invalidated after {0} incorrect attempts. Generate another in Orca.', '配对码错误次数已达上限（{0} 次），当前配对码已作废。请在 Orca 面板重新生成。', pending.maxAttempts) }
  }
  return {
    action: 'reply_only', reason: 'pairing_invalid',
    nextOwnerState: { ...ownerState, pendingCode: { ...pending, attempts: nextAttempts } },
    replyText: tr('Incorrect code. Attempts left: {0}.', '配对码不正确（剩余 {0} 次机会）。', pending.maxAttempts - nextAttempts)
  }
}

function evaluateUnpairedDm(msg: FeishuIncomingMessage, ctx: GuardContext): GuardDecision {
  const { ownerState, now, defaultRoute } = ctx
  const { expectedOwnerOpenId: expOpen, expectedOwnerUnionId: expUnion } = ownerState
  const sameApp = Boolean((expOpen || expUnion) && ctx.appId && ownerState.expectedOwnerAppId === ctx.appId)
  if (sameApp && ((expOpen && msg.senderOpenId === expOpen) || (expUnion && msg.senderUnionId && msg.senderUnionId === expUnion))) {
    const unionId = msg.senderUnionId || expUnion
    return {
      action: 'pair_success', via: 'prebound',
      nextOwnerState: {
        ownerOpenId: msg.senderOpenId, ownerDmChatId: msg.chatId,
        ...(unionId ? { ownerUnionId: unionId } : {}),
        ...(ownerState.ownerName ? { ownerName: ownerState.ownerName } : {}),
        ...(ownerState.copiedFromBotId ? { copiedFromBotId: ownerState.copiedFromBotId } : {}),
        pairedAt: now
      },
      replyText: ownerState.copiedFromBotId
        ? tr('Paired using your owner identity from another bot in this tenant. Resend your request or mention the bot in an allowed group.', '已自动完成 Owner 认主（复用同租户已绑定机器人的 Owner 身份）。请重新发送你的需求，或在白名单群内 `@机器人` 触发。')
        : tr('Paired using the account that created this bot. Resend your request or mention the bot in an allowed group.', '已自动完成 Owner 认主：你就是一键创建该飞书机器人的账号。请重新发送你的需求，或在白名单群内 `@机器人` 触发。')
    }
  }
  const decision = evaluatePairingVerification(msg, ownerState, now, defaultRoute.name)
  return sameApp && decision.action === 'reply_only'
    ? { ...decision, nextOwnerState: { ...(decision.nextOwnerState ?? ownerState), expectedOwnerMismatchAt: now } }
    : decision
}

export function evaluateIncomingMessage(msg: FeishuIncomingMessage, ctx: GuardContext): GuardDecision {
  if (msg.senderType && msg.senderType !== 'user') return { action: 'ignore', reason: 'non_user_sender' }
  const { ownerState, now, defaultRoute, routes } = ctx

  if (msg.chatType === 'p2p') {
    if (!ownerState.ownerOpenId) return evaluateUnpairedDm(msg, ctx)
    if (msg.senderOpenId !== ownerState.ownerOpenId) {
      return isPairCommand(msg.text) && ownerState.pendingCode
        ? evaluatePairingVerification(msg, ownerState, now, defaultRoute.name)
        : { action: 'reply_only', reason: 'unauthorized_sender', replyText: tr('This bot belongs to another owner. Only the owner can use DMs.', '抱歉，当前机器人已绑定其他 Owner，未授权的私聊消息不会唤醒 Bot。') }
    }
    if (isPairCommand(msg.text)) {
      return { action: 'reply_only', reason: 'already_paired', replyText: tr('Already paired. Send a message to chat or unpair in Orca’s Feishu Bots panel to change owners.', '你的飞书账号已完成 Owner 认主，直接发消息即可对话；如需换绑请在 Orca「Feishu Bots」面板撤销配对。') }
    }
    const match = extractBotRouteCommand(msg.text, routes)
    if (!match.matched) {
      const localCmd = extractLocalCommand(msg.text)
      if (localCmd) return { action: 'local_command', command: localCmd, replyInThreadPreferred: Boolean(msg.threadId) }
    }
    const route = match.matched ? match.route : defaultRoute
    const promptText = match.matched ? match.prompt : msg.text.trim()
    if (!promptText) {
      return { action: 'reply_only', reason: 'empty_prompt', replyText: match.matched ? tr('Add a task after `/{0}`.', '请在 `/{0}` 后附带具体任务内容。', route.name) : tr('Enter a request for the Orca Bot.', '请输入具体需求内容后再发送给 Orca Bot。') }
    }
    return { action: 'dispatch', targetBot: route.name, webhookUrl: route.webhookUrl, promptText, replyInThreadPreferred: Boolean(msg.threadId), routeExplicit: match.matched }
  }

  if (!ctx.allowedChatIds.includes(msg.chatId)) return { action: 'ignore', reason: 'group_not_allowed' }
  const mentioned = Boolean(ctx.botOpenId && msg.mentions?.some((m) => m.openId === ctx.botOpenId))
  const match = extractBotRouteCommand(msg.text, routes, { stripMentions: mentioned })
  const localCmd = !match.matched ? extractLocalCommand(msg.text, { stripMentions: mentioned }) : null
  if (!match.matched && !localCmd && !(mentioned && !match.prompt.startsWith('/'))) return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }

  const route = match.matched ? match.route : defaultRoute
  const isOwner = Boolean(ownerState.ownerOpenId) && msg.senderOpenId === ownerState.ownerOpenId
  if (!mentioned && (!ctx.allowGroupPrefixWithoutMention || !isOwner)) return { action: 'ignore', reason: 'group_missing_mention_or_prefix' }
  if (!isOwner && (!ownerState.ownerOpenId || localCmd || !permitsGroupMember(ctx, msg.senderOpenId))) {
    return { action: 'reply_only', reason: 'unauthorized_sender', replyText: localCmd ? tr('Only the owner can use local commands.', '仅 Owner 可使用本地命令。') : tr('You do not have permission to use this bot in this group.', '你没有在此群唤醒该机器人的权限。') }
  }
  if (localCmd) return { action: 'local_command', command: localCmd, replyInThreadPreferred: Boolean(msg.threadId) }
  if (!match.prompt) {
    return {
      action: 'reply_only', reason: 'empty_prompt',
      replyText: match.matched
        ? tr('Add a task after `/{0}`, e.g. `{1}/{2} Review my changes`.', '请在 `/{0}` 后附带具体任务内容，例如：`{1}/{2} 帮我看下当前改动`。', route.name, mentioned ? tr('@bot ', '@机器人 ') : '', route.name)
        : tr('Add a task after the mention, e.g. `@bot Review my changes`.', '请在 `@机器人` 后附带具体任务内容，例如：`@机器人 帮我看下当前改动`。')
    }
  }
  return { action: 'dispatch', targetBot: route.name, webhookUrl: route.webhookUrl, promptText: match.prompt, replyInThreadPreferred: Boolean(msg.threadId), routeExplicit: match.matched }
}
