// Delivery helpers for Feishu cards: quoted replies, threads and private owner replies,
// terminal card patching/fallback, late post-timeout delivery, and proactive notify delivery.
import { tr } from '../i18n'
import { randomUUID } from 'node:crypto'
import type { CallbackOutcome } from '../bridge/callback-server'
import { buildNotifyCard, buildStageCard, type BuildStageCardParams } from '../feishu/cards'
import { explicitlyRejected, type FeishuClient, type FeishuIncomingMessage, type FeishuReplyResult } from '../feishu/types'
import type { BotProfile, BridgeRequestRecord, ConversationBinding, FeishuChatType, OwnerPairingState } from '../types'
import { buildBotScope, evaluateNotifyTarget, parseAllowedChatIds, permitsGroupMember, type NotifyTargetDecision } from './guard'
import { fingerprint, inlineKeys, sendNativeAttachments, uploadAttachments, type NotifyInput } from './attachments'
import { formatRelayCardNote } from './group-relay'
import type { BridgeStore } from './store'
import type { ReplyUsage } from './reply-usage'
import { errText } from './utils'

export { errText } from './utils'

export interface DeliveryEnv {
  readReplyUsage?: (record: BridgeRequestRecord) => Promise<ReplyUsage | null | undefined>
  attachmentRoot?: string
  store: BridgeStore
  getBot: (botId: string) => BotProfile | undefined
  getClient: (botId: string) => FeishuClient | null
  emitSnapshot: () => void
  now: () => number
  log: (msg: string) => void
  trackBackground?: (task: Promise<unknown>) => void
  getPendingReaction?: (requestId: string) => Promise<string | null> | undefined
}

export interface DeliveryAuthorizationTarget {
  chatId: string
  chatType: FeishuChatType
  tenantAppScope: string
  ownerDm?: BridgeRequestRecord['ownerDm']
}

/** Unified outbound delivery authorization shared across progress, terminal, late, and notify paths. */
export function authorizeDeliveryTarget(
  target: DeliveryAuthorizationTarget,
  bot: BotProfile,
  ownerState: OwnerPairingState
): NotifyTargetDecision {
  const base = evaluateNotifyTarget(
    { chatId: target.chatId, chatType: target.chatType, tenantAppScope: target.tenantAppScope },
    { ownerState, allowedChatIds: parseAllowedChatIds(bot.allowedChatIds), botScope: buildBotScope(bot.domain, bot.id, bot.appId) }
  )
  if (!base.allowed) return base
  if (target.ownerDm && ownerState.ownerOpenId !== target.ownerDm.openId) {
    return { allowed: false, reason: 'not_owner_dm', message: tr('The Owner this request replied to privately is no longer paired.', '收到私聊回复的 Owner 已解除绑定。') }
  }
  return { allowed: true }
}

export const resolveRecordTenantAppScope = (env: DeliveryEnv, record: BridgeRequestRecord, bot: BotProfile): string =>
  env.store.getBinding(record.conversationKey)?.tenantAppScope ?? record.tenantAppScope ?? buildBotScope(bot.domain, record.botId, record.appId)

export function authorizeRecordDelivery(
  env: DeliveryEnv,
  record: BridgeRequestRecord
): { ok: true; bot: BotProfile; ownerState: OwnerPairingState } | { ok: false; reason: string; message: string } {
  const bot = env.getBot(record.botId)
  if (!bot) return { ok: false, reason: 'bot_removed', message: tr('This conversation belongs to a removed bot.', '该会话所属的机器人已删除。') }
  const ownerState = env.store.getOwnerState(bot.id)
  if (record.senderRole === 'member' && (record.chatType !== 'group' || record.ownerDm ||
      record.pairedOwnerOpenId !== ownerState.ownerOpenId || !permitsGroupMember(bot, record.senderOpenId))) {
    return { ok: false, reason: 'member_not_allowed', message: tr('Group permissions or owner pairing changed.', '群成员权限或 Owner 绑定已变更。') }
  }
  const decision = authorizeDeliveryTarget(
    { chatId: record.chatId, chatType: record.chatType, tenantAppScope: resolveRecordTenantAppScope(env, record, bot), ownerDm: record.ownerDm },
    bot,
    ownerState
  )
  return decision.allowed ? { ok: true, bot, ownerState } : { ok: false, reason: decision.reason, message: decision.message }
}

