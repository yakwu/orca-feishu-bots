// Transient `+` Add Bot subpage with progressive disclosure (`更多选项` Collapsible).
import { Subpage } from './subpage'
import { tr } from '../i18n'
import { Badge, Button, Callout, Card, Collapsible, Heading, Input, read, RelativeTime, Row, Select, Spinner, Stack, Text } from 'orca'
import { lookupKnownWebhookBot } from '../core/routes'
import { DEFAULT_GROUP_REPLY_MODE, type BotProfileSnapshot, type GroupReplyMode, type KnownWebhookBotInfo, type LocalOrcaBot, type RegistrationSnapshot } from '../types'
import { DOMAIN_OPTIONS, OrcaBotPicker, WebhookField, WebhookReuseHint } from './orca-bot-picker'
import {
  busyAtom,
  cancelAddFlow,
  cancelOneClickRegistration,
  draftsAtom,
  GROUP_REPLY_OPTIONS,
  isAddDraftEmpty,
  openBotDetail,
  openExternalUrl,
  refreshingOrcaBotsAtom,
  refreshOrcaBots,
  resetAddDraft,
  setAddMode,
  startOneClickRegistration,
  submitCreateBot,
  updateAddDraft
} from './state'

const NONE_COPY_VALUE = '__none__'

function registrationError(code: RegistrationSnapshot['errorCode']): string {
  switch (code) {
    case 'access_denied': return tr('App creation was denied.', '创建应用的请求未获授权。')
    case 'expired': return tr('The authorization link expired. Generate a new link.', '授权链接已过期，请重新生成。')
    case 'network': return tr('Could not reach Feishu. Check your connection and try again.', '无法连接飞书，请检查网络后重试。')
    case 'invalid_response': return tr('Feishu returned an invalid response. Try again.', '飞书返回的数据无效，请重试。')
    case 'server_error': return tr('Feishu could not create the app. Try again later.', '飞书暂时无法创建应用，请稍后重试。')
    default: return tr('Could not create the bot. Check the settings and try again.', '创建机器人失败，请检查设置后重试。')
  }
}

