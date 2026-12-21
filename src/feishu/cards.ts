// Feishu Interactive Card (JSON 2.0) builders with UTF-8 size fitting (<= 28 KiB).
import { tr } from '../i18n'
import type { ProgressEntry } from '../types'
import type { ReplyUsage } from '../core/reply-usage'
import { formatTokenCount } from '../core/pricing'

/** Safe ceiling below Feishu's 30 KiB card limit. */
export const MAX_CARD_BYTES = 28 * 1024
export const MAX_BOT_NAME_RUNES = 64
export const MAX_REQUEST_ID_RUNES = 80
export const MAX_SOURCE_CHAT_ID_RUNES = 128

export const CARD_TEXT_LIMITS = {
  summary: 120,
  prompt: 180,
  progressEntries: 5,
  progressStage: 80,
  progressText: 2000,
  answer: 12000,
  error: 2000
} as const

/** Truncates by Unicode code points so CJK/emoji never split mid-surrogate. */
export function truncateRunes(text: string, maxRunes: number): string {
  const runes = Array.from(text)
  if (runes.length <= maxRunes) return text
  return `${runes.slice(0, Math.max(0, maxRunes - 1)).join('')}…`
}

/** Zero-allocation UTF-8 byte length calculation via codePointAt. */
export function utf8ByteLength(text: string): number {
  let bytes = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    if (cp <= 0x7f) bytes += 1
    else if (cp <= 0x7ff) bytes += 2
    else if (cp <= 0xffff) bytes += 3
    else bytes += 4
    i += cp > 0xffff ? 2 : 1
  }
  return bytes
}

export function jsonByteLength(value: unknown): number {
  return utf8ByteLength(JSON.stringify(value))
}

/** Truncates to at most `maxBytes` UTF-8 bytes (including `…`) on code-point boundaries with zero per-rune allocation. */
export function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8ByteLength(text) <= maxBytes) return text
  if (maxBytes < 3) return ''
  const budget = maxBytes - 3
  let used = 0
  let cutIndex = 0
  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!
    const size = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4
    if (used + size > budget) break
    used += size
    i += cp > 0xffff ? 2 : 1
    cutIndex = i
  }
  return `${text.slice(0, cutIndex)}…`
}

function countTripleBackticks(text: string): number {
  let count = 0
  for (let idx = text.indexOf('```'); idx !== -1; idx = text.indexOf('```', idx + 3)) {
    count++
  }
  return count
}

function ensureBalancedFences(text: string): string {
  return countTripleBackticks(text) % 2 === 1 ? `${text}\n\`\`\`` : text
}

function snapCodePointBoundary(text: string, idx: number): number {
  if (idx <= 0) return 0
  if (idx >= text.length) return text.length
  const code = text.charCodeAt(idx)
  if (code >= 0xdc00 && code <= 0xdfff) {
    const prev = text.charCodeAt(idx - 1)
    if (prev >= 0xd800 && prev <= 0xdbff) return idx - 1
  }
  return idx
}

function buildTruncatedBody(text: string, endIdx: number): string {
  const prefix = text.slice(0, snapCodePointBoundary(text, endIdx))
  const suffix = countTripleBackticks(prefix) % 2 === 1 ? '\n…\n```' : '…'
  return `${prefix}${suffix}`
}

function fitCard(text: string, render: (body: string) => Record<string, unknown>): Record<string, unknown> {
  const balanced = ensureBalancedFences(text)
  const fullCard = render(balanced)
  if (jsonByteLength(fullCard) <= MAX_CARD_BYTES) return fullCard

  let lo = 0
  let hi = text.length
  let bestCard: Record<string, unknown> | null = null

  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const candidateBody = buildTruncatedBody(text, mid)
    const candidateCard = render(candidateBody)
    if (jsonByteLength(candidateCard) <= MAX_CARD_BYTES) {
      bestCard = candidateCard
      lo = mid + 1
    } else {
      hi = mid - 1
    }
  }

  if (bestCard) return bestCard
  const fallback = render('…')
  if (jsonByteLength(fallback) <= MAX_CARD_BYTES) return fallback
  return render('')
}

export type CardStage = 'stopped' | 'received' | 'processing' | 'completed' | 'failed' | 'timeout'