export function resolveEffectiveOwnerDm(
  target: { chatType: FeishuChatType; ownerDm?: BridgeRequestRecord['ownerDm'] },
  bot: BotProfile,
  ownerState: OwnerPairingState
): BridgeRequestRecord['ownerDm'] {
  if (target.ownerDm) return { chatId: ownerState.ownerDmChatId ?? target.ownerDm.chatId, openId: target.ownerDm.openId }
  return target.chatType === 'group' && bot.groupReplyMode === 'owner-dm' && ownerState.ownerOpenId
    ? { chatId: ownerState.ownerDmChatId, openId: ownerState.ownerOpenId }
    : undefined
}

function dispatchBackgroundReactions(
  env: DeliveryEnv,
  client: FeishuClient,
  p: { requestId: string; messageId: string; reactionId?: string; addDone: boolean }
): void {
  const tasks: Promise<unknown>[] = []
  if (p.reactionId) tasks.push(client.deleteReaction(p.messageId, p.reactionId))
  else {
    const pending = env.getPendingReaction?.(p.requestId)
    if (pending) tasks.push(pending.then((rxId) => (rxId ? client.deleteReaction(p.messageId, rxId) : undefined)))
  }
  if (p.addDone) tasks.push(client.addReaction(p.messageId, 'DONE'))
  if (!tasks.length) return
  env.trackBackground?.(
    Promise.allSettled(tasks).then((rs) => {
      for (const r of rs) if (r.status === 'rejected') env.log(`reaction update failed for ${p.requestId}: ${errText(r.reason)}`)
    })
  )
}

export const summarizeText = (text: string, maxLen: number): string => {
  const clean = text.replace(/\s+/g, ' ').trim()
  return clean.length <= maxLen ? clean : `${clean.slice(0, maxLen - 1)}…`
}

export const alreadySettledOutcome = (existing: BridgeRequestRecord): CallbackOutcome => ({
  ok: false,
  code: 'already_settled',
  message: existing.stopped ? tr('Replies stopped. Do not send follow-ups.', '已停止回复，请勿继续发送。')
    : tr('Request {0} is already settled ({1}); use feishu(op="notify", ck, t) for follow-ups.', '请求 {0} 已结束（{1}），后续消息请用 feishu(op="notify", ck, t)。', existing.requestId, existing.outcome ?? existing.status)
})

export function ownerDmTargetFor(
  msg: FeishuIncomingMessage,
  groupReplyMode: BotProfile['groupReplyMode'],
  ownerState: OwnerPairingState
): BridgeRequestRecord['ownerDm'] {
  if (msg.chatType !== 'group' || groupReplyMode !== 'owner-dm') return undefined
  if (!ownerState.ownerOpenId || msg.senderOpenId !== ownerState.ownerOpenId) return undefined
  return { chatId: ownerState.ownerDmChatId, openId: ownerState.ownerOpenId }
}

export const buildRecordCard = (
  record: BridgeRequestRecord,
  bot: BotProfile | undefined,
  params: Omit<BuildStageCardParams, 'botName' | 'requestId' | 'promptPreview' | 'source'>,
  ownerDmOverride?: BridgeRequestRecord['ownerDm']
): Record<string, unknown> => {
  const relayNote = formatRelayCardNote(record)
  const note = relayNote && params.note?.trim() ? `${relayNote}\n${params.note.trim()}` : (params.note ?? relayNote)
  return buildStageCard({
    ...params,
    ...(note ? { note } : {}),
    botName: record.targetBot,
    requestId: record.requestId,
    promptPreview: record.promptText,
    source: (ownerDmOverride ?? record.ownerDm) ? { chatId: record.chatId, domain: bot?.domain ?? 'https://open.feishu.cn' } : undefined
  })
}

