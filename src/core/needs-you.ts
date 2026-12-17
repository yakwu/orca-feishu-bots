import { execFile } from 'node:child_process'
import { questionCard, type Decision, type Question } from '../feishu/needs-you'
import type { FeishuClient, QuestionAction, QuestionHandler } from '../feishu/types'
import { tr } from '../i18n'
import type { BotProfile, BridgeRequestRecord } from '../types'
import { parseAllowedChatIds } from './allowlist'
import { fingerprint } from './attachments'
import { shouldReplyInThread } from './request-flow'
import { resolveBotRoutes } from './routes'
import { BoundedCollection, type BridgeStore } from './store'
import { createKeyedSerialQueue, createSerialQueue, sleepUnref, unrefTimer } from './utils'

interface Item {
  uid?: string
  number: number
  title: string
  status: string
  chat?: { id: string }
  question?: { eventId: string; text: string; gist?: string; decisions?: Decision[] }
}
interface Detail {
  item: Item
  events: { id: string; at: number; data: { requestId?: string; ask?: { context?: string }; text?: string } }[]
}
interface Page { items: Item[]; nextCursor?: string | null }
export interface ItemReader {
  list(bot: string, cursor?: string): Promise<Page>
  show(number: number): Promise<Detail>
}

const defaultCli = process.platform === 'darwin' ? '/Applications/Orca.app/Contents/Resources/bin/orca'
  : process.platform === 'linux' ? 'orca-ide' : 'orca'

function cli<T>(...args: string[]): Promise<T> {
  return new Promise((resolve, reject) => {
    const command = process.env.ORCA_CLI_COMMAND || defaultCli
    execFile(command, [...args, '--json'], { timeout: 8000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (!error) {
        try {
          const response = JSON.parse(stdout)
          if (response.ok && response.result) return resolve(response.result)
        } catch { /* CLI output can include private item content. */ }
      }
      reject(new Error('Orca CLI unavailable'))
    })
  })
}

export const localItems: ItemReader = {
  list: (bot, cursor) => cli('bot', 'item', 'list', '--bot', bot, '--status', 'needs-you', ...(cursor ? ['--cursor', cursor] : [])),
  show: number => cli('bot', 'item', 'show', String(number))
}

function key(item: Item) {
  if (item?.status !== 'needs_you' || !item.question?.eventId || !Number.isSafeInteger(item.number)) return
  return fingerprint([item.uid || item.number, item.question.eventId])
}

function question({ item, events }: Detail): Question {
  const q = item.question!
  const data = events.find(event => event.id === q.eventId)?.data
  const structured = q.decisions?.length
  return {
    number: item.number, title: item.title,
    context: structured ? data?.ask?.context || q.gist || '' : '',
    decisions: structured ? q.decisions! : [{ question: q.text || data?.text || q.gist || tr('Reply', '回复') }]
  }
}

function readAnswers({ decisions }: Question, action: QuestionAction): string[] {
  return decisions.map(({ replies }, index) => {
    const value = action.form?.['q' + index]
    if (!replies?.length) return typeof value === 'string' ? value.trim() : ''
    const choice = decisions.length === 1 ? action.choice : value
    if (typeof choice !== 'number' && typeof choice !== 'string') return ''
    return /^\d+$/.test(String(choice)) ? replies[Number(choice)]?.label || '' : ''
  })
}

function prompt(item: Item, card: Question, answers: string[]) {
  const lines = card.decisions.map(({ question }, i) => ({ question, answer: answers[i] }))
  return [
    tr('Owner replied in Feishu to Item #{0} ({1}).', '主人在飞书回复了 Item #{0}（{1}）。', item.number, item.title),
    JSON.stringify({ chat: item.chat?.id ? { id: item.chat.id } : undefined, eventId: item.question!.eventId, answers: lines }),
    tr('Continue according to these decisions. Update the item status and add a comment.', '请按以上决定继续执行，更新该 Item 的状态并添加评论。')
  ].join('\n')
}

type Destination = {
  botId: string; appId: string; domain: string; owner: string; target: string; chatId: string; sourceId?: string; direct?: boolean
}
type Pending = Destination & { key: string; number: number; messageId: string; closed?: boolean; retryRequestId?: string }