export interface BuildStageCardParams {
  stage: CardStage
  botName: string
  requestId: string
  promptPreview: string
  progressHistory?: readonly ProgressEntry[]
  inlineKeys?: string[]
  finalAnswer?: string
  /** Omitted when sharing is off, null when the current turn could not be resolved. */
  replyUsage?: ReplyUsage | null
  errorMessage?: string
  note?: string
  /** Set for group requests answered privately in Owner DM: adds source note + AppLink button. */
  source?: { chatId: string; domain: string }
}

export function buildChatAppLink(domain: string, chatId: string): string {
  const host = /larksuite\.com/i.test(domain) ? 'applink.larksuite.com' : 'applink.feishu.cn'
  return `https://${host}/client/chat/open?openChatId=${encodeURIComponent(trimTrunc(chatId, MAX_SOURCE_CHAT_ID_RUNES))}`
}

const STAGE_META: Record<CardStage, { title: string; template: string; badge: string }> = {
  stopped: { get title() { return tr('Stopped', '已停止') }, template: 'grey', badge: 'STOPPED' },
  received: { get title() { return tr('Request received', '已收到请求') }, template: 'wathet', badge: 'QUEUED' },
  processing: { get title() { return tr('In progress', '正在处理中') }, template: 'blue', badge: 'WORKING' },
  completed: { get title() { return tr('Completed', '处理完成') }, template: 'green', badge: 'DONE' },
  failed: { get title() { return tr('Failed', '处理失败') }, template: 'red', badge: 'FAILED' },
  timeout: { get title() { return tr('Timed out', '处理超时') }, template: 'orange', badge: 'TIMEOUT' }
}

function trimTrunc(text: string, maxRunes: number): string {
  return truncateRunes(text.trim(), maxRunes)
}

function buildCardSummary(markdown: string, title: string) {
  const text = markdown
    .replace(/^[ \t]*(?:>[ \t]*)+/gm, '')
    .replace(/^[ \t]*(?:#{1,6}|[-+*]|\d+[.)])[ \t]+/gm, '')
    .replace(/^[ \t]*(?:`{3,}|~{3,})[^\r\n]*/gm, '')
    .replace(/!?\[([^\[\]\n]*)\]\((?:[^()\n]|\([^()\n]*\))*\)/g, '$1')
    .replace(/`/g, '')
    .replace(/(\*{1,3})([^*\n]+)\1/g, '$2')
    .replace(/(?<!\w)(_{1,3})([^_\n]+)\1(?!\w)/g, '$2')
    .replace(/\s+/g, ' ')
    .trim()
  return { content: truncateRunes(text || title, CARD_TEXT_LIMITS.summary) }
}

function cardHeader(template: string, title: string) {
  return { template, title: { tag: 'plain_text', content: title }, padding: '8px 12px 8px 12px' }
}

function detailsPanel(content: string) {
  return {
    tag: 'collapsible_panel',
    expanded: false,
    padding: '0px',
    header: {
      title: { tag: 'plain_text', content: tr('Details', '详情') },
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '14px 14px' },
      padding: '0px'
    },
    elements: [{ tag: 'markdown', content }]
  }
}

function sourceElements(source: { chatId: string; domain: string }): Record<string, unknown>[] {
  return [
    {
      tag: 'markdown',
      content: tr('<font color="grey">Private reply to an allowed group request. Only you see progress and results.</font>', '<font color="grey">来源：白名单群聊 · 私密回复（群内不展示进度与结果）</font>')
    },
    {
      tag: 'button',
      text: { tag: 'plain_text', content: tr('Back to group', '回到来源群聊') },
      type: 'default',
      size: 'small',
      behaviors: [{ type: 'open_url', default_url: buildChatAppLink(source.domain, source.chatId) }]
    }
  ]
}

export function buildNoticeCard(text: string, source: { chatId: string; domain: string }): Record<string, unknown> {
  const body = trimTrunc(text, 2000)
  const summary = buildCardSummary(body, tr('Notice', '提示'))
  return fitCard(body, (content) => ({
    schema: '2.0',
    config: { summary },
    body: { elements: [{ tag: 'markdown', content }, ...sourceElements(source)] }
  }))
}

export function buildLocalCommandCard(params: {
  botName: string
  title: string
  markdown: string
  source?: { chatId: string; domain: string }
}): Record<string, unknown> {
  const botName = trimTrunc(params.botName, MAX_BOT_NAME_RUNES)
  const title = `${botName} · ${trimTrunc(params.title, 64)}`
  const body = trimTrunc(params.markdown, CARD_TEXT_LIMITS.answer)
  const summary = buildCardSummary(body, title)
  const source = params.source
    ? { chatId: trimTrunc(params.source.chatId, MAX_SOURCE_CHAT_ID_RUNES), domain: params.source.domain }
    : undefined
  return fitCard(body, (content) => {
    const elements: Record<string, unknown>[] = [{ tag: 'markdown', content }]
    if (source) elements.push(...sourceElements(source))
    elements.push(detailsPanel(tr('Bot: {0} · Local command · 0 tokens', '机器人：{0} · 本地命令 · 0 Token', botName)))
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true, summary },
      header: cardHeader('turquoise', title),
      body: { elements }
    }
  })
}