export async function sendOwnerDmCard(
  client: FeishuClient,
  ownerDm: NonNullable<BridgeRequestRecord['ownerDm']>,
  card: Record<string, unknown>,
  uuid: string,
  log: (msg: string) => void,
  check?: () => void
): Promise<{ messageId: string }> {
  check?.()
  if (ownerDm.chatId) {
    try {
      return await client.sendCard({ target: { receiveIdType: 'chat_id', receiveId: ownerDm.chatId }, card, uuid }, check)
    } catch (err) {
      if (!explicitlyRejected(err)) throw err
      check?.()
      log(`owner DM send via chat_id failed, retrying via open_id: ${errText(err)}`)
    }
  }
  return client.sendCard({ target: { receiveIdType: 'open_id', receiveId: ownerDm.openId }, card, uuid }, check)
}

export function shouldReplyInThread(record: BridgeRequestRecord): boolean {
  return Boolean(record.threadId || record.replyInThreadPreferred)
}

export async function postNewCard(
  client: FeishuClient,
  target: { chatId: string; anchorMessageId?: string; replyInThread: boolean },
  card: Record<string, unknown>,
  uuid: string,
  log: (msg: string) => void,
  check?: () => void
): Promise<FeishuReplyResult> {
  check?.()
  if (target.anchorMessageId) {
    try {
      return await client.replyCard({ messageId: target.anchorMessageId, card, replyInThread: target.replyInThread, uuid: uuid.slice(0, 50) }, check)
    } catch (err) {
      if (!explicitlyRejected(err)) throw err
      check?.()
      log(`reply for ${uuid} failed, sending as a new chat message instead: ${errText(err)}`)
    }
  }
  const sent = await client.sendCard({ target: { receiveIdType: 'chat_id', receiveId: target.chatId }, card, uuid: uuid.slice(0, 50) }, check)
  return { messageId: sent.messageId, repliedInThread: false }
}

/** Shared patch-first / new-card-fallback sender for both terminal and late deliveries. */
async function deliverCardPatchOrNew(params: {
  env: DeliveryEnv
  client: FeishuClient
  record: BridgeRequestRecord
  effectiveOwnerDm?: BridgeRequestRecord['ownerDm']
  canPatch: boolean
  patchCard: Record<string, unknown>
  fallbackCard: Record<string, unknown>
  uuid: string
  usePostNewFallback: boolean
}): Promise<{ ok: true; reply: FeishuReplyResult; patched: boolean } | { ok: false; error: string }> {
  const { env, client, record, effectiveOwnerDm, canPatch, patchCard, fallbackCard, uuid, usePostNewFallback } = params
  const check = deliveryGuard(env, { ...record, ownerDm: effectiveOwnerDm }, client)
  if (canPatch && record.progressMessageId) {
    try {
      check()
      await client.patchCard(record.progressMessageId, patchCard, check)
      return { ok: true, reply: { messageId: record.progressMessageId, repliedInThread: record.repliedInThread ?? false }, patched: true }
    } catch (err) {
      if (!explicitlyRejected(err)) return { ok: false, error: errText(err) }
      env.log(`patch card failed for ${record.requestId}, sending new card: ${errText(err)}`)
    }
  }
  try {
    check()
    const reply = effectiveOwnerDm
      ? { ...(await sendOwnerDmCard(client, effectiveOwnerDm, fallbackCard, uuid.slice(0, 50), env.log, check)), repliedInThread: false }
      : usePostNewFallback
        ? await postNewCard(client, { chatId: record.chatId, anchorMessageId: record.messageId, replyInThread: shouldReplyInThread(record) }, fallbackCard, uuid, env.log, check)
        : await client.replyCard({ messageId: record.messageId, card: fallbackCard, replyInThread: shouldReplyInThread(record), uuid: uuid.slice(0, 50) }, check)
    if (!reply.messageId) return { ok: false, error: tr('Feishu returned no message_id', '飞书未返回 message_id') }
    return { ok: true, reply, patched: false }
  } catch (err) {
    return { ok: false, error: errText(err) }
  }
}