export interface QuestionOptions { reader: ItemReader; cards: BoundedCollection }
interface Environment extends QuestionOptions {
  store: BridgeStore
  client(id: string): FeishuClient | undefined
  submit(bot: BotProfile, target: string, messageId: string, text: string, questionKey: string, source?: BridgeRequestRecord): Promise<void>
  log(message: string): void
}

export class NeedsYou {
  private readonly pending = new Map<string, Pending>()
  private readonly busy = new Set<string>()
  private readonly persist = createSerialQueue()
  private readonly targets = new Set<string>()
  private readonly patches = createKeyedSerialQueue()
  private stopped = false
  private scanning = false
  private timer?: ReturnType<typeof setInterval>

  constructor(private env: Environment) {}

  async start() {
    const saved = await this.env.cards.load() as Pending[]
    if (this.stopped) return
    for (const entry of saved) this.pending.set(entry.key, entry)
    // 请求终态和卡片分开存储，恢复两次写入之间中断的重投。
    for (const record of this.env.store.peekRequests()) {
      if (record.undispatchedQuestionKey) this.release(record)
    }
    this.timer = unrefTimer(setInterval(() => { if (!this.scanning) this.poll() }, 45_000))
  }

  release(record: BridgeRequestRecord) {
    const entry = record.undispatchedQuestionKey && this.pending.get(record.undispatchedQuestionKey)
    if (!entry || entry.botId !== record.botId || entry.messageId !== record.messageId || entry.retryRequestId) return
    entry.retryRequestId = record.requestId
    entry.closed = true
    this.retire(entry)
    void this.save().catch(() => this.env.log('Needs you: could not persist redelivery'))
  }

  stop() {
    this.stopped = true
    clearInterval(this.timer)
    this.targets.clear()
  }

  private save() {
    return this.persist(() => this.env.cards.save([...this.pending.values()]))
  }

  private bindings(connectedOnly = true) {
    return this.env.store.listBots().flatMap(bot => {
      const { ownerOpenId: owner, ownerDmChatId: chatId } = this.env.store.getOwnerState(bot.id)
      if (!owner || !chatId || (connectedOnly && this.env.client(bot.id)?.getStatus().state !== 'connected')) return []
      return resolveBotRoutes(bot).routes.filter(route => route.webhookUrl).map(route => ({
        botId: bot.id, appId: bot.appId, domain: bot.domain, owner, target: route.name, chatId
      }))
    })
  }

  poll(target?: string) {
    if (this.stopped) return
    if (target) this.targets.add(target)
    else {
      for (const binding of this.bindings()) this.targets.add(binding.target)
    }
    if (!this.scanning) void this.drain()
  }

  private async listAll(target: string) {
    const items: Item[] = []
    const cursors = new Set<string>()
    let cursor: string | undefined
    while (!this.stopped && cursors.size < 100) {
      const page = await this.env.reader.list(target, cursor)
      items.push(...page.items)
      if (!page.nextCursor) return items
      cursor = page.nextCursor
      if (cursors.has(cursor)) break
      cursors.add(cursor)
    }
    if (!this.stopped) throw new Error('Incomplete item list')
  }

  private async drain() {
    this.scanning = true
    try {
      for (const target of this.targets) {
        this.targets.delete(target)
        const bindings = this.bindings().filter(b => b.target === target)
        if (!bindings.length) continue
        try {
          const items = await this.listAll(target)
          if (!items || this.stopped) return
          // 完整读取后才裁剪历史，保留最近的旧卡以便点击时提示已处理。
          const current = new Map(items.map(item => [key(item), item]))
          const stale = [...this.pending.values()].filter(e => e.target === target && !current.has(e.key) && !this.busy.has(e.key))
          if (stale.length > 100) {
            for (const entry of stale.slice(0, -100)) this.pending.delete(entry.key)
            await this.save()
          }
          for (const [id, item] of current) {
            if (this.stopped) return
            if (!id || this.busy.has(id)) continue
            const previous = this.pending.get(id)
            if (previous && !previous.retryRequestId) {
              // 短暂离线不改变投递权限，避免重连时重复推送。
              if (previous.closed || this.authorized(previous, false) || this.env.store.hasRequestForMessage(previous.botId, previous.messageId)) continue
              this.pending.delete(id)
              await this.save()
              this.retire(previous)
              if (this.stopped) return
            }
            try { await this.post(bindings, item.number, id, previous?.retryRequestId) }
            catch { this.env.log('Needs you: failed to read or send #' + item.number) }
          }
        } catch { this.env.log('Needs you: item list failed for ' + target) }
      }
    } finally { this.scanning = false }
  }

