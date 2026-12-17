// Thin trusted-worker assembly layer for Orca Feishu Bots (`feishu-bots`).
import { isLanguage, isLanguagePreference, languagePreference, localeLanguage, resolveLanguage, type Language, setLanguage, tr } from './i18n'
import { systemLanguage } from './system-language'
import type { Disposable, OrcaWorkerApi } from 'orca/worker'
import { defaultRuntimeDescriptorPath, LocalCallbackServer } from './bridge/callback-server'
import { BotManager, type FeishuClientFactory } from './core/bot-manager'
import { PanelDraftStore } from './core/draft-store'
import { createUpdater } from './core/plugin-update'
import { findBotHomeWorkspace } from './core/orca-bots'
import {
  currentModuleUrl,
  defaultStableMcpBridgePath,
  resolvePluginDir,
  syncStableMcpBridge,
  UNRESOLVED_PLUGIN_DIR,
  type PluginDirInfo
} from './core/setup-guide'
import { localItems } from './core/needs-you'
import { BoundedCollection, BridgeStore, toStrictJson, type KeyValueStorage } from './core/store'
import { UsageTracker } from './core/usage-tracker'
import { createSerialQueue, errText, unrefTimer } from './core/utils'
import { OrcaWebhookDispatcher, type BotDispatcher } from './core/webhook'
import { AppRegistrationClient, AppRegistrationError, buildMinimalAddons, openBaseForBrand } from './feishu/registration'
import './protocol'
import type { StartRegistrationInput } from './protocol'
import {
  DEFAULT_GLOBAL_SETTINGS,
  DEFAULT_GROUP_RELAY_MAX_ROUNDS,
  HARD_MAX_GROUP_RELAY_ROUNDS,
  MIN_GROUP_RELAY_MAX_ROUNDS,
  type BridgeSnapshot,
  type GlobalSettings,
  type LocalOrcaBot,
  type RegistrationSnapshot
} from './types'

export interface WorkerTestOverrides {
  clientFactory?: FeishuClientFactory; dispatcher?: BotDispatcher; registrationClient?: AppRegistrationClient
  discoverLocalOrcaBots?: () => Promise<LocalOrcaBot[]>; usageTracker?: UsageTracker | null
  systemLanguage?: () => Promise<Language>
  startupUsageRefreshDelayMs?: number
  runtimeFilePath?: string | null; mcpBridgeTargetPath?: string | null; now?: () => number
}

const HOST_LANGUAGE_KEY = 'orcaHostLanguage'
const TIMEOUT_SWEEP_INTERVAL_MS = 60_000
let activeDispose: (() => Promise<void>) | null = null
let testOverrides: WorkerTestOverrides | null = null
export const setWorkerTestOverrides = (overrides: WorkerTestOverrides | null): void => { testOverrides = overrides }

export function parseGlobalSettings(raw: Record<string, unknown>, fallback?: Language): GlobalSettings {
  const clamp = (v: unknown, lo: number, hi: number, fb: number, round = false): number =>
    typeof v === 'number' && Number.isFinite(v) && (round || Number.isInteger(v)) ? Math.max(lo, Math.min(hi, round ? Math.round(v) : v)) : fb
  return {
    language: languagePreference(raw.language),
    effectiveLanguage: resolveLanguage(raw.language, fallback),
    callbackPort: clamp(raw.callbackPort, 0, 65535, DEFAULT_GLOBAL_SETTINGS.callbackPort),
    maxConcurrentPerBot: clamp(raw.maxConcurrentPerBot, 1, 16, 3, true),
    requestTimeoutSec: clamp(raw.requestTimeoutSec, 5, 3600, DEFAULT_GLOBAL_SETTINGS.requestTimeoutSec, true),
    autoConnect: typeof raw.autoConnect === 'boolean' ? raw.autoConnect : DEFAULT_GLOBAL_SETTINGS.autoConnect,
    enableUsageAttribution:
      typeof raw.enableUsageAttribution === 'boolean'
        ? raw.enableUsageAttribution
        : DEFAULT_GLOBAL_SETTINGS.enableUsageAttribution,
    enableGroupRelay:
      typeof raw.enableGroupRelay === 'boolean'
        ? raw.enableGroupRelay
        : DEFAULT_GLOBAL_SETTINGS.enableGroupRelay,
    groupRelayMaxRounds: clamp(
      raw.groupRelayMaxRounds,
      MIN_GROUP_RELAY_MAX_ROUNDS,
      HARD_MAX_GROUP_RELAY_ROUNDS,
      DEFAULT_GROUP_RELAY_MAX_ROUNDS,
      true
    )
  }
}

