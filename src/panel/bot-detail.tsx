// iOS Push/Pop Bot Detail & Layered Edit Form. Zero Node built-ins.
import { tr } from '../i18n'
import {
  Badge,
  Button,
  Callout,
  Card,
  Checkbox,
  Collapsible,
  IconButton,
  Input,
  KeyValue,
  read,
  RelativeTime,
  Row,
  Select,
  set,
  Stack,
  Switch,
  Text,
  Textarea,
  type KeyValueItem
} from 'orca'
import { lookupKnownWebhookBot } from '../core/routes'
import {
  DEFAULT_SESSION_MODE,
  type BotProfileSnapshot,
  type BotSessionMode,
  type GroupReplyMode,
  type GroupTriggerPolicy,
  type KnownWebhookBotInfo,
  type LocalOrcaBot,
  type SetupSnapshot
} from '../types'
import { connectionBadge } from './bot-list'
import { DOMAIN_OPTIONS, OrcaBotPicker, WebhookField } from './orca-bot-picker'
import { AccessAndOwnerSection, SetupAndTechSection } from './owner-setup'
import {
  busyAtom,
  cancelEditMode,
  confirmDeleteBotIdAtom,
  deleteBot,
  disconnectBot,
  draftsAtom,
  EMPTY_ROUTE_DRAFT,
  enterEditMode,
  generatePairingCode,
  goBackToRoot,
  reconnectBot,
  refreshingOrcaBotsAtom,
  refreshOrcaBots,
  removeSecondaryRoute,
  resetEditDraft,
  submitAddSecondaryRoute,
  submitUpdateBot,
  updateEditDraft,
  updateRouteDraft
} from './state'

const GROUP_REPLY_OPTIONS = [
  { value: 'in-place', get label() { return tr('Reply in group (default)', '群内直接引用回复（默认）') } },
  { value: 'thread', get label() { return tr('Reply in thread', '以话题回复') } },
  { value: 'owner-dm', get label() { return tr('DM the owner (private)', 'Owner 私聊回复（群内不留痕）') } }
] as const

const SESSION_MODE_OPTIONS = [
  { value: 'chat', get label() { return tr('Reuse session: --runs-in chat (default)', '热会话复用 --runs-in chat（默认）') } },
  { value: 'new', get label() { return tr('New session: --runs-in new', '每次新建会话 --runs-in new') } }
] as const

