// Activity Tab sub-view 2 (`用量统计` — Plan B): daily rollup summary, multi-dimension breakdowns, and refresh.
import { tr } from '../i18n'
import { Button, Card, EmptyState, KeyValue, read, Row, Select, Spinner, Stack, Text, type KeyValueItem } from 'orca'
import { formatCostUsd, formatTokenCount } from '../core/pricing'
import type { BridgeSnapshot, TimeRangePreset, UsageBreakdownRow, UsageSceneFilter } from '../types'
import {
  refreshUsageAttribution,
  updateUsageFilter,
  usageFilterAtom,
  usageLoadingAtom,
  usageRefreshingAtom,
  usageReportAtom
} from './state'

const TIME_RANGE_OPTIONS: readonly { value: TimeRangePreset; label: string }[] = [
  { value: 'today', get label() { return tr('Today', '今日') } },
  { value: '7d', get label() { return tr('Last 7 days', '近 7 天') } },
  { value: '30d', get label() { return tr('Last 30 days', '近 30 天') } },
  { value: 'all', get label() { return tr('All', '全部') } }
]

const SCENE_OPTIONS: readonly { value: UsageSceneFilter; label: string }[] = [
  { value: 'all', get label() { return tr('All chats', '全部场景') } },
  { value: 'p2p', get label() { return tr('Direct message', '私聊') } },
  { value: 'group', get label() { return tr('Group', '群聊') } },
  { value: 'group-owner-dm', get label() { return tr('Group → DM', '群聊→私聊') } }
]

function formatBreakdownValue(row: UsageBreakdownRow): string {
  const parts: string[] = []
  if (row.requests > 0) parts.push(tr('{0} calls', '{0} 次', row.requests))
  parts.push(`${formatTokenCount(row.totalTokens)} tok`)
  const cost = formatCostUsd(row.costUsd, row.hasUnpricedModels)
  if (cost !== '—' || row.hasUnpricedModels) parts.push(cost)
  return parts.join(' · ')
}

function BreakdownCard(props: { title: string; label: string; rows: readonly UsageBreakdownRow[] }) {
  if (props.rows.length === 0) return null
  const items: KeyValueItem[] = props.rows.slice(0, 12).map((row) => ({
    label: row.label,
    value: formatBreakdownValue(row)
  }))
  return (
    <Card title={props.title}>
      <KeyValue label={props.label} items={items} />
    </Card>
  )
}

