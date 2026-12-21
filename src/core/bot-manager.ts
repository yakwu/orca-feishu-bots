// Multi-bot concurrent runtime manager: owns per-bot WebSocket clients, secrets, CRUD,
// owner pairing management, and delegates incoming/callback execution to RequestEngine.
import { tr } from '../i18n'
import { randomUUID } from 'node:crypto'
import type { CallbackOutcome } from '../bridge/callback-server'
import type { FeishuClient, FeishuIncomingMessage } from '../feishu/types'
import { FeishuWsClient } from '../feishu/ws-client'
import type { AddBotRouteInput, CreateBotInput, RemoveBotRouteInput, UpdateBotInput } from '../protocol'
import {
  DEFAULT_GROUP_REPLY_MODE,
  DEFAULT_SESSION_MODE,
  FEISHU_OPEN_DOMAIN,
  isGroupReplyMode,
  secretKeyForBot,
  type BotConnectionSnapshot,
  type BotCoreFields,
  type BotProfile,
  type BridgeSnapshot,
  type BridgeRequestRecord,
  type ConfigExportResult,
  type ConfigImportResult,
  type ConversationDetail,
  type GlobalSettings,
  type HistoryMaintenanceResult,
  type HistoryPruneRetention,
  type LocalOrcaBot,
  type LocalSessionContext,
  type RegistrationSnapshot,
  type RequestQueryInput,
  type RequestQueryResult,
  type SetupSnapshot,
  type StorageStats,
  type UsageRefreshResult,
  type UsageReportInput,
  type UsageReportResult
} from '../types'
import { buildConfigBackup, parseAndValidateConfigBackup, serializeConfigBackup } from './config-backup'
import { generatePairingCode, normalizeMemberIds } from './guard'
import { discoverLocalOrcaBots } from './orca-bots'
import { repriceUsage } from './pricing'
import { RequestEngine, type IncomingResult } from './request-engine'
import { findSavedWebhookUrlForOrcaBot, isValidBotName, parseExtraBotRoutes, serializeExtraBotRoutes } from './routes'
import { buildBridgeSnapshot, offlineStatus } from './snapshot'
import type { BridgeStore } from './store'
import { buildUsageReport, queryRequests, toRequestSummary } from './usage-rollup'
import type { UsageTracker } from './usage-tracker'
import { createKeyedSerialQueue, createSerialQueue, errText, unrefTimer } from './utils'
import { NeedsYou, type QuestionOptions } from './needs-you'
import type { BotDispatcher } from './webhook'

export type { IncomingResult } from './request-engine'

const IDLE_REGISTRATION: RegistrationSnapshot = { state: 'idle' }
const UNRESOLVED_SETUP: SetupSnapshot = { pluginDir: null, mcpBridgePath: null, pluginDirSource: 'unresolved' }
const invalidTargetBotMessage = () => tr('Enter an Orca Bot name without a leading #, equals signs or line breaks.', '绑定 Orca Bot 名称格式无效（不能为空、不能以 # 开头、不能包含 = 或换行符）')
const STARTUP_USAGE_REFRESH_DELAY_MS = 1_500
const CONVERSATION_MAX_ITEMS = 50
const STALE_FAILED_RETRY_SKIP_MS = 15 * 60_000
const STALE_PENDING_RETRY_SKIP_MS = 30 * 60_000
const PENDING_RECHECK_GRACE_MS = 2 * 60_000

export interface SecretStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}
export type FeishuClientFactory = (bot: BotProfile, appSecret: string) => FeishuClient
export interface BotManagerOptions {
  questions?: QuestionOptions
  attachmentRoot?: string
  store: BridgeStore; secrets: SecretStore; dispatcher: BotDispatcher; getSettings: () => GlobalSettings
  clientFactory?: FeishuClientFactory; discoverLocalOrcaBots?: () => Promise<LocalOrcaBot[]>
  usageTracker?: UsageTracker | null; startupUsageRefreshDelayMs?: number
  getRegistrationSnapshot?: () => RegistrationSnapshot; getSetupSnapshot?: () => SetupSnapshot
  onSnapshotChanged?: (snapshot: BridgeSnapshot) => void; onNotify?: (title: string, body: string) => void
  now?: () => number; log?: (msg: string) => void
}
interface BotRuntime { client: FeishuClient; status: BotConnectionSnapshot }

const normalizeDomain = (raw: string | undefined, fb = FEISHU_OPEN_DOMAIN): string =>
  (raw?.trim() || fb).replace(/\/+$/, '') || fb

const assertValidTargetBot = (name: string, msg = invalidTargetBotMessage()): void => {
  if (!name || name.length > 80 || !isValidBotName(name)) throw new Error(msg)
}

const normalizeOptionalFastWebhookUrl = (raw: string | undefined): string => {
  const clean = raw?.trim() ?? ''
  if (!clean) return ''
  if (/[\r\n]/.test(clean) || clean.length > 2048) throw new Error(tr('Invalid fast route webhook URL', '轻量路由 Webhook URL 格式无效'))
  let parsed: URL
  try { parsed = new URL(clean) } catch { throw new Error(tr('Enter an HTTP or HTTPS URL for the fast route', '轻量路由 Webhook URL 格式无效（必须为 http:// 或 https:// 链接）')) }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || !parsed.host) {
    throw new Error(tr('The fast route requires HTTP or HTTPS', '轻量路由 Webhook URL 协议无效（仅支持 http:// 或 https://）'))
  }
  return clean
}

