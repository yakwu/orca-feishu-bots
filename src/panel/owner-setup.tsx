// Semantic Collapsible sections for Bot Detail: (1) 访问与认主, (3) 接入向导与技术信息.
import { tr } from '../i18n'
import { Badge, Button, Code, CodeView, Collapsible, Input, KeyValue, read, RelativeTime, Row, Select, Stack, Text, type KeyValueItem } from 'orca'
import {
  buildAutomationCommand,
  buildBotSetupChecklist,
  buildMcpToolCommand,
  buildStreamableHttpMcpEndpoint
} from '../core/setup-commands'
import { DEFAULT_SESSION_MODE, type BotProfileSnapshot, type SetupSnapshot } from '../types'
import { ownerBadge } from './bot-list'
import {
  busyAtom,
  copyOwnerFrom,
  draftsAtom,
  generatePairingCode,
  refreshBotInfo,
  revokeOwner,
  saveOwnerName,
  setCopyOwnerSource,
  updateOwnerNameDraft
} from './state'

export function AccessAndOwnerSection(props: {
  bot: BotProfileSnapshot
  allBots: readonly BotProfileSnapshot[]
}) {
  const { bot, allBots } = props
  const busy = read(busyAtom)
  const { copyOwnerSource: copySource, ownerName: ownerNameDraft } = read(draftsAtom)
  const owner = bot.ownerPairing
  const ownerState = ownerBadge(bot.ownerStatus)

  const copyCandidates = allBots.filter(
    (other) => other.id !== bot.id && other.domain === bot.domain && other.ownerStatus === 'paired' && Boolean(other.ownerPairing.ownerUnionId)
  )
  const ownerItems: KeyValueItem[] = [
    { label: tr('Pairing', '认主状态'), value: ownerState.label, tone: ownerState.tone },
    ...(owner.ownerOpenId ? [{ label: 'Owner ID', value: owner.ownerOpenId, code: true }] : []),
    ...(owner.ownerName ? [{ label: tr('Display name', '称呼'), value: owner.ownerName }] : []),
    ...(bot.ownerStatus === 'awaiting_first_dm'
      ? [{ label: tr('Verification', '校验方式'), value: owner.copiedFromBotId ? tr('Shared tenant union_id (confirm by DM)', '同租户 union_id 复用（首次私聊确认）') : tr('Quick setup (confirm by DM)', '一键创建预绑定（首次私聊确认）') }]
      : []),
    { label: tr('Skip mentions in allowed groups', '白名单群免 @ 触发'), value: bot.allowGroupPrefixWithoutMention ? tr('Enabled (owner only)', '已开启（仅 Owner）') : tr('Off (mention required)', '关闭（需 @ 机器人）') }
  ]

  return (
    <Collapsible title={tr('Access and pairing', '访问与认主')} defaultOpen={bot.ownerStatus !== 'paired'}>
      <Stack gap="sm">
        <KeyValue label={tr('Owner status', 'Owner 状态')} items={ownerItems} />
        {owner.pendingCode ? (
          <Row gap="xs" align="center" wrap>
            <Text size="xs">{tr('Send by DM:', '私聊发送：')}</Text>
            <Code>{`/pair ${owner.pendingCode.code}`}</Code>
            <Text size="xs" muted>{tr('Expires', '过期')} <RelativeTime at={owner.pendingCode.expiresAt} format="short" /></Text>
          </Row>
        ) : null}
        <Row gap="xs" wrap>
          <Button size="xs" variant="outline" disabled={busy} onPress={() => generatePairingCode(bot.id)}>{tr('Generate pairing code', '生成配对码')}</Button>
          {bot.ownerStatus !== 'unpaired' ? (
            <Button size="xs" variant="ghost" tone="danger" disabled={busy} onPress={() => revokeOwner(bot.id)}>{tr('Unpair', '撤销认主')}</Button>
          ) : null}
        </Row>
        {bot.ownerStatus !== 'paired' && copyCandidates.length > 0 ? (
          <Row gap="xs" align="end">
            <Select
              label={tr('Reuse owner from this tenant', '复用同租户 Owner')}
              value={copySource || undefined}
              placeholder={tr('Choose a paired bot', '选择已认主机器人')}
              options={copyCandidates.map((b) => ({ value: b.id, label: `${b.name} (${b.targetBot})` }))}
              onChange={setCopyOwnerSource}
            />
            <Button size="xs" variant="outline" disabled={busy || !copySource} onPress={() => copyOwnerFrom(copySource, bot.id)}>{tr('Reuse', '复用')}</Button>
          </Row>
        ) : null}
        {bot.ownerStatus === 'paired' ? (
          <Row gap="xs" align="end">
            <Input label={tr('Owner display name', 'Owner 称呼')} value={ownerNameDraft} placeholder={owner.ownerName || 'Owner'} onChange={updateOwnerNameDraft} />
            <Button size="xs" variant="outline" disabled={busy || !ownerNameDraft.trim()} onPress={() => saveOwnerName(bot.id)}>{tr('Update', '更新')}</Button>
          </Row>
        ) : null}
      </Stack>
    </Collapsible>
  )
}

