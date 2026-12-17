// Root declarative panel for Orca Feishu Bots (`feishu-bots`) with MECE 2-Tab + iOS Push/Pop navigation.
import { tr } from './i18n'
import { Badge, Button, EmptyState, Heading, IconButton, read, Row, Spinner, Stack, Tab, Tabs, type PanelContext } from 'orca'
import { migratePanelTab } from './types'
import { AddBotForm } from './panel/add-bot'
import { BotDetail, BotEditForm } from './panel/bot-detail'
import { BotList } from './panel/bot-list'
import { ConversationView } from './panel/conversation-view'
import { ActivityView } from './panel/request-feed'
import {
  activeTabAtom,
  openAddView,
  openToolsView,
  routeAtom,
  selectedBotIdAtom,
  setActiveTab,
  setupPanelState,
  snapshotAtom,
  updatePlugin,
  type PanelTab
} from './panel/state'
import { NoticeBanner } from './panel/subpage'
import { ToolsView } from './panel/tools-view'

export const setup = (ctx: PanelContext): void => setupPanelState(ctx)

export default function FeishuBotsPanel() {
  const snap = read(snapshotAtom)
  const rawTab = read(activeTabAtom)
  const tab: PanelTab = migratePanelTab(rawTab) ?? 'bots'
  const route = read(routeAtom)
  const selectedId = read(selectedBotIdAtom)

  if (!snap) return <Stack gap="sm" align="center"><Spinner label={tr('Loading Feishu Bots', '正在加载 Feishu Bots 状态')} /></Stack>

  const selectedBot = snap.bots.find((b) => b.id === selectedId) ?? snap.bots[0] ?? null
  const update = snap.setup.update
  const { totalBots, connectedBots } = snap.stats
  const onlineTone = totalBots === 0 ? 'neutral' : connectedBots === totalBots ? 'success' : 'warning'
  const retainedCount = snap.stats.retainedRequests ?? snap.recentRequests.length

  if (route === 'add') {
    return (
      <AddBotForm bots={snap.bots} localOrcaBots={snap.localOrcaBots} knownWebhookBots={snap.knownWebhookBots} registration={snap.registration} />
    )
  }

  if (route === 'tools') {
    return (
      <ToolsView snapshot={snap} />
    )
  }

  if (route === 'conversation') {
    return (
      <ConversationView snapshot={snap} />
    )
  }

  if (route === 'edit' && selectedBot) {
    return (
      <BotEditForm bot={selectedBot} localOrcaBots={snap.localOrcaBots} knownWebhookBots={snap.knownWebhookBots} />
    )
  }

  if (route === 'detail' && selectedBot) {
    return (
      <BotDetail
        bot={selectedBot}
        allBots={snap.bots}
        localOrcaBots={snap.localOrcaBots}
        knownWebhookBots={snap.knownWebhookBots}
        setup={snap.setup}
      />
    )
  }

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" wrap>
        <Row gap="xs" align="center">
          <Heading level={2}>Feishu Bots</Heading>
          <Badge tone={onlineTone}>{tr('{0}/{1} online', '{0}/{1} 在线', connectedBots, totalBots)}</Badge>
        </Row>
        <Row gap="xs" align="center">
          {update && (
            <Button size="xs" variant="outline" tone={update.status === 'failed' ? 'danger' : 'accent'}
              disabled={update.status === 'updating' || update.status === 'approval'} onPress={updatePlugin}>
              {update.status === 'updating' ? tr('Updating…', '更新中…')
                : update.status === 'approval' ? tr('Approve in Orca plugin settings', '请前往 Orca 插件设置审批')
                : update.reason === 'timeout' ? tr('Timed out. Retry', '更新超时，重试')
                : update.reason === 'network' ? tr('Network error. Retry', '网络异常，重试')
                : update.reason === 'launch' ? tr('CLI unavailable. Retry', '命令不可用，重试')
                : update.reason === 'invalid' ? tr('Invalid response. Retry', '返回异常，重试')
                : update.status === 'failed' ? tr('Update failed. Retry', '更新失败，重试')
                : tr('Update v{0}', '更新 v{0}', update.latestVersion)}
            </Button>
          )}
          <IconButton icon="add" label={tr('Add bot', '添加机器人')} tooltip={tr('Add bot', '添加机器人')} size="xs" variant="ghost" onPress={() => openAddView()} />
          <IconButton icon="settings" label={tr('Data and connections', '数据与连接工具')} tooltip={tr('Data and connections', '数据与连接工具')} size="xs" variant="ghost" onPress={openToolsView} />
        </Row>
      </Row>

      <NoticeBanner />

      {snap.bots.length === 0 ? (
        <EmptyState title={tr('No Feishu bots yet', '尚未添加飞书机器人')} icon="bot">
          <Row gap="xs" wrap>
            <Button size="sm" variant="solid" tone="accent" icon="zap" onPress={() => openAddView('one-click')}>{tr('Quick setup', '一键创建')}</Button>
            <Button size="sm" variant="outline" icon="settings" onPress={() => openAddView('manual')}>{tr('Manual setup', '手动接入')}</Button>
            <Button size="sm" variant="ghost" icon="upload" onPress={openToolsView}>{tr('Import configuration', '导入配置')}</Button>
          </Row>
        </EmptyState>
      ) : (
        <Tabs label={tr('Main view', '主视图')} value={tab} onChange={(v) => setActiveTab(v as PanelTab)}>
          <Tab value="bots" label={tr('Bots ({0})', '飞书智能体（{0}）', snap.bots.length)} icon="bot">
            <BotList bots={snap.bots} localOrcaBots={snap.localOrcaBots} selectedId={selectedBot?.id ?? null} />
          </Tab>
          <Tab value="activity" label={tr('Activity ({0})', '动态 ({0})', retainedCount)} icon="activity">
            <ActivityView snapshot={snap} />
          </Tab>
        </Tabs>
      )}
    </Stack>
  )
}