function replyUsageDetails(usage: ReplyUsage | null): string {
  if (!usage) return tr('Turn usage and fee unavailable', '本轮用量及费用：未知')
  const unknown = tr('Unknown', '未知')
  const models = truncateRunes(
    usage.modelScopes.length
      ? usage.modelScopes.map(entry => entry.scope + '：' + entry.models.join(' / ')).join('；')
      : unknown,
    300
  )
  const fee = usage.estimatedUsd === null
    ? usage.estimateReason === 'unpriced'
      ? tr('Unknown (model price unavailable)', '未知（模型无可用公开价目）')
      : usage.estimateReason === 'incomplete'
        ? tr('Unknown (attribution incomplete)', '未知（归因范围不完整）')
        : tr('Unknown', '未知')
    : tr('Unknown user charge · API estimate: {0} USD', '用户费用未知 · API 预估：{0} USD', Number(usage.estimatedUsd.toFixed(6)))
  const completeness = usage.status === 'partial' || usage.estimateReason === 'incomplete'
    ? tr('Some downstream calls may still be pending or unattributed.', '部分下游调用可能仍在补算或未归因。')
    : undefined
  return [
    tr('Models by call chain: {0}', '按调用链模型：{0}', models),
    tr('Recorded tokens · Uncached input {0} · Output {1}', '已记录 Token · 输入（不含缓存）{0} · 输出 {1}', usage.input === null ? unknown : formatTokenCount(usage.input), usage.output === null ? unknown : formatTokenCount(usage.output)),
    tr('Cache read {0} · Write {1}', '缓存读 {0} · 写 {1}', usage.cacheRead === null ? unknown : formatTokenCount(usage.cacheRead), usage.cacheWrite === null ? unknown : formatTokenCount(usage.cacheWrite)),
    tr('User charge: {0}', '用户费用：{0}', fee),
    ...(completeness ? [completeness] : [])
  ].join('\n')
}

