// Transient `⚙` Data & Connection Tools subpage: connection service, history compact/prune/clear, backup/import.
import { Subpage } from './subpage'
import { languagePreference, tr } from '../i18n'
import { Button, Callout, Card, Heading, KeyValue, read, Row, Select, set, Stack, Switch, Text, type KeyValueItem } from 'orca'
import { isGroupRelayEnabled, resolveGroupRelayMaxRounds } from '../core/group-relay'
import type { BridgeSnapshot } from '../types'
import { BackupImportView } from './backup-import'
import {
  busyAtom,
  confirmHistoryActionAtom,
  formatBytesCompact,
  goBackToRoot,
  reconnectBot,
  runClearHistory,
  runCompactHistory,
  runPruneHistory,
  setGroupRelaySettings,
  setPanelLanguage,
  setUsageAttributionEnabled,
  storageStatsAtom,
  type ConfirmHistoryAction
} from './state'

const GROUP_RELAY_ROUND_OPTIONS = [
  { value: '1', get label() { return tr('1 round', '1 轮') } },
  { value: '2', get label() { return tr('2 rounds', '2 轮') } },
  { value: '3', get label() { return tr('3 rounds (default)', '3 轮（默认）') } },
  { value: '4', get label() { return tr('4 rounds', '4 轮') } },
  { value: '5', get label() { return tr('5 rounds (maximum)', '5 轮（上限）') } }
] as const

const CONFIRM_COPY: Readonly<Record<ConfirmHistoryAction, { title: string; tone: 'warning' | 'danger'; button: string }>> = {
  compact: {
    get title() { return tr('Compress long messages and call chains for all closed requests? Filters and usage totals will be preserved.', '压缩所有已结束明细的冗长正文与调用链节点，保留筛选维度与累计用量？') },
    tone: 'warning',
    get button() { return tr('Compress', '确认压缩') }
  },
  prune_7d: {
    get title() { return tr('Delete closed requests older than 7 days? Daily totals will be preserved.', '清理 7 天前已结束的请求明细？（按天统计账本将完整保留）') },
    tone: 'warning',
    get button() { return tr('Delete records', '确认清理') }
  },
  prune_30d: {
    get title() { return tr('Delete closed requests older than 30 days? Daily totals will be preserved.', '清理 30 天前已结束的请求明细？（按天统计账本将完整保留）') },
    tone: 'warning',
    get button() { return tr('Delete records', '确认清理') }
  },
  prune_all: {
    get title() { return tr('Delete all closed requests? Daily totals and active requests will be preserved.', '清理全部已结束的请求明细？（按天统计账本将完整保留，进行中请求不受影响）') },
    tone: 'warning',
    get button() { return tr('Delete records', '确认清理') }
  },
  clear: {
    get title() { return tr('Clear all history, daily usage and deduplication data? Bot settings, App Secrets and owner pairings will be preserved.', '清空所有历史明细、按天用量账本与去重缓存？（不会删除机器人配置、App Secret 和 Owner 认主）') },
    tone: 'danger',
    get button() { return tr('Clear history and usage', '确认清空') }
  }
}