  private destination(bindings: Destination[], { item, events }: Detail): Destination | undefined {
    const target = bindings[0].target
    const configured = this.env.store.listBots().filter(bot => resolveBotRoutes(bot).routes.some(route =>
      route.name.toLowerCase() === target.toLowerCase() && route.webhookUrl))
    const fallback = configured.length === 1 ? bindings[0] : undefined
    // 共享会话和时间重叠都无法证明归属。只接受提问事件本身携带的请求 ID。
    const event = events.find(event => event.id === item.question?.eventId)
    if (!event?.data.requestId) return fallback
    const record = this.env.store.getRequest(event.data.requestId)
    if (!record || record.targetBot !== target || record.kind === 'notify' ||
        !(record.createdAt <= event.at && event.at <= (record.completedAt ?? record.deadlineAt))) return fallback
    const binding = bindings.find(b => b.botId === record.botId && b.appId === record.appId && b.owner === record.senderOpenId)
    if (!binding || record.chatType !== 'group') return binding ?? fallback
    const group = { ...binding, sourceId: record.requestId, chatId: record.chatId, direct: true }
    return this.authorized(group) ? group : binding
  }

  private retire(entry: Pending) {
    const bot = this.env.store.getBot(entry.botId)
    if (this.stopped || bot?.appId !== entry.appId || bot.domain !== entry.domain) return
    const card = questionCard({ number: entry.number, title: 'Orca', decisions: [], context: '' }, tr('Expired', '卡片已失效'))
    const client = this.env.client(entry.botId)
    void this.patches(entry.messageId, async () => {
      if (!this.stopped && client && client === this.env.client(entry.botId)) await client.patchCard(entry.messageId, card)
    }).catch(() => this.env.log('Needs you: could not retire old card'))
  }

  private authorized(dest: Destination, connectedOnly = true) {
    const bot = this.env.store.getBot(dest.botId)
    if (this.stopped || !bot || bot.domain !== dest.domain || !this.bindings(connectedOnly).some(b => b.botId === dest.botId && b.appId === dest.appId && b.target === dest.target &&
      b.owner === dest.owner && (dest.sourceId || b.chatId === dest.chatId))) return false
    if (!dest.sourceId) return true
    const source = this.env.store.getRequest(dest.sourceId)
    return dest.direct === true && !!source && source.senderOpenId === dest.owner && source.botId === dest.botId && source.appId === dest.appId &&
      source.targetBot === dest.target && source.chatType === 'group' && !source.ownerDm && !source.deliveryBlocked && !source.stopped && source.chatId === dest.chatId &&
      bot.groupReplyMode !== 'owner-dm' && parseAllowedChatIds(bot.allowedChatIds).includes(dest.chatId)
  }

  private async post(bindings: Destination[], number: number, id: string, retry?: string) {
    const detail = await this.env.reader.show(number)
    if (this.stopped || key(detail.item) !== id) return
    const dest = this.destination(bindings, detail)
    if (!dest || !this.authorized(dest)) return
    const client = this.env.client(dest.botId)!
    const check = () => {
      if (client !== this.env.client(dest.botId) || !this.authorized(dest)) throw new Error('Destination changed')
    }
    const card = questionCard(question(detail))
    const identity = [id, dest.appId, dest.owner, dest.chatId]
    if (retry) identity.push(retry)
    const uuid = fingerprint(identity).slice(0, 40)
    const source = dest.sourceId && this.env.store.getRequest(dest.sourceId)
    const { messageId } = source
      ? await client.replyCard({ card, uuid, messageId: source.messageId, replyInThread: shouldReplyInThread(source) }, check)
      : await client.sendCard({ card, uuid, target: { receiveIdType: 'chat_id', receiveId: dest.chatId } }, check)
    this.pending.set(id, { ...dest, key: id, number, messageId })
    await this.save()
  }

