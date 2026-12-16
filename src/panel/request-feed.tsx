// Activity Tab (`动态`): segmented switcher (`请求流` | `用量统计`) + multi-dimension filtered RequestFeed.
import { tr } from '../i18n'
import { Badge, Box, Button, Collapsible, EmptyState, Input, KeyValue, read, RelativeTime, Row, Select, Spinner, Stack, Text, type KeyValueItem, type Tone } from 'orca'
import { formatCostUsd, formatTokenCount } from '../core/pricing'
import type {
  BridgeSnapshot,
  RequestSceneFilter,
  RequestStatusFilter,
  RequestSummary,
  TimeRangePreset,
  UsageNodeRole
} from '../types'
import {
  activitySubViewAtom,
  DEFAULT_REQUEST_FILTER,
  openConversation,
  queryRequestsPage,
  refreshUsageAttribution,
  requestFilterAtom,
  requestQueryLoadingAtom,
  requestQueryResultAtom,
  resetRequestFilter,
  setActivitySubView,
  updateRequestFilter,
  usageRefreshingAtom
} from './state'
import { UsageView } from './usage-view'
import { senderRoleLabel } from '../types'

const SCENE_OPTIONS: readonly { value: RequestSceneFilter; label: string }[] = [
  { value: 'all', get label() { return tr('All chats', '全部场景') } },
  { value: 'p2p', get label() { return tr('Direct message', '私聊') } },
  { value: 'group', get label() { return tr('Group', '群聊') } },
  { value: 'group-owner-dm', get label() { return tr('Group → DM', '群聊→私聊') } },
  { value: 'notify', get label() { return tr('Notification', '主动推送') } }
]

const STATUS_OPTIONS: readonly { value: RequestStatusFilter; label: string }[] = [
  { value: 'all', get label() { return tr('All statuses', '全部状态') } },
  { value: 'in_flight', get label() { return tr('In progress', '处理中') } },
  { value: 'completed', get label() { return tr('Completed', '完成') } },
  { value: 'failed_or_timeout', get label() { return tr('Failed or timed out', '失败或超时') } },
  { value: 'timeout', get label() { return tr('Timed out', '超时') } },
  { value: 'failed', get label() { return tr('Failed', '失败') } },
  { value: 'notify', get label() { return tr('Notification', '主动推送') } }
]

const TIME_OPTIONS: readonly { value: TimeRangePreset; label: string }[] = [
  { value: 'all', get label() { return tr('All time', '全部时间') } },
  { value: 'today', get label() { return tr('Today', '今日') } },
  { value: '7d', get label() { return tr('Last 7 days', '近 7 天') } },
  { value: '30d', get label() { return tr('Last 30 days', '近 30 天') } }
]

const NODE_ROLE_LABELS: Readonly<Record<UsageNodeRole, string>> = {
  get primary() { return tr('Primary bot', '主 Bot') },
  get subagent() { return tr('Subagent', '子 Agent') },
  get worker() { return tr('Dispatch worker', '派发 Worker') },
  get handoff() { return tr('Handoff', '转交') },
  get question() { return tr('Ask', '询问') }
}

export function requestBadge(req: RequestSummary): { label: string; tone: Tone } {
  if (req.kind === 'notify') return req.outcome === 'failed' ? { label: tr('Notification failed', '推送失败'), tone: 'danger' } : { label: tr('Notification', '主动推送'), tone: 'accent' }
  if (req.status === 'received' || req.status === 'dispatched') return { label: tr('In progress', '处理中'), tone: 'accent' }
  if (req.outcome === 'completed') return { label: req.deliveredLate ? tr('Completed late', '迟到完成') : tr('Completed', '完成'), tone: 'success' }
  return req.outcome === 'timeout' ? { label: tr('Timed out', '超时'), tone: 'warning' } : { label: tr('Failed', '失败'), tone: 'danger' }
}

export function sceneLabel(req: RequestSummary): string {
  if (req.chatType === 'p2p') return tr('Direct message', '私聊')
  if (req.repliedToOwnerDm) return tr('Group → DM', '群聊→私聊')
  if (req.relayDepth && req.relayDepth > 0) {
    const cap = req.relayMaxRounds ? `${req.relayDepth}/${req.relayMaxRounds}` : String(req.relayDepth)
    return tr('Group · Relay {0}', '群聊 · 接力 {0}', cap)
  }
  return tr('Group', '群聊')
}

const NBSP3 = '\u00a0\u00a0\u00a0'