async function markDeliveryBlocked(env: DeliveryEnv, staged: BridgeRequestRecord, reason: string): Promise<CallbackOutcome> {
  const message = tr('Delivery blocked after a permission change: {0}', '投递已拦截（权限已变更）：{0}', summarizeText(reason, 200))
  env.log(`terminal delivery blocked for ${staged.requestId}: ${reason}`)
  await env.store.updateRequest(staged.requestId, (cur) => ({ ...cur, status: 'posted', deliveryBlocked: true, deliveryError: message, updatedAt: env.now() }))
  return { ok: false, code: 'forbidden', message }
}

async function recordDeliveryFailure(env: DeliveryEnv, staged: BridgeRequestRecord, reason: string): Promise<CallbackOutcome> {
  const message = tr('Result saved. Delivery failed and will retry on reconnect: {0}', '结果已记录，但投递到飞书失败（重连后自动重试）：{0}', summarizeText(reason, 200))
  env.log(`terminal delivery failed for ${staged.requestId}: ${reason}`)
  await env.store.updateRequest(staged.requestId, (cur) => ({ ...cur, deliveryError: message, updatedAt: env.now() }))
  return { ok: false, code: 'delivery_failed', message }
}

export function deliveryGuard(env: DeliveryEnv, record: BridgeRequestRecord, client: FeishuClient) {
  const owner = record.pairedOwnerOpenId || record.senderOpenId || env.store.getOwnerState(record.botId).ownerOpenId
  return () => {
    const current = authorizeRecordDelivery(env, record)
    if (!current.ok || current.ownerState.ownerOpenId !== owner || client !== env.getClient(record.botId) ||
        (record.kind === 'notify' && !env.store.getBinding(record.conversationKey)) ||
        (record.ownerDm?.chatId && current.ownerState.ownerDmChatId !== record.ownerDm.chatId) ||
        (record.chatType === 'group' && !record.ownerDm && current.bot.groupReplyMode === 'owner-dm')) {
      throw new Error(tr('Delivery permissions, destination or connection changed.', '投递权限、目标或连接已变更。'))
    }
  }
}

export async function deliverTerminalCard(env: DeliveryEnv, staged: BridgeRequestRecord): Promise<CallbackOutcome> {
  const outcome = staged.outcome!
  const auth = authorizeRecordDelivery(env, staged)
  if (!auth.ok) return markDeliveryBlocked(env, staged, auth.message)
  const client = env.getClient(auth.bot.id)
  if (!client) return recordDeliveryFailure(env, staged, tr('Feishu transport not connected', '飞书未连接'))

  const effectiveOwnerDm = resolveEffectiveOwnerDm(staged, auth.bot, auth.ownerState)
  const images = inlineKeys(staged.media)
  let nativeId: string | undefined
  if (staged.media) {
    // Pin a private redirect before sending. A retry must never patch the original public progress card.
    if (effectiveOwnerDm && !staged.ownerDm) {
      await env.store.updateRequest(staged.requestId, cur => ({ ...cur, ownerDm: effectiveOwnerDm, progressMessageId: undefined }))
    }
    const target = { ...staged, ownerDm: effectiveOwnerDm }
    const destination = effectiveOwnerDm
      ? { receiveIdType: 'open_id' as const, receiveId: effectiveOwnerDm.openId }
      : { messageId: staged.messageId, replyInThread: shouldReplyInThread(staged) }
    try {
      const media = await sendNativeAttachments(client, staged.requestId, staged.media, destination,
        deliveryGuard(env, target, client), async state => {
          await env.store.updateRequest(staged.requestId, cur => ({ ...cur, media: state }))
        })
      nativeId = media.lastId
    } catch (err) { return recordDeliveryFailure(env, staged, errText(err)) }
  }
  const card = buildRecordCard(
    staged, auth.bot,
    { stage: staged.stopped ? 'stopped' : outcome, progressHistory: staged.progressHistory, inlineKeys: images,
      replyUsage: await env.readReplyUsage?.(staged),
      finalAnswer: staged.finalAnswer || (nativeId && !images?.length ? tr('Attachments sent.', '附件已发送。') : undefined), errorMessage: staged.errorMessage },
    effectiveOwnerDm
  )
  const canPatch = Boolean(staged.progressMessageId && (!effectiveOwnerDm || staged.ownerDm))
  const sent = nativeId && !canPatch && !staged.finalAnswer && !images?.length
    ? { ok: true as const, reply: { messageId: nativeId, repliedInThread: shouldReplyInThread(staged) && !effectiveOwnerDm }, patched: false }
    : await deliverCardPatchOrNew({
        env, client, record: staged, effectiveOwnerDm, canPatch,
        patchCard: card, fallbackCard: card, uuid: `${staged.requestId}-${outcome}`, usePostNewFallback: Boolean(staged.deliveredLate)
      })
  if (!sent.ok) return recordDeliveryFailure(env, staged, sent.error)

  const postedAt = env.now()
  await env.store.updateRequest(staged.requestId, (cur) => ({
    ...cur, status: 'posted', media: undefined, ownerDm: effectiveOwnerDm ?? cur.ownerDm,
    ...(cur.replyInThreadPreferred && sent.reply.threadId ? { threadId: sent.reply.threadId } : {}),
    replyMessageId: sent.reply.messageId, repliedInThread: sent.reply.repliedInThread ?? cur.repliedInThread,
    deliveryError: undefined, deliveryBlocked: undefined, postedAt, updatedAt: postedAt
  }))
  dispatchBackgroundReactions(env, client, {
    requestId: staged.requestId, messageId: staged.messageId, reactionId: staged.reactionId,
    addDone: outcome === 'completed' && !effectiveOwnerDm
  })
  return staged.deliveredLate && !sent.patched ? { ok: true, delivery: 'new_message' } : { ok: true }
}