  click(botId: string, action: QuestionAction): ReturnType<QuestionHandler> {
    const entry = [...this.pending.values()].find(e => e.botId === botId && e.appId === action.appId && e.messageId === action.messageId)
    if (!entry || entry.owner !== action.operatorOpenId || !this.authorized(entry)) {
      return { type: 'error', content: tr('Only the paired owner can reply.', '仅当前配对的 Owner 可回复。') }
    }
    if (entry.closed || this.busy.has(entry.key) || this.env.store.hasRequestForMessage(botId, entry.messageId)) {
      return { type: 'info', content: tr('Already handled or processing.', '已处理或正在提交。') }
    }
    this.busy.add(entry.key)
    void this.answer(entry, action).catch(async () => {
      this.env.log('Needs you: answer failed for #' + entry.number)
      if (entry.closed || !this.authorized(entry)) return
      await this.env.client(botId)?.replyText({
        messageId: entry.messageId, replyInThread: !!entry.sourceId,
        text: tr('Could not verify or save this reply. Please retry.', '核对或保存回复失败，请重试。')
      }).catch(() => undefined)
    })
      .finally(() => {
        this.busy.delete(entry.key)
        if (entry.retryRequestId) this.poll(entry.target)
      })
    return { type: 'info', content: tr('Checking…', '正在核对…') }
  }

  private handled(entry: Pending) {
    return questionCard({ number: entry.number, title: 'Orca', decisions: [], context: '' }, tr('Handled in Orca', '已在 Orca 端处理'))
  }

  private patch(entry: Pending, card: Record<string, unknown>) {
    // 每张卡片串行更新，重试只触及飞书展示，不重新提交答案。
    return this.patches(entry.messageId, async () => {
      for (const delay of [0, 200, 1000]) {
        if (delay) await sleepUnref(delay)
        if (entry.retryRequestId || !this.authorized(entry)) return
        const client = this.env.client(entry.botId)!
        try {
          await client.patchCard(entry.messageId, card, () => {
            if (this.env.client(entry.botId) !== client || !this.authorized(entry)) throw new Error('Authorization changed')
          })
          return
        } catch { this.env.log('Needs you: failed to patch #' + entry.number) }
      }
    })
  }

  async checkDecision(record: BridgeRequestRecord) {
    // 旧版本已入队的回答只有卡片消息 ID。普通飞书互动消息没有对应卡片。
    const id = record.queued?.questionKey
    const entry = id ? this.pending.get(id) : [...this.pending.values()].find(e => e.botId === record.botId && e.messageId === record.messageId)
    if (!entry && !id) return true
    if (!entry || entry.messageId !== record.messageId || entry.botId !== record.botId || !this.authorized(entry)) {
      throw new Error('Question unavailable')
    }
    for (const delay of [0, 200, 1000]) {
      if (delay) await sleepUnref(delay)
      if (!this.authorized(entry) || !this.env.store.getRequest(record.requestId)?.queued) break
      const detail = await this.env.reader.show(entry.number).catch(() => undefined)
      if (!detail?.item?.status || detail.item.number !== entry.number) continue
      if (!this.authorized(entry)) break
      if (key(detail.item) === entry.key) return true
      void this.patch(entry, this.handled(entry))
      return false
    }
    throw new Error('Question verification failed')
  }

  private async answer(entry: Pending, action: QuestionAction) {
    const client = this.env.client(entry.botId)!
    const check = () => {
      if (!this.authorized(entry) || client !== this.env.client(entry.botId)) throw new Error('Authorization changed')
    }
    const detail = await this.env.reader.show(entry.number)
    check()
    if (!detail.item?.status || detail.item.number !== entry.number) throw new Error('Invalid item')
    const { item } = detail
    let card
    if (key(item) !== entry.key) {
      card = this.handled(entry)
    } else {
      const q = question(detail)
      const answers = readAnswers(q, action)
      if (answers.some(answer => !answer)) throw new Error('Invalid answers')
      const source = entry.sourceId ? this.env.store.getRequest(entry.sourceId) : undefined
      await this.env.submit(this.env.store.getBot(entry.botId)!, entry.target, entry.messageId, prompt(item, q, answers), entry.key, source)
      card = questionCard(q, tr('Submitted', '已提交'), answers)
    }
    entry.closed = true
    await Promise.all([this.save(), this.patch(entry, card)])
  }
}