export function buildStageCard(input: BuildStageCardParams): Record<string, unknown> {
  const params = {
    ...input,
    botName: trimTrunc(input.botName, MAX_BOT_NAME_RUNES),
    requestId: trimTrunc(input.requestId.replace(/`/g, ''), MAX_REQUEST_ID_RUNES),
    source: input.source
      ? { chatId: trimTrunc(input.source.chatId, MAX_SOURCE_CHAT_ID_RUNES), domain: input.source.domain }
      : undefined
  }
  const meta = STAGE_META[params.stage]
  const title = `${params.botName} · ${meta.title}`
  let preview: string | undefined
  let mainText: string

  if (params.stage === 'received') {
    mainText = '> ' + trimTrunc(params.promptPreview, CARD_TEXT_LIMITS.prompt)
  } else if (params.stage === 'stopped') {
    mainText = tr('Replies stopped. Work already sent to Orca may continue.', '已停止回复。已派发的 Orca 任务可能仍在运行。')
  } else if (params.stage === 'processing') {
    const recentSteps = (params.progressHistory ?? []).slice(-CARD_TEXT_LIMITS.progressEntries)
    preview = recentSteps.slice().reverse().find(entry => entry.text.trim())?.text ?? ''
    const lines =
      recentSteps.length > 0
        ? recentSteps.map((entry) => {
            const text = trimTrunc(entry.text, CARD_TEXT_LIMITS.progressText)
            return entry.stage ? tr('- **{0}**: {1}', '- **{0}**：{1}', trimTrunc(entry.stage, CARD_TEXT_LIMITS.progressStage), text) : `- ${text}`
          })
        : [tr('- **{0}** is working on it. Waiting for an update…', '- 已交由 **{0}** 推进中，等待阶段汇报…', params.botName)]
    mainText = tr('**Progress**\n{0}', '**当前进展**\n{0}', lines.join('\n'))
  } else if (params.stage === 'completed') {
    preview = trimTrunc(params.finalAnswer ?? '', CARD_TEXT_LIMITS.answer)
    mainText = preview || (params.inlineKeys?.length ? '' : tr('(The bot finished without a text reply.)', '（Bot 已完成处理，但未返回正文）'))
  } else if (params.stage === 'timeout') {
    mainText = trimTrunc(
      params.errorMessage?.trim() ||
        tr('**{0}** timed out. Check the automation run in Orca or resend your message.', '等待 **{0}** 回传结果超时。可在 Orca 中检查对应自动化运行记录，或重新发送消息重试。', params.botName),
      CARD_TEXT_LIMITS.error
    )
  } else {
    preview = trimTrunc(params.errorMessage?.trim() || tr('Unknown error', '未知错误'), CARD_TEXT_LIMITS.error)
    mainText = tr('**Error**: {0}', '**执行出错**：{0}', preview)
  }

  const summary = buildCardSummary(preview ?? mainText, title)
  return fitCard(mainText, (content) => {
    const elements: Record<string, unknown>[] = []
    if (params.note?.trim()) {
      elements.push({
        tag: 'markdown',
        content: `<font color="grey">${ensureBalancedFences(trimTrunc(params.note, 300))}</font>`
      })
    }
    if (content) elements.push({ tag: 'markdown', content })
    if (params.stage === 'received' || params.stage === 'processing') {
      elements.push({
        tag: 'button', text: { tag: 'plain_text', content: tr('Stop', '停止') },
        behaviors: [{ type: 'callback', value: { action: 'stop', requestId: params.requestId } }]
      })
    }
    elements.push(...imageElements(params.inlineKeys))
    if (params.source) {
      elements.push(...sourceElements(params.source))
    }
    const details = tr('Bot: {0}\nRequest: `{1}`\nStatus: {2}', '机器人：{0}\n请求：`{1}`\n状态：{2}', params.botName, params.requestId, meta.badge)
    elements.push(detailsPanel(params.replyUsage === undefined ? details : details + '\n' + replyUsageDetails(params.replyUsage)))
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true, summary },
      header: cardHeader(meta.template, title),
      body: { elements }
    }
  })
}

function imageElements(keys: string[] = []) {
  return keys.map(img_key => ({ tag: 'img', img_key, alt: { tag: 'plain_text', content: tr('Image', '图片') } }))
}

export function buildNotifyCard(params: {
  inlineKeys?: string[]
  botName: string
  notifyId: string
  text: string
  source?: { chatId: string; domain: string }
}): Record<string, unknown> {
  const botName = trimTrunc(params.botName, MAX_BOT_NAME_RUNES)
  const notifyId = trimTrunc(params.notifyId.replace(/`/g, ''), MAX_REQUEST_ID_RUNES)
  const source = params.source
    ? { chatId: trimTrunc(params.source.chatId, MAX_SOURCE_CHAT_ID_RUNES), domain: params.source.domain }
    : undefined
  const title = tr('{0} · Notification', '{0} · 消息推送', botName)
  const body = trimTrunc(params.text, CARD_TEXT_LIMITS.answer)
  const summary = buildCardSummary(body, title)
  return fitCard(body, (content) => {
    const elements: Record<string, unknown>[] = []
    if (content) elements.push({ tag: 'markdown', content })
    elements.push(...imageElements(params.inlineKeys))
    if (source) {
      elements.push(...sourceElements(source))
    }
    elements.push(detailsPanel(tr('Bot: {0}\nNotification: `{1}`\nStatus: NOTIFY', '机器人：{0}\n通知：`{1}`\n状态：NOTIFY', botName, notifyId)))
    return {
      schema: '2.0',
      config: { wide_screen_mode: true, update_multi: true, summary },
      header: cardHeader('indigo', title),
      body: { elements }
    }
  })
}