export function SetupAndTechSection(props: {
  bot: BotProfileSnapshot
  setup: SetupSnapshot
}) {
  const { bot, setup } = props
  const busy = read(busyAtom)
  const checklist = buildBotSetupChecklist(bot, setup)
  const techItems: KeyValueItem[] = [
    { label: 'App ID', value: bot.appId, code: true },
    {
      label: 'Bot Open ID',
      value:
        bot.connection.botOpenId ??
        (bot.connection.botInfoStatus === 'retrying'
          ? tr('Retrying ({0})', '重试中 ({0})', bot.connection.botInfoRetryCount)
          : bot.connection.botInfoStatus === 'error'
            ? tr('Lookup failed', '获取失败')
            : tr('Waiting for connection', '待连接')),
      code: Boolean(bot.connection.botOpenId),
      tone: bot.connection.botInfoStatus === 'error' ? 'danger' : undefined
    },
    { label: tr('Session mode', '会话模式'), value: (bot.sessionMode ?? DEFAULT_SESSION_MODE) === 'new' ? tr('New session (--runs-in new)', '每次新建 (--runs-in new)') : tr('Reuse session (--runs-in chat)', '热会话复用 (--runs-in chat)') },
    {
      label: tr('Fast route', '轻量快路由'),
      value: bot.fastWebhookConfigured ? (bot.fastWebhookUrlPreview || tr('Configured', '已配置')) : tr('Unconfigured', '未配置'),
      tone: bot.fastWebhookConfigured ? 'success' : undefined,
      code: Boolean(bot.fastWebhookConfigured)
    }
  ]

  return (
    <Collapsible title={tr('Setup guide and technical details', '接入向导与技术信息')} defaultOpen={!checklist.every((step) => step.done)}>
      <Stack gap="sm">
        <Row gap="xs" wrap>
          {checklist.map((step) => (
            <Badge key={step.id} tone={step.done ? 'success' : 'neutral'}>{step.label}</Badge>
          ))}
        </Row>
        <CodeView label={tr('1. Add the MCP callback tool (stdio proxy)', '1. 挂载 MCP 回传工具（stdio 代理）')} language="bash" code={buildMcpToolCommand(setup.mcpBridgePath, bot.targetBot)} wrap />
        <Text size="xs" muted>
          {tr('Stable path: ~/.orca-feishu-bots/mcp-bridge.ts. Streamable HTTP:', '固定入口 ~/.orca-feishu-bots/mcp-bridge.ts；亦支持直连 Streamable HTTP')} {buildStreamableHttpMcpEndpoint(setup.callbackUrl)}
        </Text>
        <CodeView label={tr('2. Create a webhook automation', '2. 创建 Webhook Automation')} language="bash" code={buildAutomationCommand(bot.targetBot, bot.sessionMode)} wrap />
        <KeyValue label={tr('Identifiers', '技术标识')} items={techItems} />
        <Row justify="end">
          <Button
            size="xs"
            variant="ghost"
            icon="refresh"
            disabled={busy || bot.connection.state !== 'connected'}
            onPress={() => refreshBotInfo(bot.id)}
          >
            {tr('Refresh Open ID', '刷新 Open ID')}
          </Button>
        </Row>
      </Stack>
    </Collapsible>
  )
}
