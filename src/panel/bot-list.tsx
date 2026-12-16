// Clean MECE Bot List for Tab 1 (`机器人`): exception-first summary + max 1 status per bot.
import { tr } from '../i18n'
import { Badge, Button, Callout, List, ListItem, read, Row, Stack, Text, type Tone } from 'orca'
import { resolveAgentPlatform } from '../core/agent-platforms'
import type { BotProfileSnapshot, LocalOrcaBot } from '../types'
import { busyAtom, openBotDetail, reconnectBot } from './state'

const CONN_BADGES: Record<BotProfileSnapshot['connection']['state'], { label: string; tone: Tone }> = {
  connected: { get label() { return tr('Online', '在线') }, tone: 'success' },
  connecting: { get label() { return tr('Connecting', '连接中') }, tone: 'warning' },
  error: { get label() { return tr('Connection error', '连接异常') }, tone: 'danger' },
  offline: { get label() { return tr('Disconnected', '已断开') }, tone: 'neutral' }
}

const OWNER_BADGES: Record<BotProfileSnapshot['ownerStatus'], { label: string; tone: Tone }> = {
  paired: { get label() { return tr('Paired', '已认主') }, tone: 'success' },
  awaiting_first_dm: { get label() { return tr('Awaiting DM', '待私聊确认') }, tone: 'warning' },
  unpaired: { get label() { return tr('Unpaired', '未认主') }, tone: 'neutral' }
}

export const connectionBadge = (state: BotProfileSnapshot['connection']['state']) => CONN_BADGES[state]
export const ownerBadge = (status: BotProfileSnapshot['ownerStatus']) => OWNER_BADGES[status]

type BotPrimaryStatus =
  | { kind: 'badge'; label: string; tone: Tone; needsAttention: boolean }
  | { kind: 'text'; label: string; tone: Tone; needsAttention: false }

export function resolveBotPrimaryStatus(bot: BotProfileSnapshot): BotPrimaryStatus {
  if (!bot.hasAppSecret) return { kind: 'badge', label: tr('Secret required', '待补 Secret'), tone: 'warning', needsAttention: true }
  if (bot.connection.state === 'error') return { kind: 'badge', label: tr('Connection error', '连接异常'), tone: 'danger', needsAttention: true }
  if (bot.ownerStatus !== 'paired') return { kind: 'badge', label: tr('Pairing needed', '待认主'), tone: 'warning', needsAttention: true }
  if (!bot.webhookUrlPreview) return { kind: 'badge', label: tr('Setup needed', '待接入'), tone: 'warning', needsAttention: true }
  if (bot.connection.state === 'connecting') return { kind: 'badge', label: tr('Connecting', '连接中'), tone: 'warning', needsAttention: false }
  if (bot.connection.state === 'offline') return { kind: 'badge', label: tr('Disconnected', '已断开'), tone: 'neutral', needsAttention: true }
  if (bot.stats.inFlight > 0) return { kind: 'text', label: tr('{0} active', '{0} 处理中', bot.stats.inFlight), tone: 'accent', needsAttention: false }
  return { kind: 'badge', label: tr('Online', '在线'), tone: 'success', needsAttention: false }
}

export function BotList(props: {
  bots: readonly BotProfileSnapshot[]
  localOrcaBots?: readonly LocalOrcaBot[]
  selectedId: string | null
}) {
  const busy = read(busyAtom)
  const localBots = props.localOrcaBots ?? []
  const platformByTarget = new Map<string, string>()
  for (const lb of localBots) {
    if (lb.agent?.trim()) {
      platformByTarget.set(lb.name.toLowerCase(), resolveAgentPlatform(lb.agent).label)
    }
  }

  const issueBots = props.bots.filter((b) => resolveBotPrimaryStatus(b).needsAttention)
  const firstIssueBot = issueBots[0]
  const disconnectedOnly =
    issueBots.length > 0 &&
    issueBots.every((b) => b.hasAppSecret && b.ownerStatus === 'paired' && Boolean(b.webhookUrlPreview) && (b.connection.state === 'offline' || b.connection.state === 'error'))

  return (
    <Stack gap="sm">
      {firstIssueBot ? (
        <Callout tone="warning" icon="warning">
          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs">
              {issueBots.length === 1
                ? tr('{0}: {1}', '「{0}」{1}', firstIssueBot.name, resolveBotPrimaryStatus(firstIssueBot).label)
                : tr('Bots needing attention: {0} · First: {1}', '{0} 个机器人待处理（首个：{1}）', issueBots.length, firstIssueBot.name)}
            </Text>
            <Row gap="xs">
              {disconnectedOnly ? (
                <Button size="xs" variant="outline" disabled={busy} onPress={() => reconnectBot()}>
                  {tr('Reconnect', '重连')}
                </Button>
              ) : null}
              <Button size="xs" variant="outline" onPress={() => openBotDetail(firstIssueBot.id)}>
                {tr('Review', '查看处理')}
              </Button>
            </Row>
          </Row>
        </Callout>
      ) : null}

      <List label={tr('Feishu bots', '飞书机器人列表')}>
        {props.bots.map((bot) => {
          const status = resolveBotPrimaryStatus(bot)
          const platformLabel = platformByTarget.get(bot.targetBot.trim().toLowerCase())
          const description = platformLabel ? tr('Linked to {0} · {1}', '绑定 {0} · {1}', bot.targetBot, platformLabel) : tr('Linked to {0}', '绑定 {0}', bot.targetBot)
          return (
            <ListItem
              key={bot.id}
              title={bot.name}
              description={description}
              icon="bot"
              current={bot.id === props.selectedId}
              onPress={() => openBotDetail(bot.id)}
            >
              {status.kind === 'badge' ? (
                <Badge tone={status.tone}>{status.label}</Badge>
              ) : (
                <Text size="xs" tone={status.tone}>{status.label}</Text>
              )}
            </ListItem>
          )
        })}
      </List>
    </Stack>
  )
}