export async function deliverLateResult(
  env: DeliveryEnv,
  lateDeliveries: Set<string>,
  existing: BridgeRequestRecord,
  outcome: 'completed' | 'failed',
  detail: { finalAnswer?: string; errorMessage?: string }
): Promise<CallbackOutcome> {
  const { requestId } = existing
  if (lateDeliveries.has(requestId)) {
    return { ok: false, code: 'already_settled', message: tr('Late result for {0} is already being delivered.', '正在投递请求 {0} 的迟到结果。', requestId) }
  }
  const auth = authorizeRecordDelivery(env, existing)
  if (!auth.ok) {
    if (auth.reason === 'bot_removed') return { ok: false, code: 'forbidden', message: tr('Request {0} timed out and its bot was removed.', '请求 {0} 已超时，机器人已删除。', requestId) }
    env.log(`late ${outcome} for ${requestId} rejected (${auth.reason})`)
    return { ok: false, code: 'forbidden', message: tr('Request {0} timed out and its conversation can no longer receive messages: {1}', '请求 {0} 已超时，会话无法接收消息：{1}', requestId, auth.message) }
  }
  const client = env.getClient(auth.bot.id)
  if (!client) return { ok: false, code: 'unavailable', message: tr('Request {0} timed out and {1} is offline; reconnect and retry.', '请求 {0} 已超时，{1} 已离线，请重连后重试。', requestId, auth.bot.name) }

  const effectiveOwnerDm = resolveEffectiveOwnerDm(existing, auth.bot, auth.ownerState)
  lateDeliveries.add(requestId)
  try {
    const replyUsage = await env.readReplyUsage?.({ ...existing, completedAt: env.now() })
    const base = { stage: outcome, progressHistory: existing.progressHistory, finalAnswer: detail.finalAnswer, errorMessage: detail.errorMessage, replyUsage }
    const sent = await deliverCardPatchOrNew({
      env, client, record: existing, effectiveOwnerDm,
      canPatch: Boolean(existing.status !== 'posted' && existing.progressMessageId && (!effectiveOwnerDm || existing.ownerDm)),
      patchCard: buildRecordCard(existing, auth.bot, base, effectiveOwnerDm),
      fallbackCard: buildRecordCard(existing, auth.bot, { ...base, note: tr('This result arrived after the request timed out.', '该请求此前已等待超时，以下是 Bot 稍后回传的结果。') }, effectiveOwnerDm),
      uuid: `${requestId}-late`, usePostNewFallback: true
    })
    if (!sent.ok) {
      env.log(`late ${outcome} for ${requestId} could not be posted: ${sent.error}`)
      return { ok: false, code: 'delivery_failed', message: tr('Request {0} timed out and posting late result failed: {1}', '请求 {0} 已超时，迟到结果发送失败：{1}', requestId, sent.error) }
    }

    const at = env.now()
    await env.store.updateRequest(requestId, (cur) => ({
      ...cur, status: 'posted', outcome, ownerDm: effectiveOwnerDm ?? cur.ownerDm,
      finalAnswer: detail.finalAnswer ?? cur.finalAnswer,
      errorMessage: outcome === 'completed' ? undefined : detail.errorMessage,
      deliveredLate: true, deliveryError: undefined, deliveryBlocked: undefined,
      ...(cur.replyInThreadPreferred && sent.reply.threadId ? { threadId: sent.reply.threadId } : {}),
      replyMessageId: sent.reply.messageId || cur.replyMessageId, repliedInThread: sent.reply.repliedInThread,
      completedAt: at, postedAt: at, updatedAt: at
    }))
    dispatchBackgroundReactions(env, client, {
      requestId, messageId: existing.messageId, reactionId: existing.reactionId,
      addDone: outcome === 'completed' && !effectiveOwnerDm
    })
    env.log(`late ${outcome} for ${requestId} delivered as ${sent.patched ? 'patched_card' : 'new_message'}`)
    env.emitSnapshot()
    const kindWord = outcome === 'completed' ? tr('answer', '答复') : tr('error', '错误信息')
    return {
      ok: true,
      ...(sent.patched ? {} : { delivery: 'new_message' as const }),
      message: sent.patched
        ? tr('Request {0} had timed out while offline; the original card was updated with the {1}.', '请求 {0} 在离线时超时，已将{1}更新到原卡片。', requestId, kindWord)
        : tr('Request {0} had already timed out; the {1} was delivered as a new message.', '请求 {0} 已超时，{1}已作为新消息发送。', requestId, kindWord)
    }
  } finally {
    lateDeliveries.delete(requestId)
  }
}