export function BotEditForm(props: {
  bot: BotProfileSnapshot
  localOrcaBots: readonly LocalOrcaBot[]
  knownWebhookBots: Record<string, KnownWebhookBotInfo>
}) {
  const { bot, localOrcaBots, knownWebhookBots } = props
  const busy = read(busyAtom)
  const refreshingBots = read(refreshingOrcaBotsAtom)
  const drafts = read(draftsAtom)
  const draft = drafts.edit
  const primaryRouteConfigured = Boolean(bot.webhookUrlPreview)
  const targetChanged = Boolean(draft.targetBot.trim()) && draft.targetBot.trim().toLowerCase() !== bot.targetBot.trim().toLowerCase()
  const knownWebhook = lookupKnownWebhookBot(knownWebhookBots, draft.targetBot)
  const willReuse = Boolean(knownWebhook && !draft.clearWebhook && !draft.webhookUrl.trim() && (targetChanged || !primaryRouteConfigured))

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Button size="xs" variant="ghost" disabled={busy} onPress={cancelEditMode}>{tr('← Cancel', '← 取消')}</Button>
        <Text size="sm" weight="semibold" truncate>{tr('Edit · {0}', '编辑 · {0}', bot.name)}</Text>
        <Row gap="xs">
          <Button size="xs" variant="ghost" disabled={busy} onPress={() => resetEditDraft(bot)}>{tr('Reset', '重置')}</Button>
          <Button size="xs" variant="solid" tone="accent" disabled={busy} onPress={() => submitUpdateBot(bot.id)}>{tr('Save', '保存')}</Button>
        </Row>
      </Row>

      {drafts.restored.edit ? <Text size="xs" muted>{tr('Draft restored', '已恢复未保存草稿')}</Text> : null}

      <Card title={tr('Connection', '基本连接')}>
        <Stack gap="sm">
          <Input label={tr('Display name', '展示名称')} value={draft.name} onChange={(v) => updateEditDraft((d) => ({ ...d, name: v }))} />
          <OrcaBotPicker
            label={tr('Orca Bot', '绑定 Orca Bot')}
            value={draft.targetBot}
            customMode={Boolean(draft.targetBotCustom)}
            localOrcaBots={localOrcaBots}
            knownWebhookBots={knownWebhookBots}
            refreshing={refreshingBots}
            onChange={(name, custom) => updateEditDraft((d) => ({ ...d, targetBot: name, targetBotCustom: custom }))}
            onRefresh={refreshOrcaBots}
          />
          <WebhookField
            label={tr('Orca webhook URL (leave blank to keep)', 'Orca Webhook URL（留空保持不变）')}
            value={draft.webhookUrl}
            knownWebhook={knownWebhook}
            showReuseHint={willReuse}
            fallbackPlaceholder={primaryRouteConfigured ? tr('Current: {0}', '当前: {0}', bot.webhookUrlPreview) : 'https://...'}
            disabled={draft.clearWebhook}
            onChange={(v) => updateEditDraft((d) => ({ ...d, webhookUrl: v }))}
          />
          {primaryRouteConfigured ? (
            <Checkbox
              label={tr('Clear saved webhook URL', '清空已保存的 Webhook URL')}
              checked={draft.clearWebhook}
              onChange={(v) => updateEditDraft((d) => ({ ...d, clearWebhook: v, webhookUrl: v ? '' : d.webhookUrl }))}
            />
          ) : null}
          <Input label="Feishu App ID" value={draft.appId} placeholder="cli_xxxx" onChange={(v) => updateEditDraft((d) => ({ ...d, appId: v }))} />
          <Input
            label={bot.hasAppSecret ? tr('App Secret (leave blank to keep)', 'App Secret（留空保持不变）') : tr('App Secret (required to connect)', 'App Secret（补填后即可连接）')}
            type="password"
            value={draft.appSecret}
            placeholder={bot.hasAppSecret ? tr('Encrypted. Leave blank to keep.', '已加密保存，留空不修改') : tr('Enter Feishu App Secret', '输入飞书应用 App Secret')}
            onChange={(v) => updateEditDraft((d) => ({ ...d, appSecret: v }))}
          />
          <Select label={tr('Region', '开放平台区域')} value={draft.domain} options={DOMAIN_OPTIONS} onChange={(v) => updateEditDraft((d) => ({ ...d, domain: v }))} />
        </Stack>
      </Card>

      <Collapsible title={tr('Advanced (groups, sessions and routing)', '高级选项（群策略・会话模式・快路由）')} defaultOpen={false}>
        <Stack gap="sm">
          <Select
            label={tr('Group replies', '群聊回复模式')}
            value={draft.groupReplyMode}
            options={GROUP_REPLY_OPTIONS}
            onChange={(v) => updateEditDraft((d) => ({ ...d, groupReplyMode: v as GroupReplyMode }))}
          />
          <Textarea
            label={tr('Allowed group chat IDs (commas or new lines)', '白名单群 Chat ID（逗号或换行分隔）')}
            value={draft.allowedChatIds}
            placeholder="oc_xxxx"
            rows={2}
            onChange={(v) => updateEditDraft((d) => ({ ...d, allowedChatIds: v }))}
          />
          {draft.groupReplyMode === 'owner-dm' ? (
            <Text size="xs" muted>{tr('Only the owner can trigger private replies. Reply in the group to restore member access.', '私聊回复仅限 Owner 触发，其他成员的 @ 将被忽略。切回群内回复后恢复群聊策略。')}</Text>
          ) : (
            <Stack gap="xs">
              <Select
                label={tr('Who can use this bot in allowed groups', '白名单群触发权限')}
                value={draft.groupTriggerPolicy ?? 'owner-only'}
                options={[
                  { value: 'owner-only', label: tr('Owner only', '仅 Owner') },
                  { value: 'allowed-members', label: tr('Owner and selected members', 'Owner 和指定成员') },
                  { value: 'all-members', label: tr('Everyone in the group', '群内全员') }
                ]}
                onChange={(v) => updateEditDraft((d) => ({ ...d, groupTriggerPolicy: v as GroupTriggerPolicy }))}
              />
              {draft.groupTriggerPolicy === 'allowed-members' ? (
                <Textarea label={tr('Member open_id values (commas or new lines)', '成员 open_id（逗号或换行分隔）')} rows={2} placeholder="ou_xxxx"
                  value={draft.allowedMemberOpenIds ?? ''}
                  onChange={(v) => updateEditDraft((d) => ({ ...d, allowedMemberOpenIds: v }))} />
              ) : null}
              <Text size="xs" muted>{tr('Members must mention the bot. Only the owner can use DMs, local commands and group relay.', '成员需 @ 机器人。私聊、本地命令和群接力仅限 Owner。')}</Text>
            </Stack>
          )}
          <Switch
            label={tr('Let the owner use /<BotName> without a mention in allowed groups', '白名单群内允许 Owner 免 @ 直接 /<BotName> 触发')}
            checked={draft.allowGroupPrefixWithoutMention}
            onChange={(v) => updateEditDraft((d) => ({ ...d, allowGroupPrefixWithoutMention: v }))}
          />
          <Select
            label={tr('Automation session mode', 'Automation 会话模式')}
            value={draft.sessionMode ?? DEFAULT_SESSION_MODE}
            options={SESSION_MODE_OPTIONS}
            onChange={(v) => updateEditDraft((d) => ({ ...d, sessionMode: v as BotSessionMode }))}
          />
          <Input
            label={tr('Fast route webhook URL (optional, leave blank to keep)', '轻量快模型 Webhook URL（可选，留空保持不变）')}
            value={draft.fastWebhookUrl ?? ''}
            placeholder={bot.fastWebhookConfigured ? tr('Current: {0}', '当前: {0}', bot.fastWebhookUrlPreview) : tr('https://… (forwarded summaries and brief messages)', 'https://...（自动分流纯转发摘要与短文本轻消息）')}
            disabled={Boolean(draft.clearFastWebhook)}
            onChange={(v) => updateEditDraft((d) => ({ ...d, fastWebhookUrl: v }))}
          />
          {bot.fastWebhookConfigured ? (
            <Checkbox
              label={tr('Clear saved fast route URL', '清空已保存的轻量 Webhook URL')}
              checked={Boolean(draft.clearFastWebhook)}
              onChange={(v) => updateEditDraft((d) => ({ ...d, clearFastWebhook: v, fastWebhookUrl: v ? '' : d.fastWebhookUrl }))}
            />
          ) : null}
          <Switch
            label={tr('Connect on startup', '启动时自动连接')}
            checked={draft.autoConnect}
            onChange={(v) => updateEditDraft((d) => ({ ...d, autoConnect: v }))}
          />
        </Stack>
      </Collapsible>
    </Stack>
  )
}