export class BotManager {
  private readonly store: BridgeStore
  private readonly secrets: SecretStore
  private readonly getSettings: () => GlobalSettings
  private readonly clientFactory: FeishuClientFactory
  private readonly discoverOrcaBotsImpl: () => Promise<LocalOrcaBot[]>
  private readonly usageTracker: UsageTracker | null
  private readonly startupUsageRefreshDelayMs: number
  private readonly getRegistrationSnapshot: () => RegistrationSnapshot
  private readonly getSetupSnapshot: () => SetupSnapshot
  private readonly onSnapshotChanged?: (snapshot: BridgeSnapshot) => void
  private readonly now: () => number
  private readonly log: (msg: string) => void

  private readonly runtimes = new Map<string, BotRuntime>()
  private readonly secretPresence = new Map<string, boolean>()
  private readonly connectGeneration = new Map<string, number>()
  private readonly serializeGuard = createSerialQueue()
  private readonly withBotLifecycleLock = createKeyedSerialQueue()
  private readonly attributingIds = new Set<string>()
  private localOrcaBots: LocalOrcaBot[] = []
  private readonly questions?: NeedsYou
  private readonly engine: RequestEngine
  private disposed = false
  private usageGeneration = 0
  private snapshotTimer: ReturnType<typeof setTimeout> | null = null
  private startupUsageTimer: ReturnType<typeof setTimeout> | null = null
  private lastSnapshotEmitAt = 0
  private readonly snapshotThrottleMs = 40

  constructor(opts: BotManagerOptions) {
    this.store = opts.store; this.secrets = opts.secrets; this.getSettings = opts.getSettings
    this.discoverOrcaBotsImpl = opts.discoverLocalOrcaBots ?? (() => discoverLocalOrcaBots())
    this.usageTracker = opts.usageTracker ?? null
    this.startupUsageRefreshDelayMs = Math.max(0, opts.startupUsageRefreshDelayMs ?? STARTUP_USAGE_REFRESH_DELAY_MS)
    this.getRegistrationSnapshot = opts.getRegistrationSnapshot ?? (() => IDLE_REGISTRATION)
    this.getSetupSnapshot = opts.getSetupSnapshot ?? (() => UNRESOLVED_SETUP)
    this.onSnapshotChanged = opts.onSnapshotChanged; this.now = opts.now ?? Date.now; this.log = opts.log ?? (() => undefined)
    this.clientFactory = opts.clientFactory ?? ((bot, appSecret) => new FeishuWsClient({
      botId: bot.id, appId: bot.appId, appSecret, domain: bot.domain, log: this.log
    }))
    this.engine = new RequestEngine({
      attachmentRoot: opts.attachmentRoot, store: this.store, dispatcher: opts.dispatcher, getSettings: this.getSettings,
      getClient: (id) => this.runtimes.get(id)?.client ?? null,
      updateClientStatus: (id, status) => { const rt = this.runtimes.get(id); if (rt) rt.status = status },
      serializeGuard: (fn) => this.serializeGuard(fn), emitSnapshot: () => this.emitSnapshot(),
      checkDecision: opts.questions ? record => this.questions!.checkDecision(record) : undefined,
      readReplyUsage: record => this.readReplyUsage(record),
      onRequestSettled: (requestId) => {
        const request = this.store.getRequest(requestId)
        if (request?.undispatchedQuestionKey) this.questions?.release(request)
        else this.scheduleUsageAttribution(requestId)
        if (request) this.questions?.poll(request.targetBot)
      },
      onNotify: opts.onNotify, now: this.now, log: this.log
    })
    if (opts.questions) this.questions = new NeedsYou({
      ...opts.questions, store: this.store, log: this.log,
      client: id => this.runtimes.get(id)?.client,
      submit: (...args) => this.engine.submitDecision(...args)
    })
  }

  async initialize(): Promise<void> {
    await this.store.load()
    await this.questions?.start()
    const bots = this.store.listBots()
    await Promise.all(bots.map((bot) => this.refreshSecretPresence(bot.id)))
    await this.engine.reconcileTimers()
    await this.refreshLocalOrcaBots({ emit: false })
    if (this.getSettings().autoConnect) {
      await Promise.allSettled(bots.filter((b) => b.autoConnect && this.secretPresence.get(b.id)).map((b) => this.connectBot(b.id)))
    }
    this.emitSnapshot({ immediate: true })
    if (this.usageTracker && this.isUsageAttributionEnabled()) {
      // Defer background attribution slightly so startup WS connect & panel paint stay responsive.
      this.scheduleStartupUsageRefresh()
    }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    this.questions?.stop()
    this.usageGeneration++
    if (this.snapshotTimer) { clearTimeout(this.snapshotTimer); this.snapshotTimer = null }
    this.cancelStartupUsageTimer()
    for (const id of new Set([...this.runtimes.keys(), ...this.connectGeneration.keys()])) this.bumpBotGeneration(id)
    this.engine.dispose()
    const stops = Array.from(this.runtimes.values()).map((rt) => rt.client.stop().catch(() => undefined))
    this.runtimes.clear()
    await Promise.allSettled(stops)
    await this.store.flush().catch(() => undefined)
  }

  hasActiveTimer = (requestId: string): boolean => this.engine.hasActiveTimer(requestId)
  hasLazyContext = (requestId: string): boolean => this.engine.hasLazyContext(requestId)
  lazyContextCount = (): number => this.engine.lazyContextCount()
  hasRuntime = (botId: string): boolean => this.runtimes.has(botId)
  hasPendingStartupUsageTimer = (): boolean => this.startupUsageTimer !== null

  /** Reacts to runtime `enableUsageAttribution` setting changes by cancelling pending timers and invalidating in-flight scans. */
  syncUsageAttributionSetting(): void {
    this.usageGeneration++
    if (!this.isUsageAttributionEnabled()) {
      this.cancelStartupUsageTimer()
      this.usageTracker?.clearCache()
    }
  }