/** Tree prefixes (`├─ ` / `└─ ` / `│  `) for nodes listed depth-first with their depth. */
export function treePrefixes(depths: readonly number[]): string[] {
  const hasLaterSibling = (from: number, level: number): boolean => {
    for (let j = from + 1; j < depths.length; j++) {
      if (depths[j] < level) return false
      if (depths[j] === level) return true
    }
    return false
  }
  return depths.map((d, i) => {
    if (d <= 0) return ''
    let prefix = ''
    for (let level = 1; level < d; level++) prefix += hasLaterSibling(i, level) ? '│\u00a0\u00a0' : NBSP3
    return `${prefix}${hasLaterSibling(i, d) ? '├─' : '└─'}\u00a0`
  })
}

export interface RelayTotals {
  hops: number
  tokens: number
  costUsd: number
  hasUnpriced: boolean
}

/** Sums usage over relay hops sharing a root request (only roots with more than one hop). */
export function relayTotalsByRoot(items: readonly RequestSummary[]): Map<string, RelayTotals> {
  const totals = new Map<string, RelayTotals>()
  for (const r of items) {
    const root = r.rootRequestId ?? r.requestId
    const t = totals.get(root) ?? { hops: 0, tokens: 0, costUsd: 0, hasUnpriced: false }
    t.hops++
    t.tokens += r.usage?.total.total ?? 0
    t.costUsd += r.usage?.costUsd ?? 0
    t.hasUnpriced ||= Boolean(r.usage?.hasUnpricedModels)
    totals.set(root, t)
  }
  for (const [k, t] of totals) if (t.hops < 2) totals.delete(k)
  return totals
}

export const formatRelayTotals = (t: RelayTotals): string =>
  tr('{0} hops · {1} total · {2}', '{0} 跳合计 {1} · {2}', t.hops, formatTokenCount(t.tokens), formatCostUsd(t.costUsd === 0 && t.hasUnpriced ? null : t.costUsd, t.hasUnpriced))

function relayTraceText(req: RequestSummary, totals?: RelayTotals): string | null {
  const parts: string[] = []
  if (req.relayDepth && req.relayDepth > 0 && req.relayChain?.length) {
    parts.push(tr('Relay chain: {0}', '接力链路：{0}', req.relayChain.join(' → ')))
  } else if (req.relayToBotName) {
    parts.push(tr('Handed off → {0}', '已转交 → {0}', req.relayToBotName))
  }
  if (totals) parts.push(formatRelayTotals(totals))
  else if (req.rootRequestId && (req.relayDepth || req.relayToRequestId)) {
    parts.push(tr('Root request {0}', '根请求 {0}', req.rootRequestId.slice(0, 12)))
  }
  return parts.length > 0 ? parts.join(' · ') : null
}