export async function deliverBotNotify(env: DeliveryEnv, input: NotifyInput): Promise<CallbackOutcome> {
  await env.store.load()
  const binding: ConversationBinding | undefined = env.store.getBinding(input.conversationKey)
  if (!binding) return { ok: false, code: 'not_found', message: tr('Unknown conversation_key: use the conversation_key from a Feishu webhook payload.', '会话标识无效，请使用飞书 Webhook 中的 conversation_key。') }
  const bot = env.getBot(binding.botId)
  if (!bot) return { ok: false, code: 'forbidden', message: tr('This conversation belongs to a removed bot.', '该会话所属的机器人已删除。') }
  const ownerState = env.store.getOwnerState(bot.id)
  const decision = authorizeDeliveryTarget(binding, bot, ownerState)
  if (!decision.allowed) {
    env.log(`notify rejected (${decision.reason}) for ${binding.targetBot} ${binding.chatType} conversation`)
    return { ok: false, code: 'forbidden', message: decision.message }
  }

  const forceOwnerDm = binding.chatType === 'group' && bot.groupReplyMode === 'owner-dm'
  const ownerDm = forceOwnerDm ? resolveEffectiveOwnerDm({ chatType: binding.chatType }, bot, ownerState) : undefined
  if (forceOwnerDm && !ownerDm) {
    return { ok: false, code: 'forbidden', message: tr('No Owner is paired for this bot; private owner-dm notification cannot be delivered.', '请先完成 Owner 认主，再发送私聊通知。') }
  }
  const client = env.getClient(bot.id)
  if (!client) return { ok: false, code: 'unavailable', message: tr('Feishu transport for {0} is offline; reconnect and retry.', '{0} 已离线，请重连后重试。', bot.name) }

  const signature = input.attachments ? fingerprint([binding.conversationKey, input.runId, input.text, input.attachments]) : undefined
  const at = env.now()
  const previous = signature ? env.store.findMediaNotify(signature, input.runId ? 0 : at - 300_000) : undefined
  if (previous && previous.outcome === 'completed') return { ok: true, delivery: 'new_message', notify_id: previous.requestId }
  const notifyId = previous ? previous.requestId : `ntf_${randomUUID()}`
  const record: BridgeRequestRecord = previous ?? {
    requestId: notifyId, botId: bot.id, appId: bot.appId, tenantAppScope: binding.tenantAppScope,
    kind: 'notify', messageId: binding.lastMessageId, chatId: binding.chatId, chatType: binding.chatType,
    conversationKey: binding.conversationKey, senderOpenId: '', senderName: binding.targetBot,
    rawText: '', promptText: input.text, targetBot: binding.targetBot, status: 'posted',
    outcome: 'failed', ownerDm, progressHistory: [], createdAt: at, updatedAt: at, completedAt: at, postedAt: at, deadlineAt: at
  }
  const anchorMessageId = binding.chatType === 'group' && !binding.threadOrRootId.startsWith('dm:') ? record.messageId : undefined
  const replyInThread = binding.threadOrRootId.startsWith('thread:')
  let reply: FeishuReplyResult | undefined, errorMessage: string | undefined
  const check = deliveryGuard(env, record, client)
  try {
    if (input.attachments && signature) {
      if (record.ownerDm?.openId !== ownerDm?.openId) throw new Error(tr('Notification destination changed.', '通知目标已变更。'))
      if (!record.media) {
        record.media = await uploadAttachments(client, input.attachments, signature, check, binding.conversationKey, env.attachmentRoot)
        await env.store.saveRequest(record)
      }
      const destination = ownerDm ? { receiveIdType: 'open_id' as const, receiveId: ownerDm.openId }
        : anchorMessageId ? { messageId: anchorMessageId, replyInThread }
        : { receiveIdType: 'chat_id' as const, receiveId: binding.chatId }
      record.media = await sendNativeAttachments(client, notifyId, record.media, destination, check, async state => {
        record.media = state
        await env.store.saveRequest(record)
      })
      if (record.media.lastId) reply = { messageId: record.media.lastId, repliedInThread: Boolean(anchorMessageId && replyInThread && !ownerDm) }
    }
    const images = inlineKeys(record.media)
    if (input.text || images?.length) {
      const card = buildNotifyCard({ botName: binding.targetBot, notifyId, text: input.text, inlineKeys: images,
        source: ownerDm ? { chatId: binding.chatId, domain: bot.domain } : undefined })
      reply = ownerDm
        ? { ...(await sendOwnerDmCard(client, ownerDm, card, notifyId, env.log, check)), repliedInThread: false }
        : await postNewCard(client, {
            chatId: binding.chatId,
            // 仅话题内的通知卡需要回复锚点，普通群聊直接发送，避免引用历史消息。
            anchorMessageId: replyInThread ? anchorMessageId : undefined,
            replyInThread
          }, card, notifyId, env.log, check)
    }
  } catch (err) { errorMessage = errText(err) }

  await env.store.saveRequest({
    ...record, outcome: errorMessage ? 'failed' : 'completed', updatedAt: env.now(), errorMessage,
    media: !errorMessage && record.media ? { ...record.media, items: [] } : record.media,
    replyMessageId: reply?.messageId, repliedInThread: reply?.repliedInThread
  }).catch(() => env.log(`notify ${notifyId} history write failed`))

  if (!errorMessage) await env.store.touchBinding(binding.conversationKey, at).catch(() => undefined)
  env.emitSnapshot()
  return errorMessage
    ? { ok: false, code: 'delivery_failed', message: input.attachments ? errorMessage : tr('Feishu rejected the message: {0}', '飞书拒绝了消息：{0}', errorMessage), notify_id: notifyId }
    : { ok: true, delivery: 'new_message', notify_id: notifyId }
}