  private isUsageAttributionEnabled(): boolean {
    return this.getSettings().enableUsageAttribution !== false
  }

  private cancelStartupUsageTimer(): void {
    if (this.startupUsageTimer) {
      clearTimeout(this.startupUsageTimer)
      this.startupUsageTimer = null
    }
  }

  private scheduleStartupUsageRefresh(): void {
    this.cancelStartupUsageTimer()
    if (!this.usageTracker || this.disposed || !this.isUsageAttributionEnabled()) return
    const gen = this.usageGeneration
    this.startupUsageTimer = unrefTimer(setTimeout(() => {
      this.startupUsageTimer = null
      if (this.disposed || !this.isUsageAttributionEnabled() || this.usageGeneration !== gen) return
      void this.refreshUsageInternal({ windowHours: 24, isStartup: true })
        .catch((err) => this.log(`startup usage refresh skipped: ${errText(err)}`))
    }, this.startupUsageRefreshDelayMs))
  }

  async refreshLocalOrcaBots(options?: { emit?: boolean }): Promise<LocalOrcaBot[]> {
    try { this.localOrcaBots = await this.discoverOrcaBotsImpl() }
    catch (err) { this.log(`local Orca bots discovery skipped: ${errText(err)}`) }
    if (options?.emit !== false) this.emitSnapshot({ immediate: true })
    return [...this.localOrcaBots]
  }

  private requireBot(botId: string): BotProfile {
    const bot = this.store.getBot(botId)
    if (!bot) throw new Error(tr('Bot not found: {0}', '机器人不存在: {0}', botId))
    return bot
  }

  private async refreshSecretPresence(botId: string): Promise<string | undefined> {
    const secret = (await this.secrets.get(secretKeyForBot(botId)))?.trim() || undefined
    this.secretPresence.set(botId, Boolean(secret))
    return secret
  }

  private resolveSavedWebhook(reuseName: string, required: boolean): string {
    const clean = reuseName.trim()
    if (!clean) return ''
    const saved = findSavedWebhookUrlForOrcaBot(this.store.listBots(), clean)
    if (!saved && required) throw new Error(tr('No webhook saved for “{0}”. Enter a URL manually.', '未找到「{0}」已保存的 Webhook URL，请手动填写', clean))
    return saved ?? ''
  }

  private makeProfile = (fields: BotCoreFields, now: number, existing?: BotProfile): BotProfile => ({
    id: existing?.id ?? `bot_${randomUUID().slice(0, 8)}`, ...fields, createdAt: existing?.createdAt ?? now, updatedAt: now
  })

  async createBot(input: CreateBotInput, options?: { deferConnect?: boolean }): Promise<BotProfile> {
    await this.store.load()
    const name = input.name.trim(), appId = input.appId.trim(), appSecret = input.appSecret.trim()
    const targetBot = input.targetBot.trim() || name || 'MyBot'
    if (!name) throw new Error(tr('Enter a bot name', '机器人名称不能为空'))
    if (!appId) throw new Error(tr('Enter the Feishu App ID', 'Feishu App ID 不能为空'))
    if (!appSecret) throw new Error(tr('Enter the Feishu App Secret', 'Feishu App Secret 不能为空'))
    assertValidTargetBot(targetBot)

    const fastWebhookUrl = normalizeOptionalFastWebhookUrl(input.fastWebhookUrl)
    const profile = this.makeProfile({
      name, appId, domain: normalizeDomain(input.domain), targetBot,
      webhookUrl: input.webhookUrl?.trim() || this.resolveSavedWebhook(input.reuseWebhookFromBot ?? '', false),
      ...(fastWebhookUrl ? { fastWebhookUrl } : {}),
      botRoutes: input.botRoutes?.trim() ?? '', allowedChatIds: input.allowedChatIds?.trim() ?? '',
      groupTriggerPolicy: input.groupTriggerPolicy ?? 'owner-only',
      allowedMemberOpenIds: normalizeMemberIds(input.allowedMemberOpenIds),
      allowGroupPrefixWithoutMention: Boolean(input.allowGroupPrefixWithoutMention),
      groupReplyMode: isGroupReplyMode(input.groupReplyMode) ? input.groupReplyMode : DEFAULT_GROUP_REPLY_MODE,
      sessionMode: input.sessionMode === 'new' ? 'new' : DEFAULT_SESSION_MODE,
      autoConnect: input.autoConnect !== false
    }, this.now())

    await this.secrets.set(secretKeyForBot(profile.id), appSecret)
    this.secretPresence.set(profile.id, true)
    await this.store.saveBot(profile)
    if (input.copyOwnerFromBotId) {
      await this.copyOwnerFromBot(input.copyOwnerFromBotId, profile.id).catch((err) => this.log(`copyOwnerFromBot skipped for ${profile.id}: ${errText(err)}`))
    }
    if (!options?.deferConnect && profile.autoConnect && this.getSettings().autoConnect) await this.connectBot(profile.id)
    this.emitSnapshot({ immediate: true })
    return profile
  }

