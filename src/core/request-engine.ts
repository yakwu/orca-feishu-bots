// Request state machine: Phase 1 durable acceptance, Phase 2 context & webhook dispatch,
// Bot progress/complete/fail/notify callbacks, timeout sweeping, and reconnect delivery flush.
import { tr } from '../i18n'
import { randomUUID } from 'node:crypto'
import type { CallbackOutcome, RelayCallbackResult } from '../bridge/callback-server'
import { fingerprint, uploadAttachments, type Attachment, type NotifyInput } from './attachments'
import { buildLocalCommandCard, buildNoticeCard } from '../feishu/cards'
import { buildMessageContext, CONTEXT_LIMITS, preparePromptWithContext } from '../feishu/context'
import type { FeishuClient, FeishuIncomingMessage, FeishuStopAction } from '../feishu/types'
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
import { createKeyedSerialQueue, createSerialQueue, errText, unrefTimer } from './utils'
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
  checkDecision?: (record: BridgeRequestRecord) => Promise<boolean>
  readReplyUsage?: DeliveryEnv['readReplyUsage']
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
  private readonly selectRequests = createSerialQueue()
  private readonly starting = new Map<string, Promise<IncomingResult>>()
  private readonly cancelling = new Set<string>()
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
      readReplyUsage: this.env.readReplyUsage,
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

    const { record } = gate.accepted!
    this.env.emitSnapshot()

    return {
      completion: this.sendInitialCard(record, bot, client, decision.replyInThreadPreferred)
        .finally(() => this.preparingRequestIds.delete(record.requestId))
        .then(() => this.enqueueDispatch(record.requestId))
    }
  }

  private resolveConversation(bot: BotProfile, targetBot: string,
    msg: Pick<FeishuIncomingMessage, 'chatType' | 'chatId' | 'rootId' | 'messageId' | 'threadId'>) {
    const threadMode = msg.chatType === 'group' && bot.groupReplyMode === 'thread'
    // 飞书在首次回复后才分配 thread_id。先用话题根消息建立会话，再关联实际的 thread_id。
    const initial = buildConversationKey({
      domain: bot.domain, botId: bot.id, appId: bot.appId, targetBot,
      chatId: msg.chatId, chatType: msg.chatType, rootId: msg.rootId, messageId: msg.messageId,
      threadId: threadMode ? msg.rootId ?? msg.threadId ?? msg.messageId : msg.threadId
    })
    const known = threadMode && msg.threadId
      ? this.env.store.findThreadBinding(initial.tenantAppScope, msg.chatId, msg.threadId)
      : undefined
    const threadId = msg.threadId ?? (threadMode ? this.env.store.getBinding(initial.conversationKey)?.threadId : undefined)
    const conv = known ?? initial
    return { conv, threadMode, threadId }
  }

  async submitDecision(bot: BotProfile, targetBot: string, messageId: string, text: string, questionKey: string, source?: BridgeRequestRecord) {
    const owner = this.env.store.getOwnerState(bot.id)
    if (!owner.ownerOpenId || !owner.ownerDmChatId || this.disposed) throw new Error('Owner unavailable')
    const now = this.env.now()
    const { record, timeoutMs } = this.buildRequestRecord({
      messageId, chatId: source?.chatId ?? owner.ownerDmChatId, chatType: source?.chatType ?? 'p2p',
      threadId: source?.threadId, senderOpenId: owner.ownerOpenId, senderType: 'user',
      messageType: 'interactive', rawContent: '', text, mentions: [], createTimeMs: now
    }, { targetBot, routeExplicit: true, promptText: text }, bot, owner, now)
    if (source) {
      record.conversationKey = source.conversationKey
      record.queued.threadOrRootId = this.env.store.getBinding(source.conversationKey)?.threadOrRootId ?? record.queued.threadOrRootId
    }
    await this.env.store.saveRequest({ ...record, queued: { ...record.queued, questionKey } })
    this.scheduleTimeout(record.requestId, CONTEXT_LIMITS.timeoutMs + timeoutMs)
    this.env.emitSnapshot()
    this.resumeQueue()
  }

  private buildRequestRecord(
    msg: FeishuIncomingMessage, decision: Pick<DispatchDecision, 'targetBot' | 'routeExplicit' | 'promptText'>, bot: BotProfile, ownerState: OwnerPairingState, currentNow: number
  ) {
    const timeoutMs = Math.max(5, this.env.getSettings().requestTimeoutSec) * 1000
    const { conv, threadMode, threadId } = this.resolveConversation(bot, decision.targetBot, msg)
    const binding = this.env.store.getBinding(conv.conversationKey)
    const idle = !binding || currentNow - binding.updatedAt > FAST_ROUTE_IDLE_MS
    const fast = Boolean(bot.fastWebhookUrl?.trim() && !decision.routeExplicit &&
      (msg.messageType === 'merge_forward' || (idle && isLightweightTextMessage(msg, decision.promptText))))
    const ownerDm = ownerDmTargetFor(msg, bot.groupReplyMode, ownerState)
    const isOwner = msg.senderOpenId === ownerState.ownerOpenId
    return {
      timeoutMs,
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
        queued: { prompt: decision.promptText, messageType: msg.messageType, fast, threadOrRootId: conv.threadOrRootId },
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
  }

  private async sendInitialCard(record: BridgeRequestRecord, bot: BotProfile, client: FeishuClient | null, replyInThread: boolean) {
    const { requestId, ownerDm, messageId } = record
    if (client) {
      await this.withRequestLock(requestId, async () => {
        if (this.isSettled(requestId)) return
        const card = buildRecordCard(record, bot, { stage: 'received' })
        try {
          if (ownerDm) {
            const sent = await sendOwnerDmCard(client, ownerDm, card, requestId, this.env.log)
            await this.env.store.updateRequest(requestId, (cur) => ({ ...cur, progressMessageId: sent.messageId || cur.progressMessageId, updatedAt: this.env.now() }))
          } else {
            const rxPromise = client.addReaction(messageId, 'OnIt').catch(() => null)
            this.pendingReactions.set(requestId, rxPromise)
            this.trackBackground(
              rxPromise.then((rxId) => rxId ? this.env.store.updateRequest(requestId, (cur) => (cur.reactionId ? cur : { ...cur, reactionId: rxId })).catch(() => undefined) : undefined)
                .finally(() => { if (this.pendingReactions.get(requestId) === rxPromise) this.pendingReactions.delete(requestId) })
            )
            const reply = await client.replyCard({ messageId, card, replyInThread, uuid: requestId })
            await this.env.store.updateRequest(requestId, (cur) => ({
              ...cur, progressMessageId: reply.messageId || cur.progressMessageId,
              threadId: reply.threadId ?? cur.threadId, repliedInThread: reply.repliedInThread, updatedAt: this.env.now()
            }))
          }
        } catch (err) { this.env.log(`initial card failed for ${requestId}: ${errText(err)}`) }
      })
    }
  }

  resumeQueue(): void {
    void this.drainQueue().catch(err => this.env.log('queue selection failed: ' + errText(err)))
  }

  private async enqueueDispatch(requestId: string): Promise<IncomingResult> {
    await this.drainQueue()
    return this.starting.get(requestId) ?? {
      handled: true, requestId, reason: this.isSettled(requestId) ? 'already_settled' : 'queued'
    }
  }

  private drainQueue(): Promise<void> {
    // 只串行选择队首。准备上下文和请求 Webhook 均在锁外执行。
    return this.selectRequests(async () => {
      const active = await this.env.store.activeRequestsInOrder()
      if (this.disposed) return
      const limit = this.env.getSettings().maxConcurrentPerBot ?? 3
      const counts = new Map<string, number>()
      const conversations = new Set<string>()
      for (const r of active) {
        if (r.queued && !this.starting.has(r.requestId)) continue
        conversations.add(r.conversationKey)
        const target = r.targetBot.toLowerCase()
        counts.set(target, (counts.get(target) ?? 0) + 1)
      }
      for (const r of active) {
        const { requestId, conversationKey } = r
        if (!r.queued || conversations.has(conversationKey)) continue
        conversations.add(conversationKey)
        const target = r.targetBot.toLowerCase()
        const count = counts.get(target) ?? 0
        if (this.cancelling.has(requestId) || count >= limit || this.preparingRequestIds.has(requestId) || r.deadlineAt <= this.env.now()) continue
        if (this.env.getClient(r.botId)?.getStatus().state !== 'connected') continue
        counts.set(target, count + 1)
        const task = this.dispatchQueued(r).catch(async err => {
          if (this.disposed && r.queued?.questionKey) return { handled: true, requestId, reason: 'queued' }
          this.env.log('dispatch failed: ' + errText(err))
          await this.handleBotFail({ requestId, error: tr('Dispatch failed', '派发失败') })
            .catch(error => this.env.log(errText(error)))
          return { handled: true, requestId, reason: 'dispatch_failed' }
        }).finally(() => this.starting.delete(requestId))
        this.starting.set(requestId, task)
      }
    })
  }

  private async dispatchQueued(record: BridgeRequestRecord): Promise<IncomingResult> {
    const { requestId, targetBot, queued, messageId, botId } = record
    const client = this.env.getClient(botId)
    if (!queued || !client) return { handled: true, requestId, reason: 'queued' }
    let promptForBot = queued.prompt
    if (!record.relayParentRequestId) {
      const lookup = record.senderName !== maskFeishuId(record.senderOpenId) ? undefined : client.resolveSenderName?.(record.senderOpenId).catch(() => undefined)
      const context = await buildMessageContext({ client, msg: { messageId, messageType: queued.messageType, parentId: record.parentId },
        ownerOpenId: this.env.store.getOwnerState(botId).ownerOpenId, log: this.env.log })
      const prepared = preparePromptWithContext({
        promptText: queued.prompt, ctx: context, senderRole: record.senderRole,
        isBareMergeForward: queued.messageType === 'merge_forward', requestId
      })
      promptForBot = prepared.prompt
      const senderName = await lookup
      if (senderName) record.senderName = senderName
      if (prepared.lazyContext) this.storeLazyContext(requestId, prepared.lazyContext)
    }
    const timeoutMs = Math.max(5, this.env.getSettings().requestTimeoutSec) * 1000
    // 在排队和上下文准备完成后再查一次。复核期间允许停止和超时，入锁后重新检查请求状态。
    if (queued.questionKey && !this.env.checkDecision) throw new Error('Question verification unavailable')
    const needsCheck = queued.questionKey || queued.messageType === 'interactive'
    const currentQuestion = needsCheck && this.env.checkDecision ? await this.env.checkDecision(record) : true
    const webhookUrl = await this.withRequestLock(requestId, async () => {
      const current = this.env.store.getRequest(requestId)
      if (this.disposed || this.cancelling.has(requestId) || !current?.queued || current.deadlineAt <= this.env.now()) return
      if (!currentQuestion) {
        const at = this.env.now()
        await this.env.store.updateRequest(requestId, cur => ({
          ...cur, status: 'posted', outcome: 'completed', completedAt: at, postedAt: at, updatedAt: at,
          finalAnswer: tr('Handled in Orca', '已在 Orca 端处理')
        }))
        this.releaseRequest(requestId)
        this.env.emitSnapshot()
        return
      }
      const auth = authorizeRecordDelivery(this.deliveryEnv(), record)
      if (!auth.ok || auth.bot.appId !== record.appId ||
          (record.pairedOwnerOpenId && record.pairedOwnerOpenId !== auth.ownerState.ownerOpenId)) {
        throw new Error('Request authorization changed')
      }
      if (record.relayParentRequestId) {
        const parent = this.env.store.getRequest(record.relayParentRequestId)
        const sourceBot = parent && this.env.store.getBot(parent.botId)
        if (!parent || !sourceBot || parent.appId !== sourceBot.appId || !current.progressMessageId) {
          throw new Error('Relay source or progress card missing')
        }
        const relay = validateGroupRelayRequest({
          sourceRecord: { ...parent, relayToRequestId: undefined }, sourceBot,
          sourceOwnerState: this.env.store.getOwnerState(sourceBot.id), rawTo: auth.bot.name,
          settings: this.env.getSettings(), env: this.relayLookupEnv()
        })
        if (!relay.ok || relay.targetBot.id !== botId || relay.targetRouteName !== targetBot) throw new Error('Relay permissions changed')
      }
      const route = resolveBotRoutes(auth.bot).routes.find(r => r.name.toLowerCase() === targetBot.toLowerCase())
      if (!route) throw new Error('Bot route removed')
      // 在网络调用前持久化出队，崩溃后只等待回调，避免重复派发。
      const claimed = await this.env.store.updateRequest(requestId, cur => ({
        ...cur, queued: undefined, senderName: record.senderName, deadlineAt: this.env.now() + timeoutMs
      }))
      if (!claimed) return
      this.scheduleTimeout(requestId, timeoutMs)
      return (queued.fast && auth.bot.fastWebhookUrl?.trim()) || route.webhookUrl
    })
    if (webhookUrl === undefined || this.disposed || this.cancelling.has(requestId) || this.isSettled(requestId)) {
      this.lazyContexts.delete(requestId)
      return { handled: true, reason: 'already_settled', requestId }
    }
    const bot = this.env.store.getBot(botId)
    if (!bot || bot.appId !== record.appId) throw new Error('Bot changed')
    const withRelay = attachGroupRelayPromptContext({
      record,
      sourceBot: bot,
      sourceOwnerState: this.env.store.getOwnerState(bot.id),
      promptBody: senderContext(record, promptForBot),
      settings: this.env.getSettings(),
      env: this.relayLookupEnv()
    })
    const dispatchRes = await this.env.dispatcher.dispatch({
      target_bot: targetBot, chat_type: record.chatType, sender_name: displaySenderName(record.senderName),
      sender_role: record.senderRole,
      thread_id: record.threadId, message_id: messageId, received_at: new Date(record.createdAt).toISOString(),
      ...(withRelay.relay ? { relay: withRelay.relay } : {}),
      conversation_key: record.conversationKey, request_id: requestId, text: withRelay.text
    }, { webhookUrl, shouldStop: () => this.disposed || this.cancelling.has(requestId) || this.isSettled(requestId) })

    if (!dispatchRes.accepted) {
      return this.withRequestLock(requestId, async (): Promise<IncomingResult> => {
        const current = this.env.store.getRequest(requestId)
        if (!current || current.outcome || current.status === 'posted') return { handled: true, reason: 'already_settled', requestId }
        if (current.status === 'dispatched' || current.progressHistory.length > 0) {
          await this.markDispatchedLocked(requestId, timeoutMs, current.dispatchedAt ?? this.env.now())
          this.env.emitSnapshot()
          return { handled: true, reason: 'dispatched', requestId }
        }
        const errorMessage = dispatchRes.error ?? tr('Dispatch to Orca Bot failed', '派发到 Orca Bot 失败')
        await this.transitionTerminalLocked(requestId, 'failed', () => ({ errorMessage }))
        if (record.relayParentRequestId) {
          await this.env.store.updateRequest(record.relayParentRequestId, cur => ({
            ...cur, relayError: errorMessage, updatedAt: this.env.now()
          }))
          this.env.emitSnapshot()
        }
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
      if (existing.queued || existing.status === 'posted' || existing.outcome) return alreadySettledOutcome(existing)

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
      const { targetBot, targetOwnerState, targetRouteName, nextDepth, maxRounds, rootRequestId, nextChain } = validation
      const { conv, threadMode, threadId } = this.resolveConversation(targetBot, targetRouteName, {
        chatId: sourceRecord.chatId, chatType: 'group', threadId: sourceRecord.threadId,
        rootId: sourceRecord.rootId ?? (sourceRecord.threadId ? undefined : sourceRecord.messageId), messageId: anchorMessageId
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
        ...(threadMode || sourceRecord.replyInThreadPreferred ? { replyInThreadPreferred: true } : {}),
        ...(threadId ? { threadId } : {}),
        conversationKey: conv.conversationKey,
        senderOpenId: targetOwnerState.ownerOpenId!,
        senderName: displaySenderName(sourceRecord.senderName),
        senderRole: sourceRecord.senderRole ?? 'owner',
        pairedOwnerOpenId: targetOwnerState.ownerOpenId,
        queued: {
          messageType: 'relay', threadOrRootId: conv.threadOrRootId,
          prompt: buildRelayHandoffPrompt({ rootPrompt: input.rootPromptHint, fromBotName: sourceBot.name,
            previousAnswer: input.previousAnswer, previousRequestId: sourceRecord.requestId, handoffTask: input.handoffPrompt })
        },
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

      this.scheduleTimeout(relayRecord.requestId, timeoutMs)
      this.env.emitSnapshot()
      return {
        ok: true as const,
        sourceRecord,
        targetBot,
        targetRouteName,
        relayRecord,
        anchorMessageId,
        nextDepth,
        maxRounds,
        rootRequestId,
        nextChain
      }
    })

    if (!setup.ok) return setup.result

    const {
      sourceRecord,
      targetBot,
      targetRouteName,
      relayRecord,
      anchorMessageId,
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
      try {
        await this.withRequestLock(relayRecord.requestId, async () => {
          if (this.isSettled(relayRecord.requestId)) return
          const sentReply = await postNewCard(
            targetClient,
            { chatId: relayRecord.chatId, anchorMessageId, replyInThread: shouldReplyInThread(relayRecord) },
            initialCard,
            relayRecord.requestId,
            this.env.log,
            deliveryGuard(this.deliveryEnv(), relayRecord, targetClient)
          )
          if (!sentReply.messageId) throw new Error(tr('Feishu returned no message_id', '飞书未返回 message_id'))
          await this.env.store.updateRequest(relayRecord.requestId, cur => ({
            ...cur, progressMessageId: sentReply.messageId, threadId: sentReply.threadId ?? cur.threadId,
            repliedInThread: sentReply.repliedInThread, updatedAt: this.env.now()
          }))
        })
      } catch (err) {
        const detail = errText(err)
        const msg = tr('{0} cannot post to this group. Check membership and permissions: {1}', '目标机器人（{0}）无法向该群发送消息（可能未加入群聊或缺少权限）：{1}', targetBot.name, detail)
        this.env.log(`group relay initial card failed for ${relayRecord.requestId}: ${detail}`)
        await this.abortRelayBeforeDispatch(sourceRecord.requestId, relayRecord.requestId, msg)
        return { ok: false, code: 'relay_feishu_send_failed', message: msg, ...meta }
      }

      this.preparingRequestIds.delete(relayRecord.requestId)
      const result = await this.enqueueDispatch(relayRecord.requestId)
      if (result.reason === 'dispatch_failed') {
        const message = this.env.store.getRequest(relayRecord.requestId)?.errorMessage ?? tr('Relay failed', '接力失败')
        return { ok: false, code: 'relay_dispatch_failed', message, ...meta }
      }
      return { ok: true, ...meta }
    } finally {
      this.preparingRequestIds.delete(relayRecord.requestId)
    }
  }

  private async abortRelayBeforeDispatch(sourceRequestId: string, relayRequestId: string, errorMessage: string): Promise<void> {
    await this.withRequestLock(relayRequestId, async () => {
      if (this.isSettled(relayRequestId)) return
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
      this.releaseRequest(relayRequestId)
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
      if (record.queued || (!late && (record.outcome || record.status === 'posted'))) return alreadySettledOutcome(record)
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
      this.releaseRequest(requestId)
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

  async handleStop(botId: string, action: FeishuStopAction): Promise<void> {
    if (this.disposed) return
    if (await this.stopRequest(action.requestId, { ...action, botId })) this.env.emitSnapshot()
  }

  private stopRequest(requestId: string, action?: FeishuStopAction & { botId: string }): Promise<boolean> {
    return this.withRequestLock(requestId, async () => {
      const record = this.env.store.getRequest(requestId)
      if (!record || record.kind === 'notify' || record.outcome || record.status === 'posted') return false
      if (action) {
        const owner = this.env.store.getOwnerState(record.botId).ownerOpenId
        if (action.botId !== record.botId || action.appId !== record.appId || action.messageId !== record.progressMessageId ||
            !record.progressMessageId || !action.operatorOpenId || (action.operatorOpenId !== record.senderOpenId && action.operatorOpenId !== owner) ||
            !authorizeRecordDelivery(this.deliveryEnv(), record).ok) return false
      }
      const at = this.env.now()
      const staged = await this.env.store.updateRequest(requestId, cur => ({
        ...cur, status: 'failed', outcome: 'failed', stopped: true,
        errorMessage: tr('Stopped by user', '已由用户停止'), completedAt: at, updatedAt: at
      }))
      if (!staged) return false
      this.releaseRequest(requestId)
      await deliverTerminalCard(this.deliveryEnv(), staged)
      return true
    })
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
        .map(req => req.requestId).filter(id => !this.cancelling.has(id))
      // 在第一次等待前拦住整批，包括已选中、正在准备上下文的请求。
      for (const id of targets) this.cancelling.add(id)
      const stopped = await Promise.all(targets.map(async id => {
        try {
          return await this.stopRequest(id)
        } finally {
          this.cancelling.delete(id)
        }
      }))
      const cancelledIds = targets.filter((_, index) => stopped[index])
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

  async handleTimeout(requestId: string, now = this.env.now()): Promise<boolean> {
    if (this.disposed) return false
    await this.env.store.load()
    if (this.disposed) return false
    if (this.preparingRequestIds.has(requestId)) {
      this.scheduleTimeout(requestId, PREPARING_TIMEOUT_RETRY_MS)
      return false
    }
    return this.withRequestLock(requestId, async () => {
      const current = this.env.store.getRequest(requestId)
      if (!current || current.outcome || this.disposed) return false
      if (current.deadlineAt > now) {
        this.scheduleTimeout(requestId, current.deadlineAt - this.env.now())
        return false
      }
      if (current.queued) {
        const expired = await this.transitionTerminalLocked(requestId, 'failed', () => ({
          errorMessage: tr('Queue time limit reached. Please resend.', '排队超时，请重新发送。')
        }))
        return expired.ok || expired.code === 'delivery_failed'
      }
      const res = await this.transitionTerminalLocked(requestId, 'timeout', (existing) => ({
        errorMessage: tr(
          '{0} did not respond within {1} seconds (request_id: {2}). Late results will arrive as a new message.',
          '等待 {0} 回调超过 {1} 秒（request_id: {2}）。若 Bot 稍后回传结果，将以新消息送达。',
          existing.targetBot,
          this.env.getSettings().requestTimeoutSec,
          requestId
        )
      }))
      return res.ok || res.code === 'delivery_failed'
    })
  }

  async sweepTimeouts(nowOverride?: number): Promise<string[]> {
    await this.env.store.load()
    const checkNow = nowOverride ?? this.env.now(), timedOut: string[] = []
    for (const req of this.env.store.listAllRequests()) {
      if ((req.status === 'received' || req.status === 'dispatched') && req.deadlineAt <= checkNow) {
        if (await this.handleTimeout(req.requestId, checkNow)) timedOut.push(req.requestId)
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
    if (existing.queued && outcome === 'completed') return alreadySettledOutcome(existing)
    if (existing.outcome === 'timeout' && outcome !== 'timeout' && !existing.deliveredLate) {
      const result = await deliverLateResult(this.deliveryEnv(), this.lateDeliveries, existing, outcome, detail(existing))
      if (result.ok) this.env.onRequestSettled?.(requestId)
      return result
    }
    if (existing.status === 'posted' || existing.outcome) return alreadySettledOutcome(existing)

    const completedAt = this.env.now(), { finalAnswer, errorMessage } = detail(existing)
    const staged = await this.env.store.updateRequest(requestId, (cur) => ({
      ...cur, status: outcome, outcome, finalAnswer: finalAnswer ?? cur.finalAnswer,
      // 只有仍持有持久化队列项的失败才能安全重投。出队后网络结果可能未知。
      ...(cur.queued?.questionKey ? { undispatchedQuestionKey: cur.queued.questionKey, status: 'posted' as const, postedAt: completedAt } : {}),
      errorMessage: errorMessage ?? cur.errorMessage, completedAt, updatedAt: completedAt
    }))
    if (!staged) return { ok: false, code: 'not_found', message: tr('Unknown request_id: {0}', '请求 ID 无效：{0}', requestId) }
    this.releaseRequest(requestId)
    if (staged.undispatchedQuestionKey) {
      this.env.onRequestSettled?.(requestId)
      this.env.emitSnapshot()
      return { ok: true }
    }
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

  private releaseRequest(requestId: string): void {
    this.clearTimer(requestId)
    this.lazyContexts.delete(requestId)
    this.resumeQueue()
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