export function ToolsView(props: { snapshot: BridgeSnapshot }) {
  const { snapshot } = props
  const busy = read(busyAtom)
  const storage = read(storageStatsAtom)
  const confirmAction = read(confirmHistoryActionAtom)

  const serviceItems: KeyValueItem[] = [
    {
      label: tr('Bot connections', '机器人连接'),
      value: tr('{0}/{1} online', '{0}/{1} 在线', snapshot.stats.connectedBots, snapshot.stats.totalBots),
      tone:
        snapshot.stats.totalBots === 0
          ? 'neutral'
          : snapshot.stats.connectedBots === snapshot.stats.totalBots
            ? 'success'
            : 'warning'
    },
    {
      label: tr('Local callback server', '本机回调服务'),
      value: snapshot.setup.callbackUrl ?? tr('Stopped', '未启动'),
      code: Boolean(snapshot.setup.callbackUrl)
    }
  ]

  const storageItems: KeyValueItem[] = storage
    ? [
        {
          label: tr('Request history', '请求明细'),
          value: tr('{0} records ({1} compressed · {2})', '{0} 条（已压缩 {1} 条 · {2}）', storage.requestCount, storage.compactedRequestCount, formatBytesCompact(storage.requestsBytes))
        },
        {
          label: tr('Daily usage', '按天账本'),
          value: tr('{0} days / {1} dimensions ({2})', '{0} 天 / {1} 维度（{2}）', storage.rollupDays, storage.rollupBuckets, formatBytesCompact(storage.rollupBytes))
        },
        {
          label: tr('Conversations and deduplication', '会话与去重'),
          value: tr('{0} conversations · {1} deduplication entries', '{0} 会话绑定 · {1} 去重项', storage.bindingsCount, storage.dedupeCount)
        },
        {
          label: tr('Total local storage', '本地总占用'),
          value: formatBytesCompact(storage.totalBytes)
        }
      ]
    : [
        { label: tr('Request history', '请求明细'), value: tr('{0} records', '{0} 条', snapshot.stats.retainedRequests ?? snapshot.recentRequests.length) },
        { label: tr('Conversations and deduplication', '会话与去重'), value: tr('{0} conversations · {1} deduplication entries', '{0} 会话绑定 · {1} 去重项', snapshot.stats.bindingsCount, snapshot.stats.dedupedMessages) }
      ]

  const executeConfirmed = async (action: ConfirmHistoryAction) => {
    if (action === 'compact') await runCompactHistory()
    else if (action === 'prune_7d') await runPruneHistory('7d')
    else if (action === 'prune_30d') await runPruneHistory('30d')
    else if (action === 'prune_all') await runPruneHistory('all_settled')
    else await runClearHistory()
  }

  return (
    <Subpage header={
      <Row justify="between" align="center" gap="xs">
        <Button size="xs" variant="ghost" disabled={busy} onPress={goBackToRoot}>{tr('← Back', '← 返回')}</Button>
        <Heading level={3}>{tr('Data and connections', '数据与连接工具')}</Heading>
        <Text size="xs" muted> </Text>
      </Row>
    }>
      <Select
        label={tr('Language', '语言')}
        value={languagePreference(snapshot.settings.language)}
        options={[
          { value: 'auto', label: tr('Auto (Orca / System)', '跟随 Orca / 系统') },
          { value: 'en', label: 'English' },
          { value: 'zh-CN', label: '简体中文' }
        ]}
        disabled={busy}
        onChange={(value) => void setPanelLanguage(value)}
      />

      <Card title={tr('Connections and services', '连接与服务')}>
        <Stack gap="sm">
          <KeyValue label={tr('Service status', '服务状态')} items={serviceItems} />
          <Switch
            label={tr('Local token usage attribution', '本地 Token 用量归因')}
            checked={snapshot.settings.enableUsageAttribution !== false}
            disabled={busy}
            onChange={(checked) => void setUsageAttributionEnabled(checked)}
          />
          <Switch
            label={tr('Group relay', '群聊多机器人接力')}
            checked={isGroupRelayEnabled(snapshot.settings)}
            disabled={busy}
            onChange={(checked) => void setGroupRelaySettings({ enabled: checked })}
          />
          {isGroupRelayEnabled(snapshot.settings) ? (
            <Select
              label={tr('Maximum relay rounds', '接力最大轮次')}
              value={String(resolveGroupRelayMaxRounds(snapshot.settings))}
              options={GROUP_RELAY_ROUND_OPTIONS}
              disabled={busy}
              onChange={(v) => void setGroupRelaySettings({ maxRounds: Number(v) })}
            />
          ) : null}
          <Row justify="end">
            <Button
              size="xs"
              variant="outline"
              icon="refresh"
              disabled={busy || snapshot.bots.length === 0}
              onPress={() => reconnectBot()}
            >
              {tr('Reconnect all bots', '重连全部机器人')}
            </Button>
          </Row>
        </Stack>
      </Card>

      <Card title={tr('Manage history', '历史记录压缩与清理')}>
        <Stack gap="sm">
          <KeyValue label={tr('Local storage', '本机存储占用')} items={storageItems} />
          <Row gap="xs" wrap>
            <Button size="xs" variant="outline" disabled={busy} onPress={() => set(confirmHistoryActionAtom, 'compact')}>
              {tr('Compress history', '压缩归档旧明细')}
            </Button>
            <Button size="xs" variant="outline" disabled={busy} onPress={() => set(confirmHistoryActionAtom, 'prune_7d')}>
              {tr('Delete older than 7 days', '清理 7 天前')}
            </Button>
            <Button size="xs" variant="outline" disabled={busy} onPress={() => set(confirmHistoryActionAtom, 'prune_30d')}>
              {tr('Delete older than 30 days', '清理 30 天前')}
            </Button>
            <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(confirmHistoryActionAtom, 'prune_all')}>
              {tr('Delete all closed requests', '清理全部已结束')}
            </Button>
            <Button size="xs" variant="ghost" tone="danger" disabled={busy} onPress={() => set(confirmHistoryActionAtom, 'clear')}>
              {tr('History and usage reset', '清空历史与统计')}
            </Button>
          </Row>

          {confirmAction ? (
            <Callout tone={CONFIRM_COPY[confirmAction].tone} icon="warning">
              <Stack gap="xs">
                <Text size="xs">{CONFIRM_COPY[confirmAction].title}</Text>
                <Row justify="end" gap="xs">
                  <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(confirmHistoryActionAtom, null)}>
                    {tr('Cancel', '取消')}
                  </Button>
                  <Button
                    size="xs"
                    variant="solid"
                    tone={CONFIRM_COPY[confirmAction].tone === 'danger' ? 'danger' : 'accent'}
                    disabled={busy}
                    onPress={() => executeConfirmed(confirmAction)}
                  >
                    {CONFIRM_COPY[confirmAction].button}
                  </Button>
                </Row>
              </Stack>
            </Callout>
          ) : null}
        </Stack>
      </Card>

      <BackupImportView bots={snapshot.bots} />
    </Subpage>
  )
}