export function RequestUsageDetails(props: { req: RequestSummary }) {
  const usage = props.req.usage
  if (!usage) return null
  const hasAny = usage.total.total > 0 || (usage.unattributedCount ?? 0) > 0 || (usage.nodes?.length ?? 0) > 0
  if (!hasAny) return null
  // Records from before the call-chain fields default to primary at 0 and everything else directly under it.
  const prefixes = treePrefixes((usage.nodes ?? []).map((n) => n.depth ?? (n.role === 'primary' ? 0 : 1)))

  const summaryItems: KeyValueItem[] = [
    {
      label: tr('Primary bot', '主 Bot'),
      value: tr(
        '{0} (in {1} / out {2} / cache read {3} / write {4})',
        '{0}（入 {1} / 出 {2} / 缓读 {3} / 缓写 {4}）',
        formatTokenCount(usage.primary.total),
        formatTokenCount(usage.primary.input),
        formatTokenCount(usage.primary.output),
        formatTokenCount(usage.primary.cacheRead),
        formatTokenCount(usage.primary.cacheWrite)
      )
    },
    ...(usage.downstream.total > 0
      ? [
          {
            label: tr('Downstream', '下游链路'),
            value: tr(
              '{0} (in {1} / out {2} / cache read {3} / write {4})',
              '{0}（入 {1} / 出 {2} / 缓读 {3} / 缓写 {4}）',
              formatTokenCount(usage.downstream.total),
              formatTokenCount(usage.downstream.input),
              formatTokenCount(usage.downstream.output),
              formatTokenCount(usage.downstream.cacheRead),
              formatTokenCount(usage.downstream.cacheWrite)
            )
          }
        ]
      : []),
    ...usage.byModel.map((m) => ({
      label: m.model,
      value: `${formatTokenCount(m.tokens.total)} tok · ${
        m.pricingStatus === 'priced' ? formatCostUsd(m.costUsd) : tr('Unpriced model', '未定价模型')
      }`
    }))
  ]

  const hasCallChain = (usage.nodes?.length ?? 0) > 1
  const title = tr(
    'Usage · {0} tok{1}{2} · {3}',
    '用量拆解 · {0} tok{1}{2} · {3}',
    formatTokenCount(usage.total.total),
    usage.downstream.total > 0 ? tr(' (includes {0} downstream)', '（含下游 {0}）', formatTokenCount(usage.downstream.total)) : '',
    hasCallChain ? tr(' · Downstream nodes: {0}', ' · {0} 下游节点', usage.nodes!.length - 1) : '',
    formatCostUsd(usage.costUsd, Boolean(usage.hasUnpricedModels))
  )

  return (
    <Collapsible title={title} defaultOpen={hasCallChain}>
      <Stack gap="xs">
        <KeyValue label={tr('Request usage', '请求用量明细')} items={summaryItems} />
        {usage.nodes && usage.nodes.length > 0 ? (
          <Stack gap="none">
            {usage.nodes.map((node, idx) => (
              <Row key={node.id ?? `${node.role}_${node.name}_${idx}`} justify="between" align="center" gap="xs">
                <Text size="xs" muted truncate>
                  {`${prefixes[idx]}${NODE_ROLE_LABELS[node.role]} · ${node.name}${node.title ? ` · ${node.title}` : ''}${node.model ? ` (${node.model})` : ''}`}
                </Text>
                <Text size="xs" muted>
                  {node.isRemote
                    ? tr('Remote usage excluded', '远端未计入')
                    : node.unattributed
                      ? tr('No local logs', '无本地日志')
                      : `${formatTokenCount(node.tokens.total)} · ${formatCostUsd(node.costUsd, node.pricingStatus === 'unpriced')}`}
                </Text>
              </Row>
            ))}
          </Stack>
        ) : null}
        {(usage.unattributedCount ?? 0) > 0 ? (
          <Text size="xs" tone="warning">
            {tr('Excluded nodes with remote or missing logs: {0}{1}.', '含 {0} 个远端或无本地日志子节点未计入{1}。', usage.unattributedCount, usage.remoteNodes ? tr(' (remote: {0})', '（其中远端 {0} 个）', usage.remoteNodes) : '')}
          </Text>
        ) : null}
        {usage.hasUnpricedModels ? (
          <Text size="xs" muted>{tr('Estimates exclude models without public pricing.', '含未公开官方定价模型，参考价仅统计已定价模型。')}</Text>
        ) : null}
      </Stack>
    </Collapsible>
  )
}