  async updateBot(input: UpdateBotInput, options?: { deferConnect?: boolean }): Promise<BotProfile> {
    if (input.appId !== undefined || input.domain !== undefined || Boolean(input.appSecret?.trim()) || Boolean(options?.deferConnect) || input.autoConnect === false) {
      this.bumpBotGeneration(input.botId)
    }
    return this.withBotLifecycleLock(input.botId, async () => {
      const entryGen = this.connectGeneration.get(input.botId) ?? 0
      await this.store.load()
      const existing = this.requireBot(input.botId)
      const nextAppId = input.appId !== undefined ? input.appId.trim() : existing.appId
      const nextDomain = input.domain !== undefined ? normalizeDomain(input.domain) : existing.domain
      const nextSecret = input.appSecret?.trim()
      const credsChanged = nextAppId !== existing.appId || nextDomain !== existing.domain || Boolean(nextSecret)
      const nextWebhookUrl =
        input.webhookUrl !== undefined ? input.webhookUrl.trim()
          : input.reuseWebhookFromBot?.trim() ? this.resolveSavedWebhook(input.reuseWebhookFromBot, true)
            : existing.webhookUrl
      let nextTargetBot = existing.targetBot
      if (input.targetBot !== undefined && input.targetBot.trim()) {
        nextTargetBot = input.targetBot.trim()
        assertValidTargetBot(nextTargetBot)
      }

      const nextFastWebhookUrl =
        input.fastWebhookUrl !== undefined
          ? normalizeOptionalFastWebhookUrl(input.fastWebhookUrl)
          : existing.fastWebhookUrl
      const nextSessionMode =
        input.sessionMode === 'chat' || input.sessionMode === 'new'
          ? input.sessionMode
          : existing.sessionMode ?? DEFAULT_SESSION_MODE

      const updated = this.makeProfile({
        name: input.name !== undefined ? input.name.trim() || existing.name : existing.name,
        appId: nextAppId || existing.appId, domain: nextDomain, targetBot: nextTargetBot, webhookUrl: nextWebhookUrl,
        ...(nextFastWebhookUrl ? { fastWebhookUrl: nextFastWebhookUrl } : {}),
        botRoutes: input.botRoutes !== undefined ? input.botRoutes.trim() : existing.botRoutes,
        allowedChatIds: input.allowedChatIds !== undefined ? input.allowedChatIds.trim() : existing.allowedChatIds,
        groupTriggerPolicy: input.groupTriggerPolicy ?? existing.groupTriggerPolicy ?? 'owner-only',
        allowedMemberOpenIds: normalizeMemberIds(input.allowedMemberOpenIds ?? existing.allowedMemberOpenIds),
        allowGroupPrefixWithoutMention: input.allowGroupPrefixWithoutMention ?? existing.allowGroupPrefixWithoutMention,
        groupReplyMode: isGroupReplyMode(input.groupReplyMode) ? input.groupReplyMode : existing.groupReplyMode,
        sessionMode: nextSessionMode,
        autoConnect: input.autoConnect ?? existing.autoConnect
      }, this.now(), existing)

      if (nextSecret) { await this.secrets.set(secretKeyForBot(updated.id), nextSecret); this.secretPresence.set(updated.id, true) }
      await this.store.saveBot(updated)
      if (nextAppId !== existing.appId || nextDomain !== existing.domain) {
        await this.serializeGuard(() => this.store.saveOwnerState(updated.id, {}))
      }

      const superseded = this.disposed || (this.connectGeneration.get(updated.id) ?? 0) !== entryGen
      if (options?.deferConnect) {
        if (credsChanged && this.runtimes.has(updated.id)) await this.disconnectBotInternal(updated.id, false)
      } else if (!superseded && ((credsChanged && this.runtimes.has(updated.id)) || (updated.autoConnect && !this.runtimes.has(updated.id) && this.secretPresence.get(updated.id)))) {
        await this.connectBotInternal(updated.id, this.bumpBotGeneration(updated.id))
      }
      this.emitSnapshot({ immediate: true })
      return updated
    })
  }

  async addBotRoute(input: AddBotRouteInput): Promise<BotProfile> {
    await this.store.load()
    const existing = this.requireBot(input.botId), routeName = input.routeName.trim()
    assertValidTargetBot(routeName, tr('Invalid Orca Bot name for the secondary route', '次要路由的 Orca Bot 名称格式无效'))
    if (routeName.toLowerCase() === existing.targetBot.trim().toLowerCase()) {
      throw new Error(tr('“{0}” is already the primary bot. Choose a different secondary bot.', '「{0}」已是当前机器人的默认主 Bot，无需重复添加为次要路由', routeName))
    }
    const explicitUrl = input.webhookUrl?.trim() ?? ''
    if (explicitUrl && /[\r\n]/.test(explicitUrl)) throw new Error(tr('Remove line breaks from the webhook URL', 'Webhook URL 不能包含换行符'))
    const resolvedUrl = explicitUrl || (input.reuseWebhookFromBot?.trim() ? this.resolveSavedWebhook(input.reuseWebhookFromBot, true) : (() => { throw new Error(tr('Enter the secondary webhook URL', '请填写次要路由的 Webhook URL')) })())
    const nextRoutes = parseExtraBotRoutes(existing.botRoutes).filter((r) => r.name.toLowerCase() !== routeName.toLowerCase())
    nextRoutes.push({ name: routeName, webhookUrl: resolvedUrl })
    const updated: BotProfile = { ...existing, botRoutes: serializeExtraBotRoutes(nextRoutes), updatedAt: this.now() }
    await this.store.saveBot(updated)
    this.emitSnapshot({ immediate: true })
    return updated
  }

  async removeBotRoute(input: RemoveBotRouteInput): Promise<BotProfile> {
    await this.store.load()
    const existing = this.requireBot(input.botId)
    const cur = parseExtraBotRoutes(existing.botRoutes)
    const next = cur.filter((r) => r.name.toLowerCase() !== input.routeName.trim().toLowerCase())
    if (next.length === cur.length) return existing
    const updated: BotProfile = { ...existing, botRoutes: serializeExtraBotRoutes(next), updatedAt: this.now() }
    await this.store.saveBot(updated)
    this.emitSnapshot({ immediate: true })
    return updated
  }

