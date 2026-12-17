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
import { createSerialQueue, unrefTimer } from './utils'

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
  events: { id: string; at: number; data: { ask?: { context?: string }; text?: string } }[]
}
interface Run { chatSessionId: string; event?: { subject?: string }; startedAt: number }
export interface ItemReader {
  list(bot: string): Promise<Item[]>
  show(number: number): Promise<Detail>
  runs(): Promise<Run[]>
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
  list: async bot => (await cli<{ items: Item[] }>('bot', 'item', 'list', '--bot', bot, '--status', 'needs-you')).items,
  show: number => cli('bot', 'item', 'show', String(number)),
  runs: async () => (await cli<{ runs: Run[] }>('automations', 'runs', '--limit', '30')).runs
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
  botId: string; appId: string; domain: string; owner: string; target: string; chatId: string; sourceId?: string
}
type Pending = Destination & { key: string; number: number; messageId: string; closed?: boolean }

export interface QuestionOptions { reader: ItemReader; cards: BoundedCollection }
interface Environment extends QuestionOptions {
  store: BridgeStore
  client(id: string): FeishuClient | undefined
  submit(bot: BotProfile, target: string, messageId: string, text: string, source?: BridgeRequestRecord): Promise<void>
  log(message: string): void
}

export class NeedsYou {
  private readonly pending = new Map<string, Pending>()
  private readonly busy = new Set<string>()
  private readonly persist = createSerialQueue()
  private readonly targets = new Set<string>()
  private scanning = false
  private timer?: ReturnType<typeof setInterval>

  constructor(private env: Environment) {}

  async start() {
    const saved = await this.env.cards.load() as Pending[]
    for (const entry of saved) this.pending.set(entry.key, entry)
    this.timer = unrefTimer(setInterval(() => this.poll(), 45_000))
  }

  stop() {
    clearInterval(this.timer)
    this.targets.clear()
  }

  private save() {
    return this.persist(() => this.env.cards.save([...this.pending.values()]))
  }

  private bindings() {
    return this.env.store.listBots().flatMap(bot => {
      const { ownerOpenId: owner, ownerDmChatId: chatId } = this.env.store.getOwnerState(bot.id)
      if (!owner || !chatId || this.env.client(bot.id)?.getStatus().state !== 'connected') return []
      return resolveBotRoutes(bot).routes.filter(route => route.webhookUrl).map(route => ({
        botId: bot.id, appId: bot.appId, domain: bot.domain, owner, target: route.name, chatId
      }))
    })
  }

  poll(target?: string) {
    if (target) this.targets.add(target)
    else if (!this.scanning) {
      for (const binding of this.bindings()) this.targets.add(binding.target)
    }
    if (!this.scanning) void this.drain()
  }

  private async drain() {
    this.scanning = true
    try {
      for (const target of this.targets) {
        this.targets.delete(target)
        const bindings = this.bindings().filter(b => b.target === target)
        if (!bindings.length) continue
        try {
          const items = await this.env.reader.list(target)
          // Keep active questions and a short history so old clicks can still show the Orca result.
          const current = new Set(items.map(key))
          const stale = [...this.pending.values()].filter(e => e.target === target && !current.has(e.key) && !this.busy.has(e.key))
          if (stale.length > 100) {
            for (const entry of stale.slice(0, -100)) this.pending.delete(entry.key)
            await this.save()
          }
          for (const item of items) {
            const id = key(item)
            if (!id || this.pending.has(id)) continue
            try { await this.post(bindings, item.number, id) }
            catch { this.env.log('Needs you: failed to read or send #' + item.number) }
          }
        } catch { this.env.log('Needs you: item list failed for ' + target) }
      }
    } finally { this.scanning = false }
  }

  private async destination(bindings: Destination[], { item, events }: Detail): Promise<Destination | undefined> {
    // A reused automation chat can contain several Feishu threads. Only a unique
    // owner request active when this exact question was asked can route to a group.
    const at = events.find(event => event.id === item.question?.eventId)?.at
    const target = bindings[0].target
    const configured = this.env.store.listBots().filter(bot => resolveBotRoutes(bot).routes.some(route =>
      route.name.toLowerCase() === target.toLowerCase() && route.webhookUrl))
    const fallback = configured.length === 1 ? bindings[0] : undefined
    if (!item.chat?.id || !at) return fallback
    const active = this.env.store.peekRequests().filter(r => r.targetBot === target && r.createdAt <= at && at <= (r.completedAt ?? r.deadlineAt))
    if (!active.length) return fallback
    const runs = await this.env.reader.runs().catch(() => [])
    const matches = active.filter(r => runs.some(run => run.chatSessionId === item.chat?.id &&
      run.event?.subject === r.requestId && run.startedAt <= at))
    if (matches.length !== 1) return fallback
    const record = matches[0]
    const binding = bindings.find(b => b.botId === record.botId && b.appId === record.appId && b.owner === record.senderOpenId)
    if (!binding || record.chatType !== 'group') return binding ?? fallback
    const group = { ...binding, sourceId: record.requestId, chatId: record.chatId }
    return this.authorized(group) ? group : binding
  }

  private authorized(dest: Destination) {
    const bot = this.env.store.getBot(dest.botId)
    if (!bot || bot.domain !== dest.domain || !this.bindings().some(b => b.botId === dest.botId && b.appId === dest.appId && b.target === dest.target &&
      b.owner === dest.owner && (dest.sourceId || b.chatId === dest.chatId))) return false
    if (!dest.sourceId) return true
    const source = this.env.store.getRequest(dest.sourceId)
    return !!source && source.senderOpenId === dest.owner && source.botId === dest.botId && source.appId === dest.appId &&
      source.targetBot === dest.target && source.chatType === 'group' && !source.ownerDm && !source.deliveryBlocked && !source.stopped && source.chatId === dest.chatId &&
      bot.groupReplyMode !== 'owner-dm' && parseAllowedChatIds(bot.allowedChatIds).includes(dest.chatId)
  }

  private async post(bindings: Destination[], number: number, id: string) {
    const detail = await this.env.reader.show(number)
    if (key(detail.item) !== id) return
    const dest = await this.destination(bindings, detail)
    if (!dest || !this.authorized(dest)) return
    const client = this.env.client(dest.botId)!
    const check = () => {
      if (client !== this.env.client(dest.botId) || !this.authorized(dest)) throw new Error('Destination changed')
    }
    const card = questionCard(question(detail))
    const uuid = fingerprint([id, dest.appId, dest.chatId]).slice(0, 40)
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
      .finally(() => this.busy.delete(entry.key))
    return { type: 'info', content: tr('Checking…', '正在核对…') }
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
      card = questionCard({ number: entry.number, title: 'Orca', decisions: [], context: '' }, tr('Handled in Orca', '已在 Orca 端处理'))
    } else {
      const q = question(detail)
      const answers = readAnswers(q, action)
      if (answers.some(answer => !answer)) throw new Error('Invalid answers')
      const source = entry.sourceId ? this.env.store.getRequest(entry.sourceId) : undefined
      await this.env.submit(this.env.store.getBot(entry.botId)!, entry.target, entry.messageId, prompt(item, q, answers), source)
      card = questionCard(q, tr('Submitted', '已提交'), answers)
    }
    entry.closed = true
    await this.save()
    await client.patchCard(entry.messageId, card, check)
  }
}
