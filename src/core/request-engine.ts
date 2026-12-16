// Request state machine: Phase 1 durable acceptance, Phase 2 context & webhook dispatch,
// Bot progress/complete/fail/notify callbacks, timeout sweeping, and reconnect delivery flush.
import { tr } from '../i18n'
import { randomUUID } from 'node:crypto'
import type { CallbackOutcome, RelayCallbackResult } from '../bridge/callback-server'
import { fingerprint, uploadAttachments, type Attachment, type NotifyInput } from './attachments'
import { buildLocalCommandCard, buildNoticeCard } from '../feishu/cards'
import { buildMessageContext, CONTEXT_LIMITS, preparePromptWithContext } from '../feishu/context'
import type { FeishuClient, FeishuIncomingMessage, FeishuReplyResult } from '../feishu/types'
import {
  DEFAULT_SESSION_MODE,
  maskFeishuId,
  senderRoleLabel,
  type BotConnectionSnapshot,
  type BotProfile,
  type BridgeRequestRecord,
  type GlobalSettings,
  type OwnerPairingState
} from '../types'
import {
  attachGroupRelayPromptContext,
  buildRelayHandoffPrompt,
  validateGroupRelayRequest,
  type RelayBotLookupEnv
} from './group-relay'
import { buildConversationKey, evaluateIncomingMessage, parseAllowedChatIds, type LocalCommandName } from './guard'
import {
  alreadySettledOutcome,
  authorizeRecordDelivery,
  buildRecordCard,
  deliverBotNotify,
  deliveryGuard,
  deliverLateResult,
  deliverTerminalCard,
  ownerDmTargetFor,
  postNewCard,
  resolveEffectiveOwnerDm,
  sendOwnerDmCard,
  shouldReplyInThread,
  type DeliveryEnv
} from './request-flow'
import { resolveBotRoutes } from './routes'
import { displaySenderName, offlineStatus } from './snapshot'
import type { BridgeStore } from './store'
import { createKeyedSerialQueue, errText, unrefTimer } from './utils'
import type { BotDispatcher } from './webhook'

function senderContext(record: BridgeRequestRecord, body: string) {
  const name = displaySenderName(record.senderName).replace(/\s+/g, ' ')
  return tr('Sender ({0}): {1}\n{2}', '发送人（{0}）：{1}\n{2}', senderRoleLabel(record.senderRole), JSON.stringify(name), body)
}

const TIMEOUT_RETRY_MS = 30_000, PREPARING_TIMEOUT_RETRY_MS = 5_000, LAZY_BOT_INFO_WAIT_MS = 1_500
export const MAX_LAZY_CONTEXTS = 200
/** Light text only takes the fast route when the conversation has been idle this long (keeps follow-ups like "可以" on the main session). */
export const FAST_ROUTE_IDLE_MS = 30 * 60_000

// Allowlist-first: after stripping punctuation / particles, the WHOLE message must be greetings / thanks / acks /
// presence checks. Anything else — including short real tasks like "跑下测试" — stays on the main route.
// ReDoS-safe: one flat alternation under a single `+` (no nested quantifiers, alternatives never overlap) + length cap.
export const FAST_ROUTE_MAX_TEXT_LENGTH = 24
const LIGHT_SEPARATOR_RE = /[\s,，.。!！?？~～呀啊呢嘛啦哦喔喽👍🙏]/gu
const LIGHT_TEXT_RE =
  /^(?:你好|您好|哈|嗨|hi|hello|hey|早上好|早安|早|上午好|中午好|下午好|晚上好|晚安|午安|谢谢|多谢|感谢|谢啦|辛苦了|辛苦|好的|好|收到|了解|明白|知道了|okay|ok|嗯|在吗|在不在|在线吗|thanks|thankyou|thx|goodmorning|goodnight)+$/u

/** Only an owner DM (never group: no @others / relay context) whose entire text is allowlisted small talk. */
export function isLightweightTextMessage(
  msg: Pick<FeishuIncomingMessage, 'chatType' | 'messageType' | 'parentId' | 'mentions'>,
  promptText: string
): boolean {
  if (msg.chatType !== 'p2p' || msg.messageType !== 'text' || msg.parentId || msg.mentions?.length) return false
  const text = promptText.trim()
  return text.length <= FAST_ROUTE_MAX_TEXT_LENGTH && LIGHT_TEXT_RE.test(text.toLowerCase().replace(LIGHT_SEPARATOR_RE, ''))
}

function formatUptime(ms: number): string {
  const sec = Math.max(0, Math.floor(ms / 1000))
  if (sec < 60) return `${sec}s`
  const min = Math.floor(sec / 60)
  if (min < 60) return `${min}m ${sec % 60}s`
  const hr = Math.floor(min / 60)
  if (hr < 24) return `${hr}h ${min % 60}m`
  return `${Math.floor(hr / 24)}d ${hr % 24}h`
}

export interface IncomingResult { handled: boolean; reason?: string; requestId?: string }
export interface RequestEngineEnv {
  attachmentRoot?: string
  store: BridgeStore
  dispatcher: BotDispatcher
  getSettings: () => GlobalSettings
  getClient: (botId: string) => FeishuClient | null
  updateClientStatus: (botId: string, status: BotConnectionSnapshot) => void
  serializeGuard: <T>(fn: () => Promise<T>) => Promise<T>
  emitSnapshot: () => void
  onRequestSettled?: (requestId: string) => void
  onNotify?: (title: string, body: string) => void
  now: () => number
  log: (msg: string) => void
}
type DispatchDecision = Extract<ReturnType<typeof evaluateIncomingMessage>, { action: 'dispatch' }>
type LocalCommandDecision = Extract<ReturnType<typeof evaluateIncomingMessage>, { action: 'local_command' }>

export class RequestEngine {
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly lazyContexts = new Map<string, string>()
  private readonly withRequestLock = createKeyedSerialQueue()
  private readonly preparingRequestIds = new Set<string>()
  private readonly lateDeliveries = new Set<string>()
  private readonly pendingReactions = new Map<string, Promise<string | null>>()
  private readonly backgroundTasks = new Set<Promise<unknown>>()
  private disposed = false

  constructor(private readonly env: RequestEngineEnv) {}

  private trackBackground(task: Promise<unknown>): void {
    this.backgroundTasks.add(task)
    void task.finally(() => this.backgroundTasks.delete(task))
  }

  private storeLazyContext(requestId: string, text: string): void {
    this.lazyContexts.delete(requestId)
    this.lazyContexts.set(requestId, text)
    while (this.lazyContexts.size > MAX_LAZY_CONTEXTS) {
      const oldest = this.lazyContexts.keys().next().value
      if (oldest === undefined || oldest === requestId) break
      this.lazyContexts.delete(oldest)
    }
  }

  hasActiveTimer = (requestId: string): boolean => this.timers.has(requestId)
  hasLazyContext = (requestId: string): boolean => this.lazyContexts.has(requestId)
  lazyContextCount = (): number => this.lazyContexts.size