  async deleteBot(botId: string): Promise<void> {
    this.bumpBotGeneration(botId)
    await this.withBotLifecycleLock(botId, async () => {
      await this.store.load()
      await this.disconnectBotInternal(botId, false)
      await this.secrets.delete(secretKeyForBot(botId)).catch(() => undefined)
      this.secretPresence.delete(botId)
      await this.store.deleteBot(botId)
      this.emitSnapshot({ immediate: true })
    })
  }

  async connectBot(botId: string): Promise<void> {
    const gen = this.bumpBotGeneration(botId)
    await this.withBotLifecycleLock(botId, () => this.connectBotInternal(botId, gen))
  }

  private async connectBotInternal(botId: string, gen: number): Promise<void> {
    await this.store.load()
    if (this.disposed || this.connectGeneration.get(botId) !== gen) return
    const bot = this.requireBot(botId)
    const secret = await this.refreshSecretPresence(bot.id)
    if (this.isStaleConnect(bot.id, gen)) return
    if (!secret || !bot.appId) return this.disconnectBotInternal(bot.id, true)
    await this.disconnectBotInternal(bot.id, false)
    if (this.isStaleConnect(bot.id, gen)) return

    const client = this.clientFactory(bot, secret)
    const runtime: BotRuntime = { client, status: client.getStatus() }
    this.runtimes.set(bot.id, runtime)
    const cleanup = async () => {
      if (this.runtimes.get(bot.id)?.client === client) this.runtimes.delete(bot.id)
      await client.stop().catch(() => undefined)
    }
    let wasConnected = false
    try {
      await client.start(
        (msg) => this.engine.acceptIncomingMessage(bot.id, msg),
        (status) => {
          if (this.runtimes.get(bot.id)?.client !== client) return
          runtime.status = status
          this.emitSnapshot()
          if (status.state === 'connected' && !wasConnected) {
            wasConnected = true
            this.engine.resumeQueue()
            this.questions?.poll()
            void this.engine.flushPendingDeliveries(bot.id).catch((err) => this.log(`flushPendingDeliveries(${bot.id}) error: ${errText(err)}`))
          } else if (status.state !== 'connected') wasConnected = false
        },
        async action => {
          if (this.runtimes.get(bot.id)?.client === client && action.appId === bot.appId) {
            await this.engine.handleStop(bot.id, action)
          }
        },
        this.questions && (action => this.questions!.click(bot.id, action))
      )
    } catch (err) { await cleanup(); throw err }
    if (this.isStaleConnect(bot.id, gen)) return cleanup()
    runtime.status = client.getStatus()
    this.emitSnapshot({ immediate: true })
  }

  async disconnectBot(botId: string, emit = true): Promise<void> {
    this.bumpBotGeneration(botId)
    await this.withBotLifecycleLock(botId, () => this.disconnectBotInternal(botId, emit))
  }

  private async disconnectBotInternal(botId: string, emit: boolean): Promise<void> {
    const rt = this.runtimes.get(botId)
    this.runtimes.delete(botId)
    if (rt) await rt.client.stop().catch(() => undefined)
    if (emit) this.emitSnapshot({ immediate: true })
  }

  private bumpBotGeneration(botId: string): number {
    const next = (this.connectGeneration.get(botId) ?? 0) + 1
    this.connectGeneration.set(botId, next)
    return next
  }

  private isStaleConnect = (botId: string, gen: number): boolean =>
    this.disposed || this.connectGeneration.get(botId) !== gen || !this.store.getBot(botId)

  async reconnectAll(botId?: string): Promise<void> {
    await this.store.load()
    if (botId) {
      const bot = this.requireBot(botId)
      if (!(await this.refreshSecretPresence(bot.id))) throw new Error(tr('Click Edit and enter the App Secret before connecting', '该机器人尚未补填 App Secret，请先点击「编辑」补填后再连接'))
      return this.connectBot(botId)
    }
    await Promise.allSettled(this.store.listBots().map(async (b) => { if (await this.refreshSecretPresence(b.id)) await this.connectBot(b.id) }))
    this.emitSnapshot({ immediate: true })
  }

  async exportConfig(): Promise<ConfigExportResult> {
    await this.store.load()
    const backup = buildConfigBackup(this.store.listBots(), (id) => this.store.getOwnerState(id), this.now())
    return { backup, json: serializeConfigBackup(backup) }
  }

  async importConfig(rawJson: string): Promise<ConfigImportResult> {
    const validated = parseAndValidateConfigBackup(rawJson)
    await this.store.load()
    const byAppId = new Map<string, BotProfile>()
    for (const b of this.store.listBots()) if (b.appId.trim() && !byAppId.has(b.appId.trim())) byAppId.set(b.appId.trim(), b)

    let added = 0, updated = 0, needsAppSecret = 0
    const now = this.now()
    for (const { owner, ...fields } of validated.bots) {
      const existing = byAppId.get(fields.appId)
      const domainChanged = Boolean(existing && existing.domain !== fields.domain)
      const profile = this.makeProfile(fields, now, existing)
      if (!existing) this.secretPresence.set(profile.id, false)
      await this.store.saveBot(profile)
      if (owner || domainChanged) await this.serializeGuard(() => this.store.saveOwnerState(profile.id, owner ?? {}))

      if (existing) {
        const hasSecret = Boolean(await this.refreshSecretPresence(existing.id))
        if (!hasSecret) { needsAppSecret++; await this.disconnectBot(existing.id, false) }
        else if (!profile.autoConnect) await this.disconnectBot(existing.id, false)
        else if ((domainChanged && this.runtimes.has(existing.id)) || (profile.autoConnect && this.getSettings().autoConnect && !this.runtimes.has(existing.id))) {
          await this.connectBot(existing.id)
        }
        updated++
      } else {
        byAppId.set(profile.appId, profile); added++; needsAppSecret++
      }
    }
    const snapshot = this.getSnapshot()
    this.onSnapshotChanged?.(snapshot)
    return { added, updated, needsAppSecret, totalImported: validated.bots.length, snapshot }
  }