export function RequestFeed(props: { snapshot: BridgeSnapshot }) {
  const filter = read(requestFilterAtom)
  const queryRes = read(requestQueryResultAtom)
  const loading = read(requestQueryLoadingAtom)
  const refreshing = read(usageRefreshingAtom)
  const usageEnabled = props.snapshot.settings.enableUsageAttribution !== false

  const items = queryRes ? queryRes.items : props.snapshot.recentRequests
  const relayTotals = relayTotalsByRoot(items)
  const summary = queryRes?.summary ?? (() => {
    let totalTokens = 0, primaryTokens = 0, downstreamTokens = 0, costUsd = 0, hasUnpricedModels = false, unattributedCount = 0
    for (const r of items) {
      if (!r.usage) continue
      totalTokens += r.usage.total.total
      primaryTokens += r.usage.primary.total
      downstreamTokens += r.usage.downstream.total
      if (typeof r.usage.costUsd === 'number') costUsd += r.usage.costUsd
      if (r.usage.hasUnpricedModels || (r.usage.costUsd === null && r.usage.total.total > 0)) hasUnpricedModels = true
      if (r.usage.unattributedCount) unattributedCount += r.usage.unattributedCount
    }
    return { count: items.length, totalTokens, primaryTokens, downstreamTokens, costUsd, hasUnpricedModels, unattributedCount }
  })()

  const hasActiveFilter =
    filter.botId !== DEFAULT_REQUEST_FILTER.botId ||
    filter.targetBot !== DEFAULT_REQUEST_FILTER.targetBot ||
    filter.scene !== DEFAULT_REQUEST_FILTER.scene ||
    filter.status !== DEFAULT_REQUEST_FILTER.status ||
    filter.timeRange !== DEFAULT_REQUEST_FILTER.timeRange ||
    filter.keyword.trim().length > 0

  const botOptions = [
    { value: 'all', label: tr('All bots', '全部机器人') },
    ...props.snapshot.bots.map((b) => ({ value: b.id, label: b.name }))
  ]

  const targetBotNames = Array.from(
    new Set([
      ...props.snapshot.bots.flatMap((b) => b.routes.map((r) => r.name)),
      ...props.snapshot.recentRequests.map((r) => r.targetBot)
    ].filter(Boolean))
  ).sort()
  const targetBotOptions = [
    { value: 'all', label: tr('All targets', '全部目标 Bot') },
    ...targetBotNames.map((n) => ({ value: n, label: n }))
  ]

  return (
    <Stack gap="sm">
      <Stack gap="xs">
        <Row gap="xs" wrap>
          <Select
            label={tr('Feishu bot', '飞书机器人')}
            labelHidden
            value={filter.botId}
            options={botOptions}
            onChange={(v) => updateRequestFilter({ botId: v })}
          />
          {targetBotOptions.length > 2 ? (
            <Select
              label={tr('Target Orca Bot', '目标 Orca Bot')}
              labelHidden
              value={filter.targetBot}
              options={targetBotOptions}
              onChange={(v) => updateRequestFilter({ targetBot: v })}
            />
          ) : null}
          <Select
            label={tr('Chat type', '会话场景')}
            labelHidden
            value={filter.scene}
            options={SCENE_OPTIONS}
            onChange={(v) => updateRequestFilter({ scene: v as RequestSceneFilter })}
          />
          <Select
            label={tr('Request status', '请求状态')}
            labelHidden
            value={filter.status}
            options={STATUS_OPTIONS}
            onChange={(v) => updateRequestFilter({ status: v as RequestStatusFilter })}
          />
          <Select
            label={tr('Date range', '时间范围')}
            labelHidden
            value={filter.timeRange}
            options={TIME_OPTIONS}
            onChange={(v) => updateRequestFilter({ timeRange: v as TimeRangePreset })}
          />
        </Row>

        <Row gap="xs" align="center">
          <Input
            label={tr('Search requests', '搜索请求')}
            labelHidden
            type="search"
            value={filter.keyword}
            placeholder={tr('Summary, group ID or sender', '搜索摘要、群 ID、发送人')}
            onChange={(v) => updateRequestFilter({ keyword: v })}
          />
          {hasActiveFilter ? (
            <Button size="xs" variant="ghost" onPress={resetRequestFilter}>{tr('Reset', '重置')}</Button>
          ) : null}
          {usageEnabled ? (
            <Button size="xs" variant="outline" icon="refresh" disabled={refreshing} onPress={refreshUsageAttribution}>
              {refreshing ? tr('Recalculating…', '补算中…') : tr('Recalculate', '补算')}
            </Button>
          ) : null}
        </Row>
      </Stack>

      <Box paddingX="sm" paddingY="xs" border radius="md" background="muted">
        <Row justify="between" align="center" gap="xs" wrap>
          <Text size="xs" weight="medium">{tr('Total: {0}', '共 {0} 条', summary.count)}</Text>
          {!usageEnabled && summary.totalTokens === 0 ? (
            <Text size="xs" muted>{tr('Usage attribution off', '用量归因已关闭')}</Text>
          ) : (
            <Row gap="sm" align="center" wrap>
              <Text size="xs" muted>
                {summary.downstreamTokens > 0
                  ? tr('Tokens: {0} (primary {1} / downstream {2})', 'Token {0}（主 {1} / 下游 {2}）', formatTokenCount(summary.totalTokens), formatTokenCount(summary.primaryTokens), formatTokenCount(summary.downstreamTokens))
                  : `Token ${formatTokenCount(summary.totalTokens)}`}
              </Text>
              <Text size="xs" weight="semibold" tone={summary.hasUnpricedModels ? 'warning' : 'accent'}>
                {tr('Estimated {0}', '估算 {0}', formatCostUsd(summary.costUsd === 0 && summary.hasUnpricedModels ? null : summary.costUsd, summary.hasUnpricedModels))}
              </Text>
            </Row>
          )}
        </Row>
      </Box>

      {loading && items.length === 0 ? (
        <Stack gap="sm" align="center">
          <Spinner label={tr('Loading requests', '正在加载请求流')} />
        </Stack>
      ) : items.length === 0 ? (
        <EmptyState title={hasActiveFilter ? tr('No matching requests', '未匹配到符合条件的请求') : tr('No requests yet', '暂无请求记录')} icon="activity">
          {hasActiveFilter ? <Button size="xs" variant="outline" onPress={resetRequestFilter}>{tr('Reset filters', '重置筛选')}</Button> : null}
        </EmptyState>
      ) : (
        <Stack gap="xs">
          {items.map((req) => {
            const badge = requestBadge(req)
            const showTargetBot = Boolean(req.targetBot && req.targetBot.toLowerCase() !== req.botName.toLowerCase())
            const hasUsageTokens = Boolean(req.usage && req.usage.total.total > 0)
            return (
              <Box key={req.requestId} padding="sm" border radius="md" background="card">
                <Stack gap="xs">
                  <Row justify="between" align="center" gap="xs">
                    <Row gap="xs" align="center" wrap>
                      <Badge tone={badge.tone}>{badge.label}</Badge>
                      <Text size="xs" weight="semibold">{req.botName}</Text>
                      {showTargetBot ? <Text size="xs" muted>{`→ ${req.targetBot}`}</Text> : null}
                      <Text size="xs" muted>{sceneLabel(req)}</Text>
                      {req.kind !== 'notify' ? <Text size="xs" truncate>{`${req.senderName} · ${senderRoleLabel(req.senderRole)}`}</Text> : null}
                    </Row>
                    <Row gap="xs" align="center">
                      {hasUsageTokens ? (
                        <Text size="xs" tone={req.usage?.hasUnpricedModels ? 'warning' : 'accent'}>
                          {`${formatTokenCount(req.usage!.total.total)} · ${formatCostUsd(req.usage!.costUsd, Boolean(req.usage!.hasUnpricedModels))}`}
                        </Text>
                      ) : null}
                      <Text size="xs" muted><RelativeTime at={req.createdAt} format="short" /></Text>
                      <Button size="xs" variant="ghost" icon="file-text" onPress={() => openConversation(req)}>{tr('Conversation', '会话')}</Button>
                    </Row>
                  </Row>
                  {req.promptSummary ? <Text size="xs" truncate>{req.promptSummary}</Text> : null}
                  {(() => {
                    const trace = relayTraceText(req, relayTotals.get(req.rootRequestId ?? req.requestId))
                    return trace ? <Text size="xs" muted truncate>{trace}</Text> : null
                  })()}
                  {req.relayError ? <Text size="xs" tone="warning" truncate>{tr('Handoff skipped: {0}', '转交未触发：{0}', req.relayError)}</Text> : null}
                  {req.errorMessage ? (
                    <Text size="xs" tone="danger" truncate>{req.errorMessage}</Text>
                  ) : req.deliveryError ? (
                    <Text size="xs" tone="warning" truncate>{req.deliveryError}</Text>
                  ) : req.answerPreview ? (
                    <Text size="xs" muted truncate>{req.answerPreview}</Text>
                  ) : null}
                  <RequestUsageDetails req={req} />
                </Stack>
              </Box>
            )
          })}

          {queryRes?.hasMore ? (
            <Row justify="center">
              <Button size="xs" variant="outline" disabled={loading} onPress={() => queryRequestsPage({ append: true })}>
                {loading ? tr('Loading…', '加载中…') : tr('Load more ({0} left)', '加载更多（剩余 {0} 条）', queryRes.total - items.length)}
              </Button>
            </Row>
          ) : null}
        </Stack>
      )}
    </Stack>
  )
}

export function ActivityView(props: { snapshot: BridgeSnapshot }) {
  const subView = read(activitySubViewAtom)
  return (
    <Stack gap="sm">
      <Row gap="xs" align="center">
        <Button
          size="xs"
          variant={subView === 'feed' ? 'solid' : 'outline'}
          tone={subView === 'feed' ? 'accent' : 'neutral'}
          icon="activity"
          onPress={() => setActivitySubView('feed')}
        >
          {tr('Requests', '请求流')}
        </Button>
        <Button
          size="xs"
          variant={subView === 'usage' ? 'solid' : 'outline'}
          tone={subView === 'usage' ? 'accent' : 'neutral'}
          icon="bar-chart-3"
          onPress={() => setActivitySubView('usage')}
        >
          {tr('Usage', '用量统计')}
        </Button>
      </Row>

      {subView === 'feed' ? (
        <RequestFeed snapshot={props.snapshot} />
      ) : (
        <UsageView snapshot={props.snapshot} />
      )}
    </Stack>
  )
}