  private deliveryEnv(): DeliveryEnv {
    return {
      attachmentRoot: this.env.attachmentRoot, store: this.env.store, getBot: (id) => this.env.store.getBot(id), getClient: this.env.getClient,
      emitSnapshot: this.env.emitSnapshot, now: this.env.now, log: this.env.log,
      trackBackground: (t) => this.trackBackground(t), getPendingReaction: (id) => this.pendingReactions.get(id)
    }
  }

  private relayLookupEnv(): RelayBotLookupEnv {
    return {
      bots: this.env.store.listBots(),
      getOwnerState: (botId) => this.env.store.getOwnerState(botId),
      isBotOnline: (botId) => {
        const client = this.env.getClient(botId)
        return Boolean(client && client.getStatus().state === 'connected')
      }
    }
  }

  async reconcileTimers(): Promise<void> {
    const now = this.env.now()
    for (const req of this.env.store.listAllRequests()) {
      if (req.status !== 'dispatched' && req.status !== 'received') continue
      if (req.deadlineAt <= now) await this.handleTimeout(req.requestId)
      else this.scheduleTimeout(req.requestId, req.deadlineAt - now)
    }
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.timers.values()) clearTimeout(timer)
    this.timers.clear()
    this.lazyContexts.clear()
    this.pendingReactions.clear()
  }

  async acceptIncomingMessage(botId: string, msg: FeishuIncomingMessage): Promise<{ completion: Promise<IncomingResult> }> {
    await this.env.store.load()
    const currentNow = this.env.now(), bot = this.env.store.getBot(botId)
    const done = (result: IncomingResult) => ({ completion: Promise.resolve(result) })
    if (!bot) return done({ handled: false, reason: 'bot_not_found' })

    const { defaultRoute, routes } = resolveBotRoutes(bot)
    const allowedChatIds = parseAllowedChatIds(bot.allowedChatIds)
    const client = this.env.getClient(botId)
    let conn = client ? client.getStatus() : offlineStatus(currentNow)

    if (msg.chatType === 'group' && !conn.botOpenId && msg.mentions.length > 0 && allowedChatIds.includes(msg.chatId) && client) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        client.refreshBotInfo().catch(() => undefined),
        new Promise<void>((resolve) => { timer = unrefTimer(setTimeout(resolve, LAZY_BOT_INFO_WAIT_MS)) })
      ])
      if (timer) clearTimeout(timer)
      conn = client.getStatus()
      this.env.updateClientStatus(botId, conn)
    }

    const gate = await this.env.serializeGuard(async () => {
      const ownerState = this.env.store.getOwnerState(botId)
      const decision = evaluateIncomingMessage(msg, {
        ownerState, allowedChatIds, defaultRoute, routes, botOpenId: conn.botOpenId,
        groupTriggerPolicy: bot.groupTriggerPolicy, allowedMemberOpenIds: bot.allowedMemberOpenIds, groupReplyMode: bot.groupReplyMode,
        allowGroupPrefixWithoutMention: bot.allowGroupPrefixWithoutMention, appId: bot.appId, now: currentNow
      })
      if (decision.action === 'ignore' || this.env.store.hasMessageId(botId, msg.messageId) || this.env.store.hasRequestForMessage(botId, msg.messageId)) {
        return { decision, ownerState, claimed: false }
      }
      if (!(await this.env.store.claimMessageId(botId, msg.messageId, currentNow))) return { decision, ownerState, claimed: false }

      if (decision.action === 'dispatch') {
        const accepted = this.buildRequestRecord(msg, decision, bot, ownerState, currentNow)
        this.preparingRequestIds.add(accepted.record.requestId)
        try {
          await this.env.store.saveRequest(accepted.record)
        } catch (err) {
          this.preparingRequestIds.delete(accepted.record.requestId)
          await this.env.store.releaseMessageId(botId, msg.messageId).catch(() => undefined)
          throw err
        }
        this.scheduleTimeout(accepted.record.requestId, CONTEXT_LIMITS.timeoutMs + accepted.timeoutMs)
        if (msg.senderUnionId && !ownerState.ownerUnionId && msg.senderOpenId === ownerState.ownerOpenId) {
          await this.env.store.saveOwnerState(botId, { ...ownerState, ownerUnionId: msg.senderUnionId }).catch(() => undefined)
        }
        return { decision, ownerState, claimed: true, accepted }
      }

      if ((decision.action === 'pair_success' || decision.action === 'reply_only') && decision.nextOwnerState) {
        try { await this.env.store.saveOwnerState(botId, decision.nextOwnerState) }
        catch (err) { await this.env.store.releaseMessageId(botId, msg.messageId).catch(() => undefined); throw err }
      }
      return { decision, ownerState, claimed: true }
    })

    const { decision, ownerState } = gate
    if (decision.action === 'ignore') return done({ handled: false, reason: decision.reason })
    if (!gate.claimed) return done({ handled: false, reason: 'duplicate_message' })

    if (decision.action === 'pair_success' || decision.action === 'reply_only') {
      this.env.emitSnapshot()
      return {
        completion: (async (): Promise<IncomingResult> => {
          const uuid = `${decision.action === 'pair_success' ? 'pair' : 'guard'}-${msg.messageId}`.slice(0, 50)
          const privateTarget = decision.action === 'reply_only' ? ownerDmTargetFor(msg, bot.groupReplyMode, ownerState) : undefined
          if (client && privateTarget) {
            await sendOwnerDmCard(client, privateTarget, buildNoticeCard(decision.replyText, { chatId: msg.chatId, domain: bot.domain }), uuid, this.env.log)
              .catch((err) => this.env.log(`owner DM notice failed: ${errText(err)}`))
          } else if (decision.action === 'reply_only' && msg.chatType === 'group' && bot.groupReplyMode === 'owner-dm') {
            this.env.log(`owner-dm mode: suppressed group reply (${decision.reason})`)
          } else if (client) {
            await client.replyText({ messageId: msg.messageId, text: decision.replyText, replyInThread: msg.chatType === 'group' && bot.groupReplyMode === 'thread', uuid })
          }
          if (decision.action === 'pair_success') {
            this.env.onNotify?.(tr('Feishu Bots ({0}) paired', 'Feishu Bots ({0}) 已完成 Owner 认主', bot.name), tr('Owner: {0}', '已绑定 Owner: {0}', maskFeishuId(msg.senderOpenId) ?? 'Owner'))
          }
          return { handled: true, reason: decision.action === 'pair_success' ? 'pair_success' : decision.reason }
        })()
      }
    }

    if (decision.action === 'local_command') {
      return {
        completion: this.handleLocalCommand({ bot, msg, decision, ownerState, client, conn, currentNow })
      }
    }

    const { record, conv, timeoutMs } = gate.accepted!
    const existingBinding = this.env.store.getBinding(conv.conversationKey)
    await this.env.store.upsertBinding({
      conversationKey: conv.conversationKey, botId: bot.id, appId: bot.appId, tenantAppScope: conv.tenantAppScope,
      chatId: msg.chatId, chatType: msg.chatType, threadOrRootId: conv.threadOrRootId, targetBot: record.targetBot,
      ...(record.replyInThreadPreferred && record.threadId ? { threadId: record.threadId } : {}),
      lastRequestId: record.requestId, lastMessageId: msg.messageId, createdAt: existingBinding?.createdAt ?? currentNow, updatedAt: currentNow
    }).catch((err) => this.env.log(`binding update failed for ${record.requestId}: ${errText(err)}`))
    this.env.emitSnapshot()

    return {
      completion: this.prepareAndDispatch({
        msg, decision, record, bot, client, timeoutMs, currentNow,
        conversationIdle: !existingBinding || currentNow - existingBinding.updatedAt > FAST_ROUTE_IDLE_MS
      }).finally(() =>
        this.preparingRequestIds.delete(record.requestId)
      )
    }
  }

  private buildRequestRecord(
    msg: FeishuIncomingMessage, decision: DispatchDecision, bot: BotProfile, ownerState: OwnerPairingState, currentNow: number
  ) {
    const timeoutMs = Math.max(5, this.env.getSettings().requestTimeoutSec) * 1000
    const threadMode = msg.chatType === 'group' && bot.groupReplyMode === 'thread'
    // 飞书在首次回复后才分配 thread_id。先用话题根消息建立会话，再关联实际的 thread_id。
    const initial = buildConversationKey({
      domain: bot.domain, botId: bot.id, appId: bot.appId, targetBot: decision.targetBot,
      chatId: msg.chatId, chatType: msg.chatType, rootId: msg.rootId, messageId: msg.messageId,
      threadId: threadMode ? msg.rootId ?? msg.threadId ?? msg.messageId : msg.threadId
    })
    const known = threadMode && msg.threadId
      ? this.env.store.findThreadBinding(initial.tenantAppScope, msg.chatId, msg.threadId)
      : undefined
    const threadId = msg.threadId ?? (threadMode ? this.env.store.getBinding(initial.conversationKey)?.threadId : undefined)
    const conv = known ?? initial
    const ownerDm = ownerDmTargetFor(msg, bot.groupReplyMode, ownerState)
    const isOwner = msg.senderOpenId === ownerState.ownerOpenId
    return {
      conv, timeoutMs,
      record: {
        requestId: `req_${randomUUID()}`, botId: bot.id, appId: bot.appId, tenantAppScope: conv.tenantAppScope,
        messageId: msg.messageId, chatId: msg.chatId, chatType: msg.chatType,
        ...(msg.rootId !== undefined ? { rootId: msg.rootId } : {}),
        ...(msg.parentId !== undefined ? { parentId: msg.parentId } : {}),
        ...(threadId ? { threadId } : {}),
        ...(threadMode ? { replyInThreadPreferred: true } : {}),
        conversationKey: conv.conversationKey, senderOpenId: msg.senderOpenId,
        senderRole: isOwner ? 'owner' as const : 'member' as const,
        pairedOwnerOpenId: ownerState.ownerOpenId,
        senderName: msg.senderName?.trim() || (isOwner && ownerState.ownerName?.trim()) || maskFeishuId(msg.senderOpenId)!, rawText: msg.text,
        promptText: decision.promptText, targetBot: decision.targetBot, status: 'received' as const,
        ...(ownerDm !== undefined ? { ownerDm } : {}), progressHistory: [],
        createdAt: currentNow, updatedAt: currentNow, deadlineAt: currentNow + CONTEXT_LIMITS.timeoutMs + timeoutMs
      }
    }
  }

  private async markDispatchedLocked(requestId: string, timeoutMs: number, dispatchedAt: number): Promise<void> {
    await this.env.store.updateRequest(requestId, (cur) => ({
      ...cur, status: 'dispatched', dispatchedAt: cur.dispatchedAt ?? dispatchedAt,
      deadlineAt: (cur.dispatchedAt ?? dispatchedAt) + timeoutMs, updatedAt: this.env.now()
    }))
    this.scheduleTimeout(requestId, timeoutMs)
    this.preparingRequestIds.delete(requestId)
  }

  private async prepareAndDispatch(input: {
    msg: FeishuIncomingMessage; decision: DispatchDecision; record: BridgeRequestRecord
    bot: BotProfile; client: FeishuClient | null; timeoutMs: number; currentNow: number; conversationIdle: boolean
  }): Promise<IncomingResult> {
    const { msg, decision, record, bot, client, timeoutMs, currentNow, conversationIdle } = input
    const { requestId, targetBot, ownerDm } = record

    let promptForBot = decision.promptText
    if (client) {
      const lookup = msg.senderName?.trim() ? undefined : client.resolveSenderName?.(msg.senderOpenId).catch(() => undefined)
      await this.withRequestLock(requestId, async () => {
        if (this.isSettled(requestId)) return
        const card = buildRecordCard(record, bot, { stage: 'received' })
        try {
          if (ownerDm) {
            const sent = await sendOwnerDmCard(client, ownerDm, card, requestId, this.env.log)
            await this.env.store.updateRequest(requestId, (cur) => ({ ...cur, progressMessageId: sent.messageId || cur.progressMessageId, updatedAt: this.env.now() }))
          } else {
            const rxPromise = client.addReaction(msg.messageId, 'OnIt').catch(() => null)
            this.pendingReactions.set(requestId, rxPromise)
            this.trackBackground(
              rxPromise.then((rxId) => rxId ? this.env.store.updateRequest(requestId, (cur) => (cur.reactionId ? cur : { ...cur, reactionId: rxId })).catch(() => undefined) : undefined)
                .finally(() => { if (this.pendingReactions.get(requestId) === rxPromise) this.pendingReactions.delete(requestId) })
            )
            const reply = await client.replyCard({ messageId: msg.messageId, card, replyInThread: decision.replyInThreadPreferred, uuid: requestId })
            if (record.replyInThreadPreferred && reply.threadId) record.threadId = reply.threadId
            await this.env.store.updateRequest(requestId, (cur) => ({
              ...cur, progressMessageId: reply.messageId || cur.progressMessageId,
              threadId: reply.threadId ?? cur.threadId, repliedInThread: reply.repliedInThread, updatedAt: this.env.now()
            }))
          }
        } catch (err) { this.env.log(`initial card failed for ${requestId}: ${errText(err)}`) }
      })

      const context = await buildMessageContext({ client, msg, ownerOpenId: this.env.store.getOwnerState(bot.id).ownerOpenId, log: this.env.log })
      const prepared = preparePromptWithContext({
        promptText: decision.promptText,
        ctx: context,
        senderRole: record.senderRole,
        isBareMergeForward: msg.messageType === 'merge_forward',
        requestId
      })
      promptForBot = prepared.prompt
      if (prepared.lazyContext) this.storeLazyContext(requestId, prepared.lazyContext)
      const senderName = await lookup
      if (senderName) {
        record.senderName = senderName
        await this.env.store.updateRequest(requestId, cur => ({ ...cur, senderName }))
      }
    }

    if (await this.withRequestLock(requestId, async () => this.isSettled(requestId))) {
      this.lazyContexts.delete(requestId)
      return { handled: true, reason: 'already_settled', requestId }
    }

    const fastUrl = bot.fastWebhookUrl?.trim() ?? ''
    const useFastRoute = Boolean(
      fastUrl && !decision.routeExplicit && (msg.messageType === 'merge_forward' || (conversationIdle && isLightweightTextMessage(msg, decision.promptText)))
    )
    const withRelay = attachGroupRelayPromptContext({
      record,
      sourceBot: bot,
      sourceOwnerState: this.env.store.getOwnerState(bot.id),
      promptBody: senderContext(record, promptForBot),
      settings: this.env.getSettings(),
      env: this.relayLookupEnv()
    })
    const dispatchRes = await this.env.dispatcher.dispatch({
      target_bot: targetBot, chat_type: msg.chatType, sender_name: displaySenderName(record.senderName),
      sender_role: record.senderRole,
      thread_id: record.threadId, message_id: msg.messageId, received_at: new Date(currentNow).toISOString(),
      ...(withRelay.relay ? { relay: withRelay.relay } : {}),
      conversation_key: record.conversationKey, request_id: requestId, text: withRelay.text
    }, { webhookUrl: useFastRoute ? fastUrl : decision.webhookUrl })

    if (!dispatchRes.accepted) {
      return this.withRequestLock(requestId, async (): Promise<IncomingResult> => {
        const current = this.env.store.getRequest(requestId)
        if (!current || current.outcome || current.status === 'posted') return { handled: true, reason: 'already_settled', requestId }
        if (current.status === 'dispatched' || current.progressHistory.length > 0) {
          await this.markDispatchedLocked(requestId, timeoutMs, current.dispatchedAt ?? this.env.now())
          this.env.emitSnapshot()
          return { handled: true, reason: 'dispatched', requestId }
        }
        await this.transitionTerminalLocked(requestId, 'failed', () => ({ errorMessage: dispatchRes.error ?? tr('Dispatch to Orca Bot failed', '派发到 Orca Bot 失败') }))
        return { handled: true, reason: 'dispatch_failed', requestId }
      })
    }

    const dispatchedAt = this.env.now()
    await this.withRequestLock(requestId, async () => {
      if (!this.isSettled(requestId)) await this.markDispatchedLocked(requestId, timeoutMs, dispatchedAt)
    })
    this.env.emitSnapshot()
    return { handled: true, reason: 'dispatched', requestId }
  }

  async handleBotProgress(input: { requestId: string; text: string; stage?: string }): Promise<CallbackOutcome> {
    await this.env.store.load()
    const result = await this.withRequestLock(input.requestId, async (): Promise<CallbackOutcome> => {
      const existing = this.env.store.getRequest(input.requestId)
      if (!existing || existing.kind === 'notify') return { ok: false, code: 'not_found', message: tr('Unknown request_id: {0}', '请求 ID 无效：{0}', input.requestId) }
      if (existing.status === 'posted' || existing.outcome) return alreadySettledOutcome(existing)

      const auth = authorizeRecordDelivery(this.deliveryEnv(), existing)
      if (!auth.ok) return { ok: false, code: 'forbidden', message: auth.message }

      const at = this.env.now()
      const updated = await this.env.store.updateRequest(input.requestId, (cur) => ({
        ...cur, status: 'dispatched', progressHistory: [...cur.progressHistory, { at, stage: input.stage, text: input.text }], updatedAt: at
      }))
      const client = this.env.getClient(existing.botId)
      const blockedGroupPatch = existing.chatType === 'group' && auth.bot.groupReplyMode === 'owner-dm' && !existing.ownerDm
      if (updated?.progressMessageId && client && !blockedGroupPatch) {
        const card = buildRecordCard(updated, auth.bot, { stage: 'processing', progressHistory: updated.progressHistory })
        await client.patchCard(updated.progressMessageId, card).catch((err) => this.env.log(`patch progress card failed for ${updated.requestId}: ${errText(err)}`))
      }
      return { ok: true }
    })
    if (result.ok) this.env.emitSnapshot()
    return result
  }

  async handleBotComplete(input: {
    requestId: string
    answer: string
    attachments?: Attachment[]
    relayTo?: unknown
    relayPrompt?: string
  }): Promise<CallbackOutcome> {
    await this.env.store.load()
    const beforeSettle = this.env.store.getRequest(input.requestId)
    const rootPromptHint = (() => {
      if (!beforeSettle) return undefined
      const rootRec =
        beforeSettle.rootRequestId && beforeSettle.rootRequestId !== beforeSettle.requestId
          ? this.env.store.getRequest(beforeSettle.rootRequestId)
          : beforeSettle
      return rootRec?.promptText || beforeSettle.promptText
    })()

    const outcome = input.attachments
      ? await this.completeWithAttachments(input.requestId, input.answer, input.attachments)
      : await this.transitionTerminal(input.requestId, 'completed', () => ({ finalAnswer: input.answer }))
    if (!outcome.ok || input.relayTo === undefined) return outcome

    const settled = this.env.store.getRequest(input.requestId)
    if (settled?.deliveredLate) {
      const relay: RelayCallbackResult = {
        ok: false,
        code: 'relay_skipped_late',
        message: tr('Late reply delivered. Timed-out requests cannot trigger relay.', '请求已超时后迟到送达，不自动触发群聊接力。')
      }
      await this.env.store
        .updateRequest(input.requestId, (cur) => ({ ...cur, relayError: relay.message, updatedAt: this.env.now() }))
        .catch(() => undefined)
      this.env.emitSnapshot()
      return { ...outcome, relay }
    }

    const relay = await this.executeGroupRelay({
      sourceRequestId: input.requestId,
      previousAnswer: input.answer,
      rawTo: input.relayTo,
      handoffPrompt: input.relayPrompt,
      rootPromptHint
    })
    return { ...outcome, relay }
  }

  private async executeGroupRelay(input: {
    sourceRequestId: string
    previousAnswer: string
    rawTo: unknown
    handoffPrompt?: string
    rootPromptHint?: string
  }): Promise<RelayCallbackResult> {
    const setup = await this.withRequestLock(input.sourceRequestId, async () => {
      const sourceRecord = this.env.store.getRequest(input.sourceRequestId)
      if (!sourceRecord || sourceRecord.kind === 'notify') {
        return { ok: false as const, result: { ok: false, code: 'not_found', message: tr('Unknown request_id: {0}', '请求 ID 无效：{0}', input.sourceRequestId) } }
      }
      const sourceBot = this.env.store.getBot(sourceRecord.botId)
      if (!sourceBot) {
        const result: RelayCallbackResult = { ok: false, code: 'relay_unauthorized', message: tr('Relay failed. Source bot missing.', '来源机器人不存在，无法接力。') }
        return { ok: false as const, result }
      }
      const sourceOwnerState = this.env.store.getOwnerState(sourceBot.id)
      const validation = validateGroupRelayRequest({
        sourceRecord,
        sourceBot,
        sourceOwnerState,
        rawTo: input.rawTo,
        settings: this.env.getSettings(),
        env: this.relayLookupEnv()
      })
      if (!validation.ok) {
        this.env.log(`group relay rejected for ${sourceRecord.requestId} (${validation.code}): ${validation.message}`)
        await this.env.store
          .updateRequest(sourceRecord.requestId, (cur) => ({ ...cur, relayError: validation.message, updatedAt: this.env.now() }))
          .catch(() => undefined)
        this.env.emitSnapshot()
        return { ok: false as const, result: { ok: false, code: validation.code, message: validation.message } }
      }

      const currentNow = this.env.now()
      const timeoutMs = Math.max(5, this.env.getSettings().requestTimeoutSec) * 1000
      const anchorMessageId = sourceRecord.replyMessageId || sourceRecord.messageId
      const { targetBot, targetOwnerState, targetRouteName, targetWebhookUrl, nextDepth, maxRounds, rootRequestId, nextChain } = validation
      const conv = buildConversationKey({
        domain: targetBot.domain,
        botId: targetBot.id,
        appId: targetBot.appId,
        targetBot: targetRouteName,
        chatId: sourceRecord.chatId,
        chatType: 'group',
        threadId: sourceRecord.threadId,
        rootId: sourceRecord.rootId ?? sourceRecord.messageId,
        messageId: anchorMessageId
      })
      const handoffSummary = (input.handoffPrompt ?? '').trim() || tr('Continue from the previous bot’s group reply.', '请基于上一位机器人的群聊回复继续接力处理。')
      const relayRecord: BridgeRequestRecord = {
        requestId: `req_${randomUUID()}`,
        botId: targetBot.id,
        appId: targetBot.appId,
        tenantAppScope: conv.tenantAppScope,
        messageId: anchorMessageId,
        chatId: sourceRecord.chatId,
        chatType: 'group',
        rootId: sourceRecord.rootId ?? sourceRecord.messageId,
        parentId: anchorMessageId,
        ...(sourceRecord.replyInThreadPreferred ? { replyInThreadPreferred: true } : {}),
        ...(sourceRecord.threadId !== undefined ? { threadId: sourceRecord.threadId } : {}),
        conversationKey: conv.conversationKey,
        senderOpenId: targetOwnerState.ownerOpenId!,
        senderName: displaySenderName(sourceRecord.senderName),
        senderRole: sourceRecord.senderRole ?? 'owner',
        rawText: handoffSummary,
        promptText: handoffSummary,
        targetBot: targetRouteName,
        status: 'received',
        progressHistory: [],
        rootRequestId,
        relayParentRequestId: sourceRecord.requestId,
        relayDepth: nextDepth,
        relayMaxRounds: maxRounds,
        relayChain: nextChain,
        relayFromBotId: sourceBot.id,
        relayFromBotName: sourceBot.name,
        createdAt: currentNow,
        updatedAt: currentNow,
        deadlineAt: currentNow + timeoutMs
      }

      this.preparingRequestIds.add(relayRecord.requestId)
      try {
        await this.env.store.saveRequest(relayRecord)
      } catch (err) {
        this.preparingRequestIds.delete(relayRecord.requestId)
        const msg = tr('Could not save relay request: {0}', '保存接力请求失败：{0}', errText(err))
        this.env.log(`group relay saveRequest failed for ${sourceRecord.requestId}: ${errText(err)}`)
        return { ok: false as const, result: { ok: false, code: 'relay_save_failed', message: msg } }
      }

      await this.env.store
        .updateRequest(sourceRecord.requestId, (cur) => ({
          ...cur,
          rootRequestId: cur.rootRequestId ?? rootRequestId,
          relayChain: cur.relayChain ?? [sourceBot.name],
          relayToBotName: targetBot.name,
          relayToRequestId: relayRecord.requestId,
          relayError: undefined,
          updatedAt: currentNow
        }))
        .catch(() => undefined)

      const existingBinding = this.env.store.getBinding(conv.conversationKey)
      await this.env.store
        .upsertBinding({
          conversationKey: conv.conversationKey,
          botId: targetBot.id,
          appId: targetBot.appId,
          tenantAppScope: conv.tenantAppScope,
          chatId: sourceRecord.chatId,
          chatType: 'group',
          threadOrRootId: conv.threadOrRootId,
          targetBot: targetRouteName,
          lastRequestId: relayRecord.requestId,
          lastMessageId: anchorMessageId,
          createdAt: existingBinding?.createdAt ?? currentNow,
          updatedAt: currentNow
        })
        .catch((err) => this.env.log(`relay binding update failed for ${relayRecord.requestId}: ${errText(err)}`))

      this.scheduleTimeout(relayRecord.requestId, timeoutMs)
      this.env.emitSnapshot()
      return {
        ok: true as const,
        sourceRecord,
        sourceBot,
        targetBot,
        targetOwnerState,
        targetRouteName,
        targetWebhookUrl,
        relayRecord,
        anchorMessageId,
        timeoutMs,
        currentNow,
        nextDepth,
        maxRounds,
        rootRequestId,
        nextChain
      }
    })

    if (!setup.ok) return setup.result

    const {
      sourceRecord,
      sourceBot,
      targetBot,
      targetOwnerState,
      targetRouteName,
      targetWebhookUrl,
      relayRecord,
      anchorMessageId,
      timeoutMs,
      currentNow,
      nextDepth,
      maxRounds,
      rootRequestId,
      nextChain
    } = setup

    const meta = {
      request_id: relayRecord.requestId,
      root_request_id: rootRequestId,
      target_bot: targetRouteName,
      bot_name: targetBot.name,
      relay_depth: nextDepth,
      max_rounds: maxRounds,
      relay_chain: nextChain
    }

    try {
      const targetClient = this.env.getClient(targetBot.id)
      if (!targetClient || targetClient.getStatus().state !== 'connected') {
        const msg = tr('{0} is offline and cannot send a relay progress card.', '目标机器人（{0}）已离线，无法向群内发送接力进度卡。', targetBot.name)
        await this.abortRelayBeforeDispatch(sourceRecord.requestId, relayRecord.requestId, msg)
        return { ok: false, code: 'relay_target_offline', message: msg, ...meta }
      }

      const initialCard = buildRecordCard(relayRecord, targetBot, { stage: 'received' })
      let sentReply: FeishuReplyResult
      try {
        sentReply = await postNewCard(
          targetClient,
          { chatId: relayRecord.chatId, anchorMessageId, replyInThread: shouldReplyInThread(sourceRecord) },
          initialCard,
          relayRecord.requestId,
          this.env.log,
          deliveryGuard(this.deliveryEnv(), relayRecord, targetClient)
        )
        if (!sentReply.messageId) throw new Error(tr('Feishu returned no message_id', '飞书未返回 message_id'))
      } catch (err) {
        const detail = errText(err)
        const msg = tr('{0} cannot post to this group. Check membership and permissions: {1}', '目标机器人（{0}）无法向该群发送消息（可能未加入群聊或缺少权限）：{1}', targetBot.name, detail)
        this.env.log(`group relay initial card failed for ${relayRecord.requestId}: ${detail}`)
        await this.abortRelayBeforeDispatch(sourceRecord.requestId, relayRecord.requestId, msg)
        return { ok: false, code: 'relay_feishu_send_failed', message: msg, ...meta }
      }

      await this.withRequestLock(relayRecord.requestId, async () => {
        if (this.isSettled(relayRecord.requestId)) return
        await this.env.store.updateRequest(relayRecord.requestId, (cur) => ({
          ...cur,
          progressMessageId: sentReply.messageId,
          threadId: sentReply.threadId ?? cur.threadId,
          repliedInThread: sentReply.repliedInThread,
          updatedAt: this.env.now()
        }))
      })

      const promptBody = buildRelayHandoffPrompt({
        rootPrompt: input.rootPromptHint,
        fromBotName: sourceBot.name,
        previousAnswer: input.previousAnswer,
        previousRequestId: sourceRecord.requestId,
        handoffTask: input.handoffPrompt
      })
      const withRelay = attachGroupRelayPromptContext({
        record: relayRecord,
        sourceBot: targetBot,
        sourceOwnerState: targetOwnerState,
        promptBody: senderContext(relayRecord, promptBody),
        settings: this.env.getSettings(),
        env: this.relayLookupEnv()
      })

      const dispatchRes = await this.env.dispatcher.dispatch(
        {
          target_bot: targetRouteName,
          chat_type: 'group',
          sender_name: displaySenderName(relayRecord.senderName),
          sender_role: relayRecord.senderRole,
          thread_id: sentReply.threadId ?? relayRecord.threadId,
          message_id: anchorMessageId,
          received_at: new Date(currentNow).toISOString(),
          ...(withRelay.relay ? { relay: withRelay.relay } : {}),
          conversation_key: relayRecord.conversationKey,
          request_id: relayRecord.requestId,
          text: withRelay.text
        },
        { webhookUrl: targetWebhookUrl }
      )

      if (!dispatchRes.accepted) {
        const failOutcome = await this.withRequestLock(relayRecord.requestId, async () => {
          const current = this.env.store.getRequest(relayRecord.requestId)
          if (!current || current.outcome || current.status === 'posted') return { alreadyDispatched: true as const }
          if (current.status === 'dispatched' || current.progressHistory.length > 0) {
            await this.markDispatchedLocked(relayRecord.requestId, timeoutMs, current.dispatchedAt ?? this.env.now())
            this.env.emitSnapshot()
            return { alreadyDispatched: true as const }
          }
          const errMsg = dispatchRes.error ?? tr('Could not dispatch relay to {0}', '派发接力任务给 {0} 失败', targetBot.name)
          await this.transitionTerminalLocked(relayRecord.requestId, 'failed', () => ({ errorMessage: errMsg }))
          return { alreadyDispatched: false as const, errMsg }
        })
        if (!failOutcome.alreadyDispatched) {
          await this.env.store
            .updateRequest(sourceRecord.requestId, (cur) => ({ ...cur, relayError: failOutcome.errMsg, updatedAt: this.env.now() }))
            .catch(() => undefined)
          this.env.emitSnapshot()
          return { ok: false, code: 'relay_dispatch_failed', message: failOutcome.errMsg, ...meta }
        }
      } else {
        const dispatchedAt = this.env.now()
        await this.withRequestLock(relayRecord.requestId, async () => {
          if (!this.isSettled(relayRecord.requestId)) await this.markDispatchedLocked(relayRecord.requestId, timeoutMs, dispatchedAt)
        })
        this.env.emitSnapshot()
      }

      this.env.log(
        `group relay dispatched: ${sourceBot.name} (${sourceRecord.requestId}) -> ${targetBot.name} (${relayRecord.requestId}) ` +
          `[depth=${nextDepth}/${maxRounds}, root=${rootRequestId}, chain=${nextChain.join(' -> ')}]`
      )
      return { ok: true, ...meta }
    } finally {
      this.preparingRequestIds.delete(relayRecord.requestId)
    }
  }

  private async abortRelayBeforeDispatch(sourceRequestId: string, relayRequestId: string, errorMessage: string): Promise<void> {
    await this.withRequestLock(relayRequestId, async () => {
      this.clearTimer(relayRequestId)
      const at = this.env.now()
      await this.env.store
        .updateRequest(relayRequestId, (cur) => ({
          ...cur,
          status: 'posted',
          outcome: 'failed',
          errorMessage,
          deliveryError: errorMessage,
          deliveryBlocked: true,
          completedAt: at,
          postedAt: at,
          updatedAt: at
        }))
        .catch(() => undefined)
    })
    await this.env.store
      .updateRequest(sourceRequestId, (cur) => ({ ...cur, relayError: errorMessage, updatedAt: this.env.now() }))
      .catch(() => undefined)
    this.env.emitSnapshot()
  }

  async handleBotFail(input: { requestId: string; error: string }): Promise<CallbackOutcome> {
    await this.env.store.load()
    return this.transitionTerminal(input.requestId, 'failed', () => ({ errorMessage: input.error }))
  }

  handleBotNotify(input: NotifyInput): Promise<CallbackOutcome> {
    const send = () => deliverBotNotify(this.deliveryEnv(), input)
    return input.attachments ? this.withRequestLock(`notify:${input.conversationKey}`, send) : send()
  }

  private completeWithAttachments(requestId: string, answer: string, attachments: Attachment[]): Promise<CallbackOutcome> {
    return this.withRequestLock(requestId, async (): Promise<CallbackOutcome> => {
      const record = this.env.store.getRequest(requestId)
      if (!record || record.kind === 'notify') return { ok: false, code: 'not_found', message: tr('Unknown request_id', '请求 ID 无效') }
      const env = this.deliveryEnv()
      const signature = fingerprint([answer, attachments])
      // A failed delivery resumes with the stored resource keys, even after the local files are gone.
      if (record.media?.fingerprint === signature && record.status !== 'posted') {
        const retry = await deliverTerminalCard(env, record)
        env.emitSnapshot()
        return retry
      }
      const late = record.outcome === 'timeout' && !record.deliveredLate
      if (!late && (record.outcome || record.status === 'posted')) return alreadySettledOutcome(record)
      const auth = authorizeRecordDelivery(env, record)
      if (!auth.ok) return { ok: false, code: 'forbidden', message: auth.message }
      const client = env.getClient(record.botId)
      if (!client) return { ok: false, code: 'unavailable', message: tr('Reconnect to Feishu and try again.', '飞书未连接，请重连后重试。') }
      const ownerDm = resolveEffectiveOwnerDm(record, auth.bot, auth.ownerState)
      const check = deliveryGuard(env, { ...record, ownerDm }, client)
      let media
      try {
        media = await uploadAttachments(client, attachments, signature, check, record.requestId, env.attachmentRoot)
        check()
      } catch (err) { return { ok: false, code: 'delivery_failed', message: errText(err) } }
      const at = env.now()
      const staged = await env.store.updateRequest(requestId, cur => ({
        ...cur, media, ownerDm, finalAnswer: answer, status: 'completed', outcome: 'completed',
        deliveredLate: late, completedAt: at, updatedAt: at, errorMessage: undefined,
        progressMessageId: (late && cur.status === 'posted') || (ownerDm && !cur.ownerDm) ? undefined : cur.progressMessageId,
        deliveryBlocked: undefined, deliveryError: undefined
      }))
      if (!staged) return { ok: false, code: 'not_found', message: tr('Unknown request_id', '请求 ID 无效') }
      this.clearTimer(requestId)
      this.lazyContexts.delete(requestId)
      const result = await deliverTerminalCard(env, staged)
      this.env.onRequestSettled?.(requestId)
      this.env.emitSnapshot()
      return result
    })
  }

  async handleBotContext(input: { requestId: string }): Promise<CallbackOutcome> {
    await this.env.store.load()
    const req = this.env.store.getRequest(input.requestId)
    // Relay sources persist their full reply, which the next bot lazily fetches (see buildRelayHandoffPrompt).
    const context = this.lazyContexts.get(input.requestId) ?? (req?.relayToRequestId ? req.finalAnswer : undefined)
    if (!req || req.kind === 'notify' || !context) {
      return { ok: false, code: 'not_found', error: 'context_not_found', message: tr('No lazy context found for request_id: {0}', '请求 {0} 没有可加载的上下文', input.requestId) }
    }
    const auth = authorizeRecordDelivery(this.deliveryEnv(), req)
    if (!auth.ok) return { ok: false, code: 'forbidden', error: 'forbidden', message: auth.message }
    return { ok: true, request_id: input.requestId, context }
  }

  private findActiveConversationRequests(botId: string, msg: FeishuIncomingMessage): BridgeRequestRecord[] {
    return this.env.store.listAllRequests().filter((r) => {
      if (r.botId !== botId || r.kind === 'notify' || r.outcome || r.status === 'posted') return false
      if (r.chatId !== msg.chatId) return false
      if (msg.chatType === 'p2p') return true
      if (r.replyInThreadPreferred) {
        if (msg.threadId && r.threadId) return msg.threadId === r.threadId
        return msg.rootId === (r.rootId ?? r.messageId)
      }
      return msg.threadId ? r.threadId === msg.threadId : !r.threadId
    })
  }

  private async handleLocalCommand(input: {
    bot: BotProfile
    msg: FeishuIncomingMessage
    decision: LocalCommandDecision
    ownerState: OwnerPairingState
    client: FeishuClient | null
    conn: BotConnectionSnapshot
    currentNow: number
  }): Promise<IncomingResult> {
    const { bot, msg, decision, ownerState, client, conn, currentNow } = input
    const { defaultRoute, routes } = resolveBotRoutes(bot)
    const cmd: LocalCommandName = decision.command
    let title = tr('Command', '指令')
    let markdown = ''

    if (cmd === 'status') {
      title = tr('Status', '运行状态')
      const stateLabel =
        conn.state === 'connected' ? tr('Online', '在线') : conn.state === 'connecting' ? tr('Connecting', '连接中') : conn.state === 'error' ? tr('Connection error', '连接异常') : tr('Offline', '离线')
      const uptime = conn.state === 'connected' && conn.since > 0 ? formatUptime(currentNow - conn.since) : '-'
      const health = conn.botInfoStatus === 'ok' ? tr('Healthy', '健康') : conn.botInfoStatus === 'retrying' ? tr('Retrying ({0})', '重试中({0})', conn.botInfoRetryCount) : conn.botInfoStatus
      const convActive = this.findActiveConversationRequests(bot.id, msg)
      const botActive = this.env.store.listAllRequests().filter((r) => r.botId === bot.id && r.kind !== 'notify' && !r.outcome && r.status !== 'posted')
      const sessionMode = bot.sessionMode === 'new' ? tr('new (new session per request)', 'new（每次新建会话）') : tr('{0} (reuse session)', '{0}（热会话复用）', DEFAULT_SESSION_MODE)
      markdown = [
        tr('- **Connection**: {0} (uptime {1} · health: {2})', '- **连接状态**：{0}（在线时长 {1} · 健康度：{2}）', stateLabel, uptime, health),
        tr('- **Primary route**: `{0}` (webhook: {1})', '- **主路由**：`{0}`（Webhook {1}）', defaultRoute.name, defaultRoute.webhookUrl ? tr('Configured', '已配置') : tr('Unconfigured', '未配置')),
        tr('- **Session mode**: `{0}`', '- **会话模式**：`{0}`', sessionMode),
        tr('- **Fast route**: {0}', '- **轻量快路由**：{0}', bot.fastWebhookUrl?.trim() ? tr('Configured for forwarded summaries and brief messages', '已配置（纯转发摘要、短文本轻消息自动分流）') : tr('Unconfigured', '未配置')),
        tr('- **Active requests**: **{0}** in this chat · **{1}** across this bot', '- **活跃请求**：当前会话 **{0}** 条 · 本机器人共 **{1}** 条', convActive.length, botActive.length)
      ].join('\n')
    } else if (cmd === 'bots') {
      title = tr('Routes', '可用路由列表')
      const lines = routes.map((r) =>
        tr(
          '- **`/{0}`** ({1} · {2})',
          '- **`/{0}`**（{1} · {2}）',
          r.name,
          r.isDefault ? tr('Primary route', '默认主路由') : tr('Secondary route', '次要路由'),
          r.webhookUrl ? tr('Configured', '已配置') : tr('Unconfigured', '未配置')
        )
      )
      if (bot.fastWebhookUrl?.trim()) {
        lines.push(tr('- **Fast route** (`fastWebhookUrl` handles forwarded summaries and brief messages)', '- **轻量快模型路由**（`fastWebhookUrl` · 已配置，自动承接纯转发摘要与短文本轻消息）'))
      }
      lines.push('', tr('Send `/<BotName> <task>` to switch routes. In groups, mention the bot unless mentions are optional.', '发送 `/<Bot名> <任务>` 可切换到对应路由（群内需 `@机器人` 或开启免 `@`）。'))
      markdown = lines.join('\n')
    } else if (cmd === 'cancel') {
      title = tr('Cancel requests', '取消请求')
      const targets = this.findActiveConversationRequests(bot.id, msg)
      const cancelledIds: string[] = []
      for (const req of targets) {
        const cancelled = await this.withRequestLock(req.requestId, async () => {
          const cur = this.env.store.getRequest(req.requestId)
          if (!cur || cur.outcome || cur.status === 'posted') return false
          const at = this.env.now()
          this.clearTimer(req.requestId)
          this.lazyContexts.delete(req.requestId)
          const staged = await this.env.store.updateRequest(req.requestId, (r) => ({
            ...r, status: 'failed', outcome: 'failed', errorMessage: tr('Canceled by user', '已由用户取消'), completedAt: at, updatedAt: at
          }))
          if (staged) await deliverTerminalCard(this.deliveryEnv(), staged)
          return true
        })
        if (cancelled) cancelledIds.push(req.requestId)
      }
      if (cancelledIds.length > 0) this.env.emitSnapshot()
      markdown = cancelledIds.length > 0
        ? tr('Active requests canceled in this chat: **{0}**\n{1}', '已取消当前会话的 **{0}** 条进行中请求：\n{1}', cancelledIds.length, cancelledIds.map((id) => `- \`${id}\``).join('\n'))
        : tr('No active requests in this chat.', '当前会话没有进行中的请求。')
    } else {
      title = tr('Local commands', '本地指令帮助')
      markdown = [
        tr('These commands run locally and use **0 tokens**:', '以下指令在本地直接响应（**0 Token**，不唤醒 LLM）：'),
        tr('- `/status` — Show connection, session mode and active requests', '- `/status` — 查看连接状态、会话模式与当前活跃请求'),
        tr('- `/bots` — List primary, secondary and fast routes', '- `/bots` — 列出主路由、次要 `/Bot名` 路由与轻量路由'),
        tr('- `/cancel` — Cancel all active requests in this chat', '- `/cancel` — 取消当前会话所有进行中的请求'),
        tr('- `/help` — Show this help', '- `/help` — 查看本帮助说明'),
        '',
        tr('Switch routes with `/<BotName> <task>` in a DM or `@bot /<BotName> <task>` in an allowed group.', '路由切换：私聊发 `/<Bot名> <任务>`，白名单群内发 `@机器人 /<Bot名> <任务>`。')
      ].join('\n')
    }

    const uuid = `cmd-${cmd}-${msg.messageId}`.slice(0, 50)
    const privateTarget = ownerDmTargetFor(msg, bot.groupReplyMode, ownerState)
    const card = buildLocalCommandCard({
      botName: bot.name,
      title,
      markdown,
      source: privateTarget ? { chatId: msg.chatId, domain: bot.domain } : undefined
    })

    if (msg.chatType === 'group' && bot.groupReplyMode === 'owner-dm') {
      if (client && privateTarget) {
        await sendOwnerDmCard(client, privateTarget, card, uuid, this.env.log).catch((err) =>
          this.env.log(`owner DM local command card failed: ${errText(err)}`)
        )
      } else {
        this.env.log(`owner-dm mode: suppressed group local command reply (${cmd})`)
      }
    } else if (client) {
      await client.replyCard({ messageId: msg.messageId, card, replyInThread: decision.replyInThreadPreferred, uuid })
    }
    return { handled: true, reason: `local_${cmd}` }
  }

  async handleTimeout(requestId: string): Promise<boolean> {
    if (this.disposed) return false
    await this.env.store.load()
    if (this.disposed) return false
    if (this.preparingRequestIds.has(requestId)) {
      this.scheduleTimeout(requestId, PREPARING_TIMEOUT_RETRY_MS)
      return false
    }
    const res = await this.transitionTerminal(requestId, 'timeout', (existing) => ({
      errorMessage: tr(
        '{0} did not respond within {1} seconds (request_id: {2}). Late results will arrive as a new message.',
        '等待 {0} 回调超过 {1} 秒（request_id: {2}）。若 Bot 稍后回传结果，将以新消息送达。',
        existing.targetBot,
        this.env.getSettings().requestTimeoutSec,
        requestId
      )
    }))
    return res.ok || res.code === 'delivery_failed'
  }

  async sweepTimeouts(nowOverride?: number): Promise<string[]> {
    await this.env.store.load()
    const checkNow = nowOverride ?? this.env.now(), timedOut: string[] = []
    for (const req of this.env.store.listAllRequests()) {
      if ((req.status === 'received' || req.status === 'dispatched') && req.deadlineAt <= checkNow) {
        if (await this.handleTimeout(req.requestId)) timedOut.push(req.requestId)
      }
    }
    return timedOut
  }

  async flushPendingDeliveries(targetBotId?: string): Promise<string[]> {
    await this.env.store.load()
    const delivered: string[] = []
    for (const req of this.env.store.listAllRequests()) {
      if (!req.outcome || req.status === 'posted' || req.deliveryBlocked || (targetBotId && req.botId !== targetBotId)) continue
      const res = await this.withRequestLock(req.requestId, async () => {
        const cur = this.env.store.getRequest(req.requestId)
        return cur?.outcome && cur.status !== 'posted' && !cur.deliveryBlocked ? deliverTerminalCard(this.deliveryEnv(), cur) : null
      })
      if (res?.ok) delivered.push(req.requestId)
    }
    if (delivered.length > 0) this.env.emitSnapshot()
    return delivered
  }

  private transitionTerminal(
    requestId: string, outcome: 'completed' | 'failed' | 'timeout',
    detail: (existing: BridgeRequestRecord) => { finalAnswer?: string; errorMessage?: string }
  ): Promise<CallbackOutcome> {
    return this.withRequestLock(requestId, () => this.transitionTerminalLocked(requestId, outcome, detail))
  }

  private async transitionTerminalLocked(
    requestId: string, outcome: 'completed' | 'failed' | 'timeout',
    detail: (existing: BridgeRequestRecord) => { finalAnswer?: string; errorMessage?: string }
  ): Promise<CallbackOutcome> {
    const existing = this.env.store.getRequest(requestId)
    if (!existing || existing.kind === 'notify') return { ok: false, code: 'not_found', message: tr('Unknown request_id: {0}', '请求 ID 无效：{0}', requestId) }
    if (existing.outcome === 'timeout' && outcome !== 'timeout' && !existing.deliveredLate) {
      return deliverLateResult(this.deliveryEnv(), this.lateDeliveries, existing, outcome, detail(existing))
    }
    if (existing.status === 'posted' || existing.outcome) return alreadySettledOutcome(existing)

    const completedAt = this.env.now(), { finalAnswer, errorMessage } = detail(existing)
    const staged = await this.env.store.updateRequest(requestId, (cur) => ({
      ...cur, status: outcome, outcome, finalAnswer: finalAnswer ?? cur.finalAnswer,
      errorMessage: errorMessage ?? cur.errorMessage, completedAt, updatedAt: completedAt
    }))
    if (!staged) return { ok: false, code: 'not_found', message: tr('Unknown request_id: {0}', '请求 ID 无效：{0}', requestId) }
    this.clearTimer(requestId)
    this.lazyContexts.delete(requestId)
    if (outcome === 'timeout' || outcome === 'failed') {
      this.env.onNotify?.(tr('Feishu Bots request: {0}', 'Feishu Bots 请求{0}', outcome === 'timeout' ? tr('Timed out', '超时') : tr('Failed', '失败')), `${staged.requestId}: ${staged.errorMessage ?? ''}`.slice(0, 140))
    }
    const result = await deliverTerminalCard(this.deliveryEnv(), staged)
    this.env.onRequestSettled?.(requestId)
    this.env.emitSnapshot()
    return result
  }

  private isSettled(requestId: string): boolean {
    const cur = this.env.store.getRequest(requestId)
    return !cur || Boolean(cur.outcome) || cur.status === 'posted'
  }

  private clearTimer(requestId: string): void {
    const t = this.timers.get(requestId)
    if (t) { clearTimeout(t); this.timers.delete(requestId) }
  }

  private scheduleTimeout(requestId: string, delayMs: number): void {
    this.clearTimer(requestId)
    if (this.disposed) return
    this.timers.set(
      requestId,
      unrefTimer(setTimeout(() => {
        this.timers.delete(requestId)
        void this.handleTimeout(requestId).catch((err) => {
          this.env.log(`timeout handling failed for ${requestId}, retrying: ${errText(err)}`)
          if (!this.timers.has(requestId)) this.scheduleTimeout(requestId, TIMEOUT_RETRY_MS)
        })
      }, Math.max(10, delayMs)))
    )
  }
}