const resolveRuntimeFilePath = (): string | null => {
  if (testOverrides && 'runtimeFilePath' in testOverrides) return testOverrides.runtimeFilePath ?? null
  const env = process.env.ORCA_FEISHU_BOTS_RUNTIME
  return env === 'none' ? null : env?.trim() || defaultRuntimeDescriptorPath()
}

const resolveMcpBridgeTargetPath = (): string | null => {
  if (testOverrides && 'mcpBridgeTargetPath' in testOverrides) return testOverrides.mcpBridgeTargetPath ?? null
  if (testOverrides && 'runtimeFilePath' in testOverrides && testOverrides.runtimeFilePath === null) return null
  const env = process.env.ORCA_FEISHU_BOTS_MCP_BRIDGE
  if (env === 'none') return null
  if (env?.trim()) return env.trim()
  if (process.env.ORCA_FEISHU_BOTS_RUNTIME === 'none') return null
  return defaultStableMcpBridgePath()
}

export default async function activate(orca: OrcaWorkerApi): Promise<void> {
  if (activeDispose) { await activeDispose().catch(() => undefined); activeDispose = null }

  // Orca validates panel answers and storage writes with zod `z.json()` over advanced-serialization IPC,
  // so an object holding `undefined` fails the call. Every panel-bound and storage-bound value crosses JSON sanitization.
  const jsonSafe = <T>(v: T): T => (v === undefined ? v : JSON.parse(JSON.stringify(v)))
  const panels = {
    handle: ((name: string, fn: (...a: unknown[]) => unknown) =>
      orca.panels.handle(name as never, (async (...a: unknown[]) => jsonSafe(await fn(...a))) as never)) as OrcaWorkerApi['panels']['handle'],
    post: ((event: string, payload?: unknown) =>
      orca.panels.post(event as never, jsonSafe(payload) as never)) as OrcaWorkerApi['panels']['post']
  }
  const storage: KeyValueStorage = {
    get: (key) => orca.storage.get(key),
    set: (key, value) => orca.storage.set(key, toStrictJson(value)),
    delete: (key) => orca.storage.delete(key),
    keys: () => orca.storage.keys()
  }

  const disposables: Disposable[] = []
  const now = testOverrides?.now ?? Date.now
  const log = (m: string): void => orca.log(m)
  const [rawSettings, cachedHost] = await Promise.all([
    orca.settings.get(), storage.get(HOST_LANGUAGE_KEY).catch(() => undefined)
  ])
  let hostLanguage = isLanguage(cachedHost) ? cachedHost : undefined
  let detectedLanguage: Language | undefined
  let settings = parseGlobalSettings(rawSettings as Record<string, unknown>, hostLanguage)
  setLanguage(settings.effectiveLanguage)
  let pluginDirInfo: PluginDirInfo = UNRESOLVED_PLUGIN_DIR
  let registrationState: RegistrationSnapshot = { state: 'idle' }
  let registrationAbort: AbortController | null = null
  let callbackServer: LocalCallbackServer | null = null

  const store = new BridgeStore(storage)
  const draftStore = new PanelDraftStore(storage, { now, log })
  const dispatcher = testOverrides?.dispatcher ?? new OrcaWebhookDispatcher({ log })
  const registrationClient = testOverrides?.registrationClient ?? new AppRegistrationClient({ log, now })

  const updateStatusBar = (snap: BridgeSnapshot): void => {
    const { totalBots: total, connectedBots: connected } = snap.stats
    const hasErr = snap.bots.some((b) => b.connection.state === 'error')
    const hasConn = snap.bots.some((b) => b.connection.state === 'connecting')
    let text = tr('Feishu: Offline', '飞书：离线')
    if (total === 0) text = tr('Feishu: No Bots', '飞书：暂无机器人')
    else if (connected > 0) text = tr('Feishu: {0}/{1}', '飞书：{0}/{1}', connected, total)
    else if (hasConn) text = tr('Feishu: Connecting', '飞书：连接中')
    else if (hasErr) text = tr('Feishu: Error', '飞书：连接异常')
    const tone = total === 0 ? 'neutral' : connected === total ? 'success' : connected > 0 || hasConn ? 'warning' : hasErr ? 'danger' : 'neutral'
    void orca.host.call('statusBar.update', {
      id: 'feishu-bots-status', text, icon: 'bot', tone, tooltip: tr('{0}/{1} Feishu bots online (click to reconnect)', '{0}/{1} 个飞书机器人在线（点击重连）', connected, total)
    }).catch(() => undefined)
  }

  const usageTracker =
    testOverrides && 'usageTracker' in testOverrides
      ? (testOverrides.usageTracker ?? null)
      : process.env.ORCA_FEISHU_BOTS_RUNTIME === 'none'
        ? null
        : new UsageTracker({ now, log })

  const updater = createUpdater(() => manager.emitSnapshot({ immediate: true }))
  const manager = new BotManager({
    questions: process.env.ORCA_FEISHU_BOTS_RUNTIME === 'none' || testOverrides ? undefined : {
      reader: localItems, cards: new BoundedCollection(storage, 'feishu-bots:needs-you:v1')
    },
    store, secrets: orca.secrets, dispatcher, getSettings: () => settings,
    clientFactory: testOverrides?.clientFactory, discoverLocalOrcaBots: testOverrides?.discoverLocalOrcaBots,
    usageTracker,
    startupUsageRefreshDelayMs: testOverrides?.startupUsageRefreshDelayMs,
    getRegistrationSnapshot: () => ({ ...registrationState }),
    getSetupSnapshot: () => ({ ...pluginDirInfo, update: updater.state, callbackUrl: callbackServer?.getCallbackUrl() ?? undefined }),
    onSnapshotChanged: (snap) => { panels.post('bridge.snapshot', snap); updateStatusBar(snap) },
    onNotify: (title, body) => void orca.host.call('notifications.show', { title, body }).catch(() => undefined),
    now, log
  })

  const saveHost = createSerialQueue()
  let disposed = false
  const syncLanguage = (): void => {
    const effectiveLanguage = resolveLanguage(settings.language, hostLanguage ?? detectedLanguage)
    settings = { ...settings, effectiveLanguage }
    setLanguage(effectiveLanguage)
    if (settings.language === 'auto' && !hostLanguage && !detectedLanguage) {
      const detect = testOverrides?.systemLanguage ?? systemLanguage
      void detect().then(language => {
        if (disposed || hostLanguage || settings.language !== 'auto' || detectedLanguage) return
        detectedLanguage = language
        if (settings.effectiveLanguage !== language) {
          syncLanguage()
          manager.emitSnapshot({ immediate: true })
        }
      })
    }
  }
  syncLanguage()

  const startCallbackServer = async (port: number): Promise<void> => {
    if (callbackServer) { await callbackServer.stop().catch(() => undefined); callbackServer = null }
    const server = new LocalCallbackServer({
      port, runtimeFilePath: resolveRuntimeFilePath(),
      handlers: {
        onProgress: (i) => manager.handleBotProgress(i), onComplete: (i) => manager.handleBotComplete(i),
        onFail: (i) => manager.handleBotFail(i), onNotify: (i) => manager.handleBotNotify(i),
        onContext: (i) => manager.handleBotContext(i)
      },
      onActivity: () => void store.recordMcpSeen(now()).then(() => manager.emitSnapshot()).catch(() => undefined),
      log
    })
    await server.start()
    callbackServer = server
  }

  const cancelRegistration = (): RegistrationSnapshot => {
    if (registrationAbort) { registrationAbort.abort(); registrationAbort = null }
    if (registrationState.state === 'starting' || registrationState.state === 'waiting') {
      registrationState = { state: 'cancelled' }
      manager.emitSnapshot()
    }
    return { ...registrationState }
  }

  const setRegError = (err: unknown): RegistrationSnapshot => {
    const code = err instanceof AppRegistrationError ? err.code : 'unknown'
    registrationState = code === 'cancelled' ? { state: 'cancelled' } : { state: 'failed', errorCode: code }
    manager.emitSnapshot()
    return { ...registrationState }
  }

  const startRegistration = async (input?: StartRegistrationInput): Promise<RegistrationSnapshot> => {
    cancelRegistration()
    const ctrl = new AbortController()
    registrationAbort = ctrl
    const name = input?.name?.trim() ?? ''
    registrationState = { state: 'starting', targetBotId: input?.botId, name }
    manager.emitSnapshot()
    try {
      const targetBotName = input?.targetBot?.trim() || name || 'OrcaBot'
      const pending = await registrationClient.begin({
        addons: buildMinimalAddons(), appName: name || `${targetBotName} (Orca)`,
        appDescription: tr('Orca Feishu Bots bridge assistant', 'Orca 飞书机器人桥接助手'), source: 'orca-feishu-bots', signal: ctrl.signal,
        onStatus: (s) => {
          if (registrationAbort !== ctrl) return
          if (s.status === 'domain_switched') registrationState = { ...registrationState, brand: s.brand }
          else if (s.status === 'slow_down') registrationState = { ...registrationState, intervalMs: s.intervalMs }
          else return
          manager.emitSnapshot()
        }
      })
      registrationState = {
        state: 'waiting', targetBotId: input?.botId, name, verificationUrl: pending.verificationUrl,
        expiresAt: pending.expiresAt, intervalMs: pending.intervalMs, brand: 'feishu'
      }
      manager.emitSnapshot()

      void pending.waitForResult().then(async (result) => {
        if (registrationAbort !== ctrl) return
        registrationAbort = null
        const domain = openBaseForBrand(result.brand)
        const existing = input?.botId ? store.getBot(input.botId) : undefined
        const profile = existing
          ? await manager.updateBot({ botId: existing.id, appId: result.appId, appSecret: result.appSecret, domain }, { deferConnect: true })
          : await manager.createBot({
              name: name || targetBotName, appId: result.appId, appSecret: result.appSecret,
              domain, targetBot: targetBotName, webhookUrl: input?.webhookUrl?.trim() ?? '',
              groupReplyMode: input?.groupReplyMode,
              ...(input?.reuseWebhookFromBot?.trim() ? { reuseWebhookFromBot: input.reuseWebhookFromBot.trim() } : {}),
              autoConnect: true
            }, { deferConnect: true })
        await manager.prebindOwner(profile.id, result.appId, result.openId, input?.copyOwnerFromBotId)
        if (profile.autoConnect && settings.autoConnect) await manager.connectBot(profile.id)
        registrationState = { state: 'succeeded', brand: result.brand, createdBotId: profile.id, createdAppId: result.appId }
        await draftStore.clear('add').catch(() => undefined)
        manager.emitSnapshot()
      }).catch((err) => { if (registrationAbort === ctrl) { registrationAbort = null; setRegError(err) } })
      return { ...registrationState }
    } catch (err) {
      if (registrationAbort === ctrl) registrationAbort = null
      return setRegError(err)
    }
  }

  const snapRpc = <K extends keyof import('orca').PluginRequests>(method: K, fn: (input: never) => Promise<unknown>): Disposable =>
    panels.handle(method, (async (input: never) => { await fn(input); return manager.getSnapshot() }) as never)

  disposables.push(
    panels.handle('bridge.updatePlugin', () => {
      void updater.update().then(outcome => {
        if (!disposed && outcome) log('Plugin update: ' + outcome)
      })
      return { ok: true as const }
    }),
    panels.handle('bridge.getSnapshot', async input => {
      const language = localeLanguage(input?.locale)
      if (language && language !== hostLanguage) {
        hostLanguage = language
        syncLanguage()
        manager.emitSnapshot({ immediate: true })
        await saveHost(() => storage.set(HOST_LANGUAGE_KEY, language)).catch(() => undefined)
      }
      return manager.getSnapshot()
    }),
    snapRpc('orcaBots.refresh', () => manager.refreshLocalOrcaBots({ emit: true })),
    snapRpc('bot.create', (i) => manager.createBot(i)),
    snapRpc('bot.update', (i) => manager.updateBot(i)),
    snapRpc('bot.addRoute', (i) => manager.addBotRoute(i)),
    snapRpc('bot.removeRoute', (i) => manager.removeBotRoute(i)),
    snapRpc('bot.delete', ({ botId }: { botId: string }) => manager.deleteBot(botId)),
    snapRpc('bot.reconnect', (i?: { botId?: string }) => manager.reconnectAll(i?.botId)),
    snapRpc('bot.disconnect', ({ botId }: { botId: string }) => manager.disconnectBot(botId)),
    snapRpc('bot.refreshInfo', ({ botId }: { botId: string }) => manager.refreshBotInfo(botId)),
    snapRpc('owner.revoke', ({ botId }: { botId: string }) => manager.revokeOwnerPairing(botId)),
    snapRpc('owner.copyFrom', ({ fromBotId, toBotId }: { fromBotId: string; toBotId: string }) => manager.copyOwnerFromBot(fromBotId, toBotId)),
    snapRpc('owner.updateName', ({ botId, ownerName }: { botId: string; ownerName: string }) => manager.updateOwnerName(botId, ownerName)),
    panels.handle('owner.generateCode', async ({ botId }) => ({ ...(await manager.createPairingCode(botId)), snapshot: manager.getSnapshot() })),
    panels.handle('registration.start', (i) => startRegistration(i)),
    panels.handle('registration.cancel', () => cancelRegistration()),
    panels.handle('config.export', () => manager.exportConfig()),
    panels.handle('config.import', ({ json }) => manager.importConfig(json)),
    panels.handle('draft.get', () => draftStore.get()),
    panels.handle('draft.save', async (i) => { await draftStore.save(i); return { ok: true as const } }),
    panels.handle('draft.clear', async (i) => { await draftStore.clear(i?.scope); return { ok: true as const } }),
    panels.handle('requests.query', (i) => manager.queryRequests(i)),
    panels.handle('usage.report', (i) => manager.getUsageReport(i)),
    panels.handle('usage.refresh', (i) => manager.refreshUsage(i)),
    panels.handle('settings.setLanguage', async (input) => {
      const language = input?.language
      if (!isLanguagePreference(language)) throw new Error(tr('Unsupported language', '不支持该语言'))
      await orca.settings.set('language', language)
      if (settings.language !== language) {
        settings = { ...settings, language }
        syncLanguage()
        manager.emitSnapshot({ immediate: true })
      }
      return manager.getSnapshot()
    }),
    panels.handle('settings.setUsageAttribution', async ({ enabled }) => {
      const nextEnabled = Boolean(enabled)
      await orca.settings.set('enableUsageAttribution', nextEnabled)
      const changed = settings.enableUsageAttribution !== nextEnabled
      settings = { ...settings, enableUsageAttribution: nextEnabled }
      if (changed) manager.syncUsageAttributionSetting()
      manager.emitSnapshot({ immediate: true })
      return manager.getSnapshot()
    }),
    panels.handle('settings.setGroupRelay', async (input) => {
      const next: GlobalSettings = { ...settings }
      if (typeof input.enabled === 'boolean') {
        await orca.settings.set('enableGroupRelay', input.enabled)
        next.enableGroupRelay = input.enabled
      }
      if (typeof input.maxRounds === 'number' && Number.isFinite(input.maxRounds)) {
        const clamped = Math.max(MIN_GROUP_RELAY_MAX_ROUNDS, Math.min(HARD_MAX_GROUP_RELAY_ROUNDS, Math.round(input.maxRounds)))
        await orca.settings.set('groupRelayMaxRounds', clamped)
        next.groupRelayMaxRounds = clamped
      }
      settings = next
      manager.emitSnapshot({ immediate: true })
      return manager.getSnapshot()
    }),
    panels.handle('conversation.get', ({ requestId }) => manager.getConversation(requestId)),
    panels.handle('conversation.localContext', ({ requestId }) => manager.getLocalContext(requestId)),
    panels.handle('bot.openWorkspace', async ({ targetBot }) => {
      const name = targetBot.trim().toLowerCase()
      const bot = manager.getSnapshot().localOrcaBots.find((b) => b.name.toLowerCase() === name)
      if (!bot) return { opened: false, reason: tr('“{0}” not found in ~/.orca/bots', '本机 ~/.orca/bots 下没有「{0}」', targetBot) }
      try {
        const { workspaces } = (await orca.host.call('workspace.list')) as { workspaces: { id: string; kind: string; path: string }[] }
        const ws = findBotHomeWorkspace(workspaces, bot.dirName)
        if (!ws) return { opened: false, reason: tr('Orca workspace for “{0}” not found', 'Orca 中未找到「{0}」的工作区', bot.name) }
        await orca.host.call('workspace.open', { workspaceId: ws.id })
        return { opened: true }
      } catch (err) {
        return { opened: false, reason: tr('Could not open workspace: {0}', '无法打开工作区：{0}', errText(err)) }
      }
    }),
    panels.handle('history.stats', () => manager.getStorageStats()),
    panels.handle('history.compact', () => manager.compactHistory()),
    panels.handle('history.prune', ({ retention }) => manager.pruneHistory(retention)),
    panels.handle('history.clear', () => manager.clearHistoryAndStats()),
    orca.commands.register('feishu-bots.reconnect', async () => {
      await manager.reconnectAll()
      const s = manager.getSnapshot().stats
      return tr('Feishu Bots: {0}/{1} online', '飞书机器人：{0}/{1} 在线', s.connectedBots, s.totalBots)
    }),
    orca.commands.register('feishu-bots.generate-pairing-code', async (args) => {
      const botId = typeof args === 'object' && args !== null && 'botId' in args && typeof (args as { botId?: unknown }).botId === 'string'
        ? (args as { botId: string }).botId : store.listBots()[0]?.id
      return botId ? tr('Pairing code (valid 10m): /pair {0}', '配对码（10 分钟内有效）：/pair {0}', (await manager.createPairingCode(botId)).code) : tr('No Feishu bots configured yet.', '尚未配置飞书机器人。')
    }),
    orca.commands.register('feishu-bots.status', () => {
      const s = manager.getSnapshot().stats
      return tr('{0}/{1} bots online · {2} in-flight · {3} completed', '{0}/{1} 个机器人在线 · {2} 条处理中 · {3} 条已完成', s.connectedBots, s.totalBots, s.inFlight, s.completed)
    }),
    orca.settings.onDidChange(async () => {
      const next = parseGlobalSettings((await orca.settings.get()) as Record<string, unknown>)
      const languageChanged = next.language !== settings.language
      const portChanged = next.callbackPort !== settings.callbackPort
      const limitChanged = next.maxConcurrentPerBot !== settings.maxConcurrentPerBot
      const usageChanged = next.enableUsageAttribution !== settings.enableUsageAttribution
      settings = next
      syncLanguage()
      if (portChanged) await startCallbackServer(settings.callbackPort).catch((err) => log(`callback server restart failed: ${errText(err)}`))
      if (limitChanged) manager.resumeQueue()
      if (usageChanged) manager.syncUsageAttributionSetting()
      manager.emitSnapshot({ immediate: languageChanged })
    })
  )

  pluginDirInfo = await resolvePluginDir({ moduleUrl: currentModuleUrl(), cwd: process.cwd() })
  const stableMcpTarget = resolveMcpBridgeTargetPath()
  if (pluginDirInfo.mcpBridgePath && stableMcpTarget) {
    try {
      const syncedPath = await syncStableMcpBridge(pluginDirInfo.mcpBridgePath, stableMcpTarget)
      pluginDirInfo = { ...pluginDirInfo, mcpBridgePath: syncedPath }
    } catch (err) {
      log(`stable mcp-bridge sync skipped: ${errText(err)}`)
    }
  }
  await startCallbackServer(settings.callbackPort).catch((err) => log(`callback server start failed: ${errText(err)}`))
  await draftStore.load()
  await manager.initialize()
  if (pluginDirInfo.pluginDir) updater.start(pluginDirInfo.pluginDir)

  const timeoutSweepTimer = unrefTimer(setInterval(() => {
    void manager.sweepTimeouts().catch((err) => log(`periodic timeout sweep failed: ${errText(err)}`))
  }, TIMEOUT_SWEEP_INTERVAL_MS))

  activeDispose = async () => {
    disposed = true
    clearInterval(timeoutSweepTimer)
    updater.stop()
    cancelRegistration()
    for (const d of disposables) d.dispose()
    if (callbackServer) { await callbackServer.stop().catch(() => undefined); callbackServer = null }
    await manager.dispose()
  }
}

export async function deactivate(): Promise<void> {
  if (!activeDispose) return
  const fn = activeDispose
  activeDispose = null
  await fn()
}