export function AddBotForm(props: {
  bots: readonly BotProfileSnapshot[]
  localOrcaBots: readonly LocalOrcaBot[]
  knownWebhookBots: Record<string, KnownWebhookBotInfo>
  registration: RegistrationSnapshot
}) {
  const { addMode: mode, add: draft, restored } = read(draftsAtom)
  const busy = read(busyAtom)
  const refreshingBots = read(refreshingOrcaBotsAtom)
  const hasDraftInput = !isAddDraftEmpty(draft)
  const reg = props.registration
  const isOneClick = mode === 'one-click'
  const locked = isOneClick && (reg.state === 'waiting' || reg.state === 'starting')

  const knownWebhook = lookupKnownWebhookBot(props.knownWebhookBots, draft.targetBot)
  const willReuseWebhook = Boolean(knownWebhook && !draft.webhookUrl.trim())
  const pairedSources = props.bots.filter((b) => b.ownerStatus === 'paired' && Boolean(b.ownerPairing.ownerUnionId))
  const copyOptions = [
    { value: NONE_COPY_VALUE, label: tr('Pair separately', '不复用（单独认主）') },
    ...pairedSources.map((b) => ({ value: b.id, label: tr('Use the owner of {0}', '复用 {0} 的 Owner', b.name) }))
  ]

  return (
    <Subpage header={
      <Row justify="between" align="center" gap="xs">
        <Button size="xs" variant="ghost" disabled={busy} onPress={cancelAddFlow}>{tr('← Back', '← 返回')}</Button>
        <Heading level={3}>{tr('Add Feishu bot', '添加飞书机器人')}</Heading>
        {hasDraftInput && !locked ? (
          <Button size="xs" variant="ghost" disabled={busy} onPress={resetAddDraft}>{tr('Reset', '重置')}</Button>
        ) : (
          <Text size="xs" muted> </Text>
        )}
      </Row>
    }>
      <Card>
        <Stack gap="sm">
          <Row justify="between" align="center" wrap>
            <Row gap="xs">
              {(
                [
                  ['one-click', 'zap', tr('Quick setup', '一键创建')],
                  ['manual', 'settings', tr('Manual setup', '手动接入')]
                ] as const
              ).map(([id, icon, label]) => (
                <Button
                  key={id}
                  size="xs"
                  variant={mode === id ? 'solid' : 'outline'}
                  tone={mode === id ? 'accent' : 'neutral'}
                  icon={icon}
                  onPress={() => setAddMode(id)}
                >
                  {label}
                </Button>
              ))}
            </Row>
            {restored.add ? <Text size="xs" muted>{tr('Draft restored', '已恢复未保存草稿')}</Text> : null}
          </Row>

          <Stack gap="sm">
            <Input
              label={tr('Bot name', '机器人名称')}
              value={locked ? reg.name ?? draft.name : draft.name}
              placeholder={tr('e.g. Coder Bot', '例如：Coder Bot')}
              disabled={locked}
              onChange={(v) => updateAddDraft((d) => ({ ...d, name: v }))}
            />
            {!isOneClick ? (
              <>
                <Input
                  label="Feishu App ID"
                  value={draft.appId}
                  placeholder="cli_xxxx"
                  onChange={(v) => updateAddDraft((d) => ({ ...d, appId: v }))}
                />
                <Input
                  label="Feishu App Secret"
                  type="password"
                  value={draft.appSecret}
                  placeholder={tr('Enter App Secret', '输入 App Secret')}
                  onChange={(v) => updateAddDraft((d) => ({ ...d, appSecret: v }))}
                />
                <Select
                  label={tr('Region', '开放平台区域')}
                  value={draft.domain}
                  options={DOMAIN_OPTIONS}
                  onChange={(v) => updateAddDraft((d) => ({ ...d, domain: v }))}
                />
              </>
            ) : null}
            <OrcaBotPicker
              label={tr('Orca Bot', '绑定 Orca Bot')}
              value={draft.targetBot}
              customMode={Boolean(draft.targetBotCustom)}
              localOrcaBots={props.localOrcaBots}
              knownWebhookBots={props.knownWebhookBots}
              disabled={locked}
              refreshing={refreshingBots}
              onChange={(name, custom) => updateAddDraft((d) => ({ ...d, targetBot: name, targetBotCustom: custom }))}
              onRefresh={refreshOrcaBots}
            />
            {willReuseWebhook && knownWebhook ? <WebhookReuseHint info={knownWebhook} /> : null}

            <Collapsible title={tr('More options', '更多选项')} defaultOpen={Boolean(draft.webhookUrl.trim() || draft.copyOwnerFromBotId || draft.groupReplyMode !== DEFAULT_GROUP_REPLY_MODE)}>
              <Stack gap="sm">
                <Select
                  label={tr('Group replies', '群聊回复模式')}
                  value={draft.groupReplyMode ?? DEFAULT_GROUP_REPLY_MODE}
                  options={GROUP_REPLY_OPTIONS}
                  disabled={locked}
                  onChange={(v) => updateAddDraft((d) => ({ ...d, groupReplyMode: v as GroupReplyMode }))}
                />
                <WebhookField
                  label={tr('Custom webhook URL (overrides saved URL)', '自定义 Webhook URL（覆盖复用）')}
                  value={draft.webhookUrl}
                  knownWebhook={knownWebhook}
                  showReuseHint={false}
                  disabled={locked}
                  onChange={(v) => updateAddDraft((d) => ({ ...d, webhookUrl: v }))}
                />
                {pairedSources.length > 0 ? (
                  <Select
                    label={tr('Reuse owner', 'Owner 复用')}
                    value={draft.copyOwnerFromBotId || NONE_COPY_VALUE}
                    options={copyOptions}
                    disabled={locked}
                    onChange={(v) => updateAddDraft((d) => ({ ...d, copyOwnerFromBotId: v === NONE_COPY_VALUE ? '' : v }))}
                  />
                ) : null}
              </Stack>
            </Collapsible>

            {isOneClick ? (
              <>
                {reg.state === 'starting' ? (
                  <Row gap="xs" align="center">
                    <Spinner label={tr('Starting setup', '正在发起创建请求')} />
                    <Text size="xs" muted>{tr('Generating Feishu authorization link…', '正在生成飞书授权链接…')}</Text>
                  </Row>
                ) : null}
                {reg.state === 'waiting' && reg.verificationUrl ? (
                  <Callout tone="accent" title={tr('Waiting for Feishu approval', '等待飞书确认')} icon="link">
                    <Stack gap="xs">
                      <Row gap="xs" align="center" wrap>
                        <Button size="xs" variant="solid" tone="accent" icon="open-external" onPress={() => openExternalUrl(reg.verificationUrl!)}>
                          {tr('Authorize in Feishu', '打开飞书授权页')}
                        </Button>
                        <Button size="xs" variant="ghost" disabled={busy} onPress={cancelOneClickRegistration}>{tr('Cancel', '取消')}</Button>
                        {reg.expiresAt ? (
                          <Text size="xs" muted>{tr('Expires', '过期')} <RelativeTime at={reg.expiresAt} format="short" /></Text>
                        ) : null}
                      </Row>
                      {reg.brand ? <Badge tone="neutral">{reg.brand === 'lark' ? 'Lark' : 'Feishu'}</Badge> : null}
                    </Stack>
                  </Callout>
                ) : null}
                {reg.state === 'succeeded' && reg.createdBotId ? (
                  <Callout tone="success" title={tr('Bot created', '创建成功')} icon="check">
                    <Row justify="between" align="center" gap="xs">
                      <Text size="xs">App ID: {reg.createdAppId}</Text>
                      <Button
                        size="xs"
                        variant="outline"
                        onPress={() => {
                          resetAddDraft()
                          openBotDetail(reg.createdBotId!)
                        }}
                      >
                        {tr('View details', '查看详情')}
                      </Button>
                    </Row>
                  </Callout>
                ) : null}
                {reg.state === 'failed' ? (
                  <Callout tone="danger" icon="error"><Text size="xs">{registrationError(reg.errorCode)}</Text></Callout>
                ) : null}
                {!locked ? (
                  <Row justify="end" gap="xs">
                    <Button variant="solid" tone="accent" icon="zap" disabled={busy} onPress={() => startOneClickRegistration()}>
                      {tr('Generate Feishu setup link', '生成飞书创建链接')}
                    </Button>
                  </Row>
                ) : null}
              </>
            ) : (
              <Row justify="end" gap="xs">
                <Button variant="solid" tone="accent" disabled={busy || !draft.appId.trim() || !draft.appSecret.trim()} onPress={submitCreateBot}>
                  {tr('Create bot', '创建机器人')}
                </Button>
              </Row>
            )}
          </Stack>
        </Stack>
      </Card>
    </Subpage>
  )
}