export function BotDetail(props: {
  bot: BotProfileSnapshot
  allBots: readonly BotProfileSnapshot[]
  localOrcaBots: readonly LocalOrcaBot[]
  knownWebhookBots: Record<string, KnownWebhookBotInfo>
  setup: SetupSnapshot
}) {
  const { bot, allBots, localOrcaBots, knownWebhookBots, setup } = props
  const busy = read(busyAtom)
  const refreshingBots = read(refreshingOrcaBotsAtom)
  const drafts = read(draftsAtom)
  const confirmingDelete = read(confirmDeleteBotIdAtom) === bot.id
  const primaryRouteConfigured = Boolean(bot.webhookUrlPreview)

  const conn = bot.hasAppSecret
    ? connectionBadge(bot.connection.state)
    : { label: tr('Secret required', '待补 Secret'), tone: 'warning' as const }

  const ownerSummary =
    bot.ownerStatus === 'paired'
      ? (bot.ownerPairing.ownerName ? tr('Paired · {0}', '已认主 · {0}', bot.ownerPairing.ownerName) : tr('Paired', '已认主'))
      : bot.ownerStatus === 'awaiting_first_dm'
        ? tr('Awaiting DM', '待私聊确认')
        : tr('Unpaired', '未认主')

  const members = bot.groupTriggerPolicy === 'all-members' ? tr('Everyone', '全员') : bot.groupTriggerPolicy === 'allowed-members' ? tr('Selected members and owner', '指定成员及 Owner') : tr('Owner only', '仅 Owner')
  const groupReplies = bot.groupReplyMode === 'thread'
    ? tr('Thread replies · {0}', '以话题回复 · {0}', members)
    : tr('Group replies · {0}', '群内引用回复 · {0}', members)
  const groupPolicySummary = `${bot.groupReplyMode === 'owner-dm' ? tr('Owner DM only', '仅 Owner 私聊') : groupReplies} · ${
    bot.allowedChatIds.length > 0 ? tr('Allowed groups: {0}', '{0} 个白名单群', bot.allowedChatIds.length) : tr('No allowed groups', '未设白名单')
  }`

  const summaryItems: KeyValueItem[] = [
    { label: tr('Platform', '开放平台'), value: bot.domain.includes('larksuite.com') ? 'Lark' : 'Feishu' },
    { label: tr('Orca Bot', '绑定 Orca Bot'), value: bot.targetBot, code: true },
    {
      label: tr('Owner pairing', 'Owner 认主'),
      value: ownerSummary,
      tone: bot.ownerStatus === 'paired' ? 'success' : 'warning'
    },
    { label: tr('Group access', '群聊策略'), value: groupPolicySummary },
    {
      label: tr('Orca setup', 'Orca 接入'),
      value: primaryRouteConfigured ? tr('Webhook ready', 'Webhook 已就绪') : tr('Pending setup', '待配置'),
      tone: primaryRouteConfigured ? 'success' : 'warning'
    }
  ]

  // Smart Action Banner: strictly at most 1 highest-priority banner; 0 when fully ready.
  const renderSmartBanner = () => {
    if (!bot.hasAppSecret) {
      return (
        <Callout tone="warning" icon="warning">
          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs">{tr('Enter the App Secret to connect to Feishu.', '待补填 App Secret 后方可建立飞书长连接。')}</Text>
            <Button size="xs" variant="outline" icon="edit" disabled={busy} onPress={() => enterEditMode(bot)}>{tr('Add secret', '补填 Secret')}</Button>
          </Row>
        </Callout>
      )
    }
    if (bot.connection.error) {
      return (
        <Callout tone="danger" icon="error">
          <Text size="xs">{bot.connection.error}</Text>
        </Callout>
      )
    }
    if (bot.ownerStatus !== 'paired') {
      return (
        <Callout tone="warning" icon="warning">
          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs">{tr('Pair an owner to start receiving messages.', '尚未完成 Owner 认主，飞书消息暂不响应。')}</Text>
            <Button size="xs" variant="outline" disabled={busy} onPress={() => generatePairingCode(bot.id)}>{tr('Generate pairing code', '生成配对码')}</Button>
          </Row>
        </Callout>
      )
    }
    if (!primaryRouteConfigured) {
      return (
        <Callout tone="warning" icon="warning">
          <Row justify="between" align="center" gap="xs" wrap>
            <Text size="xs">{tr('Follow the setup guide below to configure the Orca webhook.', '尚未配置 Orca Webhook，请参照下方接入向导完成配置。')}</Text>
            <Button size="xs" variant="outline" icon="edit" disabled={busy} onPress={() => enterEditMode(bot)}>{tr('Set up webhook', '配置 Webhook')}</Button>
          </Row>
        </Callout>
      )
    }
    return null
  }

  const secondaryRoutes = bot.routes.filter((r) => !r.isDefault)
  const routeDraft = drafts.route.botId === bot.id ? drafts.route : { ...EMPTY_ROUTE_DRAFT, botId: bot.id }
  const hasActiveRouteDraft = Boolean(routeDraft.routeName.trim() || routeDraft.routeNameCustom || routeDraft.webhookUrl.trim())
  const knownRouteWebhook = lookupKnownWebhookBot(knownWebhookBots, routeDraft.routeName)
  const willReuseRoute = Boolean(knownRouteWebhook && !routeDraft.webhookUrl.trim())
  const canSubmitRoute = Boolean(routeDraft.routeName.trim() && (routeDraft.webhookUrl.trim() || willReuseRoute))

  return (
    <Stack gap="sm">
      <Row justify="between" align="center" gap="xs">
        <Button size="xs" variant="ghost" onPress={goBackToRoot}>{tr('← Bots', '← 机器人')}</Button>
        <Button size="xs" variant="outline" icon="edit" disabled={busy} onPress={() => enterEditMode(bot)}>{tr('Edit', '编辑')}</Button>
      </Row>

      <Card>
        <Stack gap="sm">
          <Row justify="between" align="center" gap="xs" wrap>
            <Stack gap="none">
              <Row gap="xs" align="center" wrap>
                <Text weight="semibold">{bot.name}</Text>
                <Badge tone={conn.tone}>{conn.label}</Badge>
              </Row>
              <Row gap="xs" align="center" wrap>
                <Text size="xs" muted>{tr('Linked to {0}', '绑定 {0}', bot.targetBot)}</Text>
                {bot.connection.lastEventAt ? (
                  <Text size="xs" muted>{tr('· Last event', '· 最近事件')} <RelativeTime at={bot.connection.lastEventAt} format="short" /></Text>
                ) : null}
              </Row>
            </Stack>
            {bot.connection.state === 'connected' || bot.connection.state === 'connecting' ? (
              <Button size="xs" variant="outline" icon="stop" disabled={busy} onPress={() => disconnectBot(bot.id)}>{tr('Disconnect', '断开')}</Button>
            ) : (
              <Button
                size="xs"
                variant="solid"
                tone="accent"
                icon="play"
                disabled={busy || !bot.hasAppSecret}
                tooltip={!bot.hasAppSecret ? tr('Enter the App Secret in Edit first', '请先编辑补填 App Secret') : undefined}
                onPress={() => reconnectBot(bot.id)}
              >
                {tr('Connect', '连接')}
              </Button>
            )}
          </Row>

          {renderSmartBanner()}

          <KeyValue label={tr('Bot settings', '机器人配置')} items={summaryItems} />
        </Stack>
      </Card>

      <AccessAndOwnerSection bot={bot} allBots={allBots} />

      <Collapsible
        title={secondaryRoutes.length > 0 ? tr('Bot routes ({0})', '多 Bot 路由 ({0})', secondaryRoutes.length) : tr('Bot routes', '多 Bot 路由')}
        defaultOpen={hasActiveRouteDraft}
      >
        <Stack gap="sm">
          {secondaryRoutes.length > 0 ? (
            <Stack gap="xs">
              {secondaryRoutes.map((route) => (
                <Row key={route.name} justify="between" align="center" gap="xs">
                  <Row gap="xs" align="center">
                    <Text size="xs" weight="medium">{`/${route.name}`}</Text>
                    <Text size="xs" muted>{route.webhookUrlPreview || tr('Unconfigured', '未配置')}</Text>
                  </Row>
                  <IconButton
                    icon="delete"
                    label={tr('Remove secondary route {0}', '删除次要路由 {0}', route.name)}
                    tooltip={tr('Remove this route', '删除该次要路由')}
                    size="xs"
                    variant="ghost"
                    tone="danger"
                    disabled={busy}
                    onPress={() => removeSecondaryRoute(bot.id, route.name)}
                  />
                </Row>
              ))}
            </Stack>
          ) : null}

          <OrcaBotPicker
            label={tr('Secondary Orca Bot', '次要路由 Orca Bot')}
            customLabel={tr('Custom secondary bot name', '自定义次要路由 Bot 名称')}
            refreshLabel={tr('Refresh local bots for secondary route', '刷新次要路由本地 Orca Bot 列表')}
            value={routeDraft.routeName}
            customMode={Boolean(routeDraft.routeNameCustom)}
            localOrcaBots={localOrcaBots}
            knownWebhookBots={knownWebhookBots}
            placeholder={tr('e.g. ReviewBot', '例如：ReviewBot')}
            disabled={busy}
            refreshing={refreshingBots}
            onChange={(name, custom) => updateRouteDraft(bot.id, (d) => ({ ...d, routeName: name, routeNameCustom: custom }))}
            onRefresh={refreshOrcaBots}
          />
          <WebhookField
            label={tr('Secondary webhook URL', '次要路由 Webhook URL')}
            value={routeDraft.webhookUrl}
            knownWebhook={knownRouteWebhook}
            showReuseHint={willReuseRoute}
            disabled={busy}
            onChange={(v) => updateRouteDraft(bot.id, (d) => ({ ...d, webhookUrl: v }))}
          />
          <Row justify="end" gap="xs">
            <Button size="xs" variant="outline" icon="add" disabled={busy || !canSubmitRoute} onPress={() => submitAddSecondaryRoute(bot.id)}>
              {tr('Add route', '添加路由')}
            </Button>
          </Row>
        </Stack>
      </Collapsible>

      <SetupAndTechSection bot={bot} setup={setup} />

      <Stack gap="xs">
        {!confirmingDelete ? (
          <Row justify="center">
            <Button size="xs" variant="ghost" tone="danger" disabled={busy} onPress={() => set(confirmDeleteBotIdAtom, bot.id)}>
              {tr('Delete bot', '删除机器人')}
            </Button>
          </Row>
        ) : (
          <Callout tone="danger" icon="warning">
            <Row justify="between" align="center" gap="xs" wrap>
              <Text size="xs" tone="danger">{tr('Delete “{0}” and its secret?', '确认删除「{0}」及其密钥？', bot.name)}</Text>
              <Row gap="xs">
                <Button size="xs" variant="ghost" disabled={busy} onPress={() => set(confirmDeleteBotIdAtom, null)}>{tr('Cancel', '取消')}</Button>
                <Button size="xs" variant="solid" tone="danger" disabled={busy} onPress={() => deleteBot(bot.id)}>{tr('Confirm deletion', '确认删除')}</Button>
              </Row>
            </Row>
          </Callout>
        )}
      </Stack>
    </Stack>
  )
}