  async refreshBotInfo(botId: string): Promise<void> {
    const rt = this.runtimes.get(botId)
    if (!rt) throw new Error(tr('Bot disconnected', '机器人未连接'))
    await rt.client.refreshBotInfo({ force: true })
    rt.status = rt.client.getStatus()
    this.emitSnapshot({ immediate: true })
  }

  async createPairingCode(botId: string): Promise<{ code: string; expiresAt: number }> {
    const pendingCode = await this.serializeGuard(async () => {
      await this.store.load(); this.requireBot(botId)
      const code = generatePairingCode(this.now())
      await this.store.saveOwnerState(botId, { ...this.store.getOwnerState(botId), pendingCode: code })
      return code
    })
    this.emitSnapshot({ immediate: true })
    return { code: pendingCode.code, expiresAt: pendingCode.expiresAt }
  }

  async revokeOwnerPairing(botId: string): Promise<void> {
    await this.serializeGuard(async () => { await this.store.load(); this.requireBot(botId); await this.store.saveOwnerState(botId, {}) })
    this.emitSnapshot({ immediate: true })
  }

  async prebindOwner(botId: string, appId: string, openId: string | undefined, copyOwnerFromBotId?: string): Promise<void> {
    await this.store.load()
    await this.serializeGuard(async () => {
      const target = this.store.getBot(botId), src = copyOwnerFromBotId ? this.store.getBot(copyOwnerFromBotId) : undefined
      const srcOwner = src && target && src.domain === target.domain ? this.store.getOwnerState(copyOwnerFromBotId!) : undefined
      const validSrc = srcOwner?.ownerOpenId && srcOwner.ownerUnionId ? srcOwner : undefined
      await this.store.saveOwnerState(botId, openId || validSrc ? {
        ...(openId ? { expectedOwnerOpenId: openId } : {}),
        ...(validSrc?.ownerUnionId ? { expectedOwnerUnionId: validSrc.ownerUnionId } : {}),
        ...(validSrc?.ownerName ? { ownerName: validSrc.ownerName } : {}),
        ...(!openId && validSrc && copyOwnerFromBotId ? { copiedFromBotId: copyOwnerFromBotId } : {}),
        expectedOwnerAppId: appId, expectedOwnerSetAt: this.now()
      } : {})
    })
    this.emitSnapshot({ immediate: true })
  }

  async copyOwnerFromBot(fromBotId: string, toBotId: string): Promise<void> {
    await this.store.load()
    await this.serializeGuard(async () => {
      if (fromBotId === toBotId) throw new Error(tr('Choose another bot to copy the owner from', '不能从当前机器人自身复用 Owner'))
      const fromBot = this.store.getBot(fromBotId), toBot = this.store.getBot(toBotId)
      if (!fromBot || !toBot) throw new Error(tr('Bot not found', '指定的机器人不存在'))
      if (fromBot.domain !== toBot.domain) throw new Error(tr('Owners cannot be shared between Feishu and Lark', '跨区域（Feishu / Lark）机器人不能复用 Owner 身份'))
      const src = this.store.getOwnerState(fromBotId)
      if (!src.ownerOpenId) throw new Error(tr('Pair the source bot first', '源机器人尚未完成 Owner 认主'))
      if (!src.ownerUnionId) throw new Error(tr('Send a DM to {0} to sync its union_id, then try again.', '源机器人（{0}）尚未同步 union_id，请先私聊源机器人一条消息后再复用。', fromBot.name))
      await this.store.saveOwnerState(toBotId, {
        expectedOwnerUnionId: src.ownerUnionId, ...(src.ownerName ? { ownerName: src.ownerName } : {}),
        expectedOwnerAppId: toBot.appId, expectedOwnerSetAt: this.now(), copiedFromBotId: fromBotId
      })
    })
    this.emitSnapshot({ immediate: true })
  }

  async updateOwnerName(botId: string, ownerName: string): Promise<void> {
    await this.store.load()
    const clean = ownerName.trim().slice(0, 40)
    await this.serializeGuard(async () => {
      this.requireBot(botId)
      await this.store.saveOwnerState(botId, { ...this.store.getOwnerState(botId), ownerName: clean || undefined })
    })
    this.emitSnapshot({ immediate: true })
  }

  handleIncomingMessage = async (botId: string, msg: FeishuIncomingMessage): Promise<IncomingResult> =>
    (await this.engine.acceptIncomingMessage(botId, msg)).completion
  handleBotProgress = (i: { requestId: string; text: string; stage?: string }) => this.engine.handleBotProgress(i)
  handleBotComplete = (i: Parameters<RequestEngine['handleBotComplete']>[0]) =>
    this.engine.handleBotComplete(i)
  handleBotFail = (i: { requestId: string; error: string }) => this.engine.handleBotFail(i)
  handleBotNotify = (i: Parameters<RequestEngine['handleBotNotify']>[0]) => this.engine.handleBotNotify(i)
  handleBotContext = (i: { requestId: string }) => this.engine.handleBotContext(i)
  resumeQueue = () => this.engine.resumeQueue()
  sweepTimeouts = (nowOverride?: number) => this.engine.sweepTimeouts(nowOverride)
  flushPendingDeliveries = (targetBotId?: string) => this.engine.flushPendingDeliveries(targetBotId)