export function UsageView(props: { snapshot: BridgeSnapshot }) {
  const filter = read(usageFilterAtom)
  const report = read(usageReportAtom)
  const loading = read(usageLoadingAtom)
  const refreshing = read(usageRefreshingAtom)
  const usageEnabled = props.snapshot.settings.enableUsageAttribution !== false

  const botOptions = [
    { value: 'all', label: tr('All bots', '全部机器人') },
    ...props.snapshot.bots.map((b) => ({ value: b.id, label: b.name }))
  ]

  return (
    <Stack gap="sm">
      <Row gap="xs" align="center" justify="between" wrap>
        <Row gap="xs" wrap>
          {TIME_RANGE_OPTIONS.map((opt) => (
            <Button
              key={opt.value}
              size="xs"
              variant={filter.timeRange === opt.value ? 'solid' : 'outline'}
              tone={filter.timeRange === opt.value ? 'accent' : 'neutral'}
              onPress={() => updateUsageFilter({ timeRange: opt.value })}
            >
              {opt.label}
            </Button>
          ))}
        </Row>
        <Button
          size="xs"
          variant="outline"
          icon="refresh"
          disabled={refreshing || !usageEnabled}
          onPress={refreshUsageAttribution}
        >
          {refreshing ? tr('Recalculating…', '补算中…') : tr('Recalculate usage', '刷新补算')}
        </Button>
      </Row>

      <Row gap="xs" wrap>
        <Select
          label={tr('Filter by Feishu bot', '按飞书机器人筛选')}
          labelHidden
          value={filter.botId}
          options={botOptions}
          onChange={(v) => updateUsageFilter({ botId: v })}
        />
        <Select
          label={tr('Filter by chat type', '按聊天场景筛选')}
          labelHidden
          value={filter.scene}
          options={SCENE_OPTIONS}
          onChange={(v) => updateUsageFilter({ scene: v as UsageSceneFilter })}
        />
      </Row>

      {loading && !report ? (
        <Stack gap="sm" align="center">
          <Spinner label={tr('Loading usage', '正在加载用量统计')} />
        </Stack>
      ) : !report || (report.totals.requests === 0 && report.totals.notifications === 0 && report.totals.tokens.total === 0) ? (
        usageEnabled ? (
          <EmptyState title={tr('No usage for this period', '当前范围内暂无用量记录')} description={tr('Choose a longer period or recalculate usage from the last 24 hours of local logs.', '可切换更长时间范围或点击「刷新补算」归因近 24h 本地日志。')} icon="bar-chart-3" />
        ) : (
          <EmptyState
            title={tr('Local usage attribution is off', '本地用量归因已关闭')}
            description={tr('Only the Feishu bridge is running. Enable local database and log scans in plugin settings or Data and connections.', '当前仅运行飞书桥接，不扫描 Orca 数据库与本地会话日志。可在插件设置或「数据与连接工具」中开启。')}
            icon="bar-chart-3"
          />
        )
      ) : (
        <Stack gap="sm">
          {!usageEnabled ? (
            <Text size="xs" muted>{tr('Usage attribution is off. Showing saved totals only.', '本地用量归因已关闭，以下仅展示历史已保存统计。')}</Text>
          ) : null}
          <Card title={tr('Summary', '核心汇总')}>
            <Stack gap="xs">
              <KeyValue
                label={tr('Usage overview', '用量总览')}
                items={[
                  {
                    label: tr('Requests', '请求统计'),
                    value: tr(
                      '{0} requests (completed {1} · failed or timed out {2}{3})',
                      '{0} 请求（完成 {1} · 失败/超时 {2}{3}）',
                      report.totals.requests,
                      report.totals.completed,
                      report.totals.failedOrTimeout,
                      report.totals.notifications > 0 ? tr(' · notifications {0}', ' · 推送 {0}', report.totals.notifications) : ''
                    )
                  },
                  {
                    label: tr('Total tokens', '总 Token'),
                    value: tr(
                      '{0} (input {1} / output {2} / cache read {3} / write {4})',
                      '{0}（输入 {1} / 输出 {2} / 缓存读 {3} / 缓存写 {4}）',
                      formatTokenCount(report.totals.tokens.total),
                      formatTokenCount(report.totals.tokens.input),
                      formatTokenCount(report.totals.tokens.output),
                      formatTokenCount(report.totals.tokens.cacheRead),
                      formatTokenCount(report.totals.tokens.cacheWrite)
                    )
                  },
                  {
                    label: tr('Primary / downstream', '主 Bot / 下游'),
                    value:
                      report.totals.tokens.total > 0
                        ? tr(
                          'Primary {0} ({1}%) · downstream {2} ({3}%)',
                          '主 {0} ({1}%) · 下游 {2} ({3}%)',
                          formatTokenCount(report.totals.primaryTokens),
                          Math.round((report.totals.primaryTokens / report.totals.tokens.total) * 100),
                          formatTokenCount(report.totals.downstreamTokens),
                          Math.round((report.totals.downstreamTokens / report.totals.tokens.total) * 100)
                        )
                        : '0 / 0'
                  },
                  {
                    label: tr('Estimated cost', '官方估算参考价'),
                    value: formatCostUsd(
                      report.totals.costUsd === 0 && report.totals.hasUnpricedModels ? null : report.totals.costUsd,
                      report.totals.hasUnpricedModels
                    ),
                    tone: report.totals.hasUnpricedModels ? 'warning' : 'accent'
                  }
                ]}
              />
              <Text size="xs" muted>
                {tr('Based on public API prices ({0}, {1}){2}.', '按官方公开 API 价目表（{0}，{1}）估算{2}。', report.pricingVersion, report.currency, report.totals.hasUnpricedModels
                    ? tr('. Tokens excluded for missing prices: {0}', '；含 {0} 未公开定价模型 Token 未计价', formatTokenCount(report.totals.unpricedTokens))
                    : '')}
              </Text>
            </Stack>
          </Card>

          <BreakdownCard title={tr('By bot', '按机器人汇总')} label={tr('Usage by bot', '按机器人用量')} rows={report.byBot} />
          {report.byTargetBot.length > 1 ? (
            <BreakdownCard title={tr('By target Orca Bot', '按目标 Orca Bot 汇总')} label={tr('Usage by target', '按目标 Bot 用量')} rows={report.byTargetBot} />
          ) : null}
          <BreakdownCard title={tr('By chat type', '按聊天场景汇总')} label={tr('Usage by chat type', '按场景用量')} rows={report.byScene} />
          <BreakdownCard title={tr('By model', '按模型汇总')} label={tr('Usage by model', '按模型用量')} rows={report.byModel} />

          {report.byDay.length > 0 ? (
            <Card title={tr('Daily trend', '按天趋势')}>
              <KeyValue
                label={tr('Daily usage', '每日用量趋势')}
                items={report.byDay.slice(0, 14).map((d) => ({
                  label: d.date,
                  value: tr('{0} requests · {1} tok · {2}', '{0} 请求 · {1} tok · {2}', d.requests, formatTokenCount(d.totalTokens), formatCostUsd(
                    d.costUsd === 0 && d.hasUnpricedModels ? null : d.costUsd,
                    d.hasUnpricedModels
                  ))
                }))}
              />
            </Card>
          ) : null}
        </Stack>
      )}
    </Stack>
  )
}