  // --- Request Query, Usage Attribution & History Maintenance ---

  private async readReplyUsage(record: BridgeRequestRecord) {
    const enabled = () => !this.disposed && this.isUsageAttributionEnabled()
    if (!enabled() || !this.usageTracker || typeof this.usageTracker.readReplyUsage !== 'function' || record.stopped || record.kind === 'notify') return undefined
    const generation = this.usageGeneration
    // A missing, locked or slow transcript must never prevent delivery.
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      const usage = await Promise.race([
        this.usageTracker.readReplyUsage(record).catch(() => undefined),
        new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 750) })
      ])
      return enabled() && generation === this.usageGeneration ? usage ?? null : undefined
    } finally { clearTimeout(timer) }
  }

  private scheduleUsageAttribution(requestId: string): void {
    if (!this.usageTracker || this.disposed || !this.isUsageAttributionEnabled() || this.attributingIds.has(requestId)) return
    this.attributingIds.add(requestId)
    void this.attributeSingleRequest(requestId)
      .catch((err) => this.log(`usage attribution skipped for ${requestId}: ${errText(err)}`))
      .finally(() => { this.attributingIds.delete(requestId) })
  }

  private async attributeSingleRequest(requestId: string, opts?: { skipFallbackScan?: boolean }): Promise<boolean> {
    if (!this.usageTracker || this.disposed || !this.isUsageAttributionEnabled()) return false
    const gen = this.usageGeneration
    const rec = this.store.getRequest(requestId)
    if (!rec || rec.kind === 'notify') return false
    const nextUsage = await this.usageTracker.attributeRequest({
      requestId: rec.requestId,
      targetBot: rec.targetBot,
      createdAt: rec.createdAt,
      completedAt: rec.completedAt,
      postedAt: rec.postedAt,
      status: rec.status,
      previousAttributedAt: rec.usage?.attributedAt,
      skipFallbackScan: opts?.skipFallbackScan
    })
    if (this.disposed || !this.isUsageAttributionEnabled() || this.usageGeneration !== gen) return false
    const latestPrev = this.store.getRequest(requestId)?.usage ?? rec.usage
    // Guard against regressing already-attributed non-zero usage back to pending/zero (e.g. log rotation/lock).
    if (latestPrev && latestPrev.total.total > 0 && (nextUsage.status === 'pending' || nextUsage.total.total === 0)) {
      return false
    }
    const changed =
      !latestPrev ||
      latestPrev.total.total !== nextUsage.total.total ||
      latestPrev.downstream.total !== nextUsage.downstream.total ||
      latestPrev.costUsd !== nextUsage.costUsd ||
      latestPrev.status !== nextUsage.status ||
      (latestPrev.unattributedCount ?? 0) !== (nextUsage.unattributedCount ?? 0)
    if (!changed && nextUsage.status === 'pending') return false
    let applied = false
    await this.store.updateRequest(requestId, (cur) => {
      const existing = cur.usage
      if (existing && existing.total.total > 0 && (nextUsage.status === 'pending' || nextUsage.total.total === 0)) {
        return cur
      }
      applied = true
      return { ...cur, usage: nextUsage }
    })
    if (!applied) return false
    if (changed) this.emitSnapshot()
    return changed
  }

  async queryRequests(input?: RequestQueryInput): Promise<RequestQueryResult> {
    await this.store.load()
    return queryRequests(this.store.listAllRequests(), this.store.listBots(), input, this.now())
  }

  async getConversation(requestId: string): Promise<ConversationDetail> {
    await this.store.load()
    const rec = this.store.getRequest(requestId)
    if (!rec) throw new Error(tr('Request not found: {0}', '请求记录不存在: {0}', requestId))
    const botNameById = new Map(this.store.listBots().map((b) => [b.id, b.name]))
    const all = this.store.listAllRequests()
    const rootId = rec.rootRequestId ?? rec.requestId
    const relayHops = all.filter((r) => (r.rootRequestId ?? r.requestId) === rootId)
    return {
      conversationKey: rec.conversationKey,
      items: all
        .filter((r) => r.conversationKey === rec.conversationKey)
        .slice(-CONVERSATION_MAX_ITEMS)
        .map((r) => toRequestSummary(r, botNameById, { includeFullText: true })),
      relayHops: relayHops.length > 1 ? relayHops.map((r) => toRequestSummary(r, botNameById)) : []
    }
  }

  async getLocalContext(requestId: string): Promise<LocalSessionContext> {
    if (!this.usageTracker || !this.isUsageAttributionEnabled()) {
      return { source: 'none', messages: [], reason: tr('Usage attribution is off. Local sessions are unavailable.', '本地用量归因已关闭，未读取本地会话') }
    }
    await this.store.load()
    const sessionId = this.store.getRequest(requestId)?.usage?.nodes?.find((n) => n.role === 'primary')?.sessionId
    if (!sessionId) return { source: 'none', messages: [], reason: tr('Orca session not found. Try Recalculate.', '尚未定位到对应的 Orca 会话，可先点「补算」') }
    return this.usageTracker.readSessionContext(sessionId, requestId)
  }

  async getUsageReport(input?: UsageReportInput): Promise<UsageReportResult> {
    await this.store.load()
    return buildUsageReport(
      this.store.listUsageRollup(),
      this.store.listBots(),
      this.store.getStorageStats(),
      input,
      this.now()
    )
  }

  async refreshUsage(input?: { windowHours?: number }): Promise<UsageRefreshResult> {
    return this.refreshUsageInternal({ windowHours: input?.windowHours, isStartup: false })
  }

  private async refreshUsageInternal(input: { windowHours?: number; isStartup: boolean }): Promise<UsageRefreshResult> {
    await this.store.load()
    const enabled = this.isUsageAttributionEnabled()
    const windowHours = Math.max(1, Math.min(168, input.windowHours ?? 24))
    const now = this.now()
    const cutoff = now - windowHours * 3_600_000
    let scanned = 0
    let updated = 0

    // Pure re-pricing against the current table (no disk scan): picks up models priced since attribution.
    for (const r of this.store.listAllRequests()) {
      if (!r.usage || !repriceUsage(r.usage)) continue
      await this.store.updateRequest(r.requestId, (cur) => (cur.usage ? { ...cur, usage: repriceUsage(cur.usage) ?? cur.usage } : cur))
      scanned++
      updated++
    }

    if (this.usageTracker && enabled) {
      this.usageTracker.clearCache()
      const candidates = this.store.listAllRequests().filter((r) => {
        if (r.kind === 'notify' || r.createdAt < cutoff) return false
        const settledAt = r.postedAt ?? r.completedAt ?? r.updatedAt ?? r.createdAt
        const ageSinceSettled = now - settledAt
        const isFailed = r.status === 'failed' || r.status === 'timeout'
        const isEmptyPending = r.usage?.status === 'pending' && r.usage.total.total === 0

        if (input.isStartup) {
          // On startup, skip stale failed/timeout or already-checked unpersisted requests to avoid repeated fallback scans.
          if (isFailed && ageSinceSettled >= STALE_FAILED_RETRY_SKIP_MS && (!r.usage || isEmptyPending)) return false
          if (
            isEmptyPending &&
            (ageSinceSettled >= STALE_PENDING_RETRY_SKIP_MS || r.usage!.attributedAt >= settledAt + PENDING_RECHECK_GRACE_MS)
          ) {
            return false
          }
        }

        if (!r.usage) return true
        if (r.usage.status !== 'final') return true
        if ((r.usage.nodes?.length ?? 0) > 1 || r.usage.downstream.total > 0 || (r.usage.unattributedCount ?? 0) > 0) return true
        return false
      })
      scanned += candidates.length
      const results = await Promise.allSettled(
        candidates.map((c) => {
          const settledAt = c.postedAt ?? c.completedAt ?? c.updatedAt ?? c.createdAt
          const isFailed = c.status === 'failed' || c.status === 'timeout'
          const skipFallbackScan = input.isStartup && isFailed && now - settledAt >= STALE_FAILED_RETRY_SKIP_MS
          return this.attributeSingleRequest(c.requestId, { skipFallbackScan })
        })
      )
      for (const r of results) {
        if (r.status === 'fulfilled' && r.value) updated++
      }
      if (updated > 0) await this.store.flush()
    }

    const snapshot = this.getSnapshot()
    if (updated > 0) this.onSnapshotChanged?.(snapshot)
    const report = await this.getUsageReport()
    return { updated, scanned, ...(enabled ? {} : { disabled: true }), report, snapshot }
  }

  async getStorageStats(): Promise<StorageStats> {
    await this.store.load()
    return this.store.getStorageStats()
  }

  async compactHistory(): Promise<HistoryMaintenanceResult> {
    await this.store.load()
    const res = await this.store.compactHistory()
    const snapshot = this.getSnapshot()
    this.onSnapshotChanged?.(snapshot)
    return { ...res, snapshot }
  }

  async pruneHistory(retention: HistoryPruneRetention): Promise<HistoryMaintenanceResult> {
    await this.store.load()
    const res = await this.store.pruneHistory(retention, this.now())
    const snapshot = this.getSnapshot()
    this.onSnapshotChanged?.(snapshot)
    return { ...res, snapshot }
  }

  async clearHistoryAndStats(): Promise<HistoryMaintenanceResult> {
    await this.store.load()
    const res = await this.store.clearHistoryAndStats()
    const snapshot = this.getSnapshot()
    this.onSnapshotChanged?.(snapshot)
    return { ...res, snapshot }
  }

  getSnapshot(): BridgeSnapshot {
    return buildBridgeSnapshot({
      store: this.store, bots: this.store.listBots(), localOrcaBots: this.localOrcaBots,
      getConnectionStatus: (bot) => this.runtimes.get(bot.id)?.status ?? offlineStatus(bot.updatedAt),
      hasAppSecret: (id) => Boolean(this.secretPresence.get(id)), settings: this.getSettings(),
      registration: this.getRegistrationSnapshot(), setup: this.getSetupSnapshot()
    })
  }

  emitSnapshot(options?: { immediate?: boolean }): void {
    if (!this.onSnapshotChanged || this.disposed) return
    if (options?.immediate) {
      if (this.snapshotTimer) { clearTimeout(this.snapshotTimer); this.snapshotTimer = null }
      this.lastSnapshotEmitAt = Date.now()
      this.onSnapshotChanged(this.getSnapshot())
      return
    }
    const elapsed = Date.now() - this.lastSnapshotEmitAt
    if (elapsed >= this.snapshotThrottleMs && !this.snapshotTimer) {
      this.lastSnapshotEmitAt = Date.now()
      this.onSnapshotChanged(this.getSnapshot())
      return
    }
    if (!this.snapshotTimer) {
      this.snapshotTimer = unrefTimer(setTimeout(() => {
        this.snapshotTimer = null
        if (this.disposed || !this.onSnapshotChanged) return
        this.lastSnapshotEmitAt = Date.now()
        this.onSnapshotChanged(this.getSnapshot())
      }, Math.max(1, this.snapshotThrottleMs - elapsed)))
    }
  }
}
