import type { BotConnectionSnapshot, FeishuChatType } from '../types'

/** Default per-call HTTP deadline for Feishu OpenAPI requests. */
export const FEISHU_HTTP_TIMEOUT_MS = 15_000
/** Dedicated deadline for `GET /open-apis/bot/v3/info`. */
export const BOT_INFO_TIMEOUT_MS = 5_000

export interface FeishuBotInfo {
  openId?: string
  appName?: string
}

export interface FeishuMention {
  key: string
  openId?: string
  name?: string
}

export interface FeishuIncomingMessage {
  eventId?: string
  messageId: string
  chatId: string
  chatType: FeishuChatType
  rootId?: string
  parentId?: string
  threadId?: string
  senderOpenId: string
  senderUnionId?: string
  senderType: string
  senderName?: string
  messageType: string
  rawContent: string
  text: string
  mentions: FeishuMention[]
  createTimeMs: number
}

export interface FeishuMessageItem {
  messageId: string
  msgType: string
  content: string
  createTimeMs: number
  senderId?: string
  senderType?: string
  upperMessageId?: string
  deleted?: boolean
  mentions?: FeishuMention[]
}

export interface FeishuReceiveTarget {
  receiveIdType: 'chat_id' | 'open_id'
  receiveId: string
}

export interface FeishuReplyResult {
  messageId: string
  threadId?: string
  repliedInThread: boolean
}

export type FeishuMessageHandler = (
  msg: FeishuIncomingMessage
) => Promise<void | { completion?: Promise<unknown> }>

export interface FeishuStopAction {
  appId: string
  messageId: string
  operatorOpenId: string
  requestId: string
}

export interface QuestionAction {
  appId: string
  messageId: string
  operatorOpenId: string
  choice?: number
  form?: Record<string, unknown>
}

export type QuestionHandler = (action: QuestionAction) => { type: 'info' | 'error'; content: string }
export type FeishuStopHandler = (action: FeishuStopAction) => Promise<void>
export type FeishuStatusHandler = (status: BotConnectionSnapshot) => void

export interface MediaMessage {
  type: 'image' | 'file'
  key: string
  uuid: string
  destination: FeishuReceiveTarget | { messageId: string; replyInThread: boolean }
}

// Only a structured rejection permits a delivery fallback.
export function explicitlyRejected(err: unknown): boolean {
  const code = (err as { feishuCode?: unknown } | null)?.feishuCode
  return typeof code === 'number' && Number.isInteger(code) && code > 0
}

export interface FeishuClient {
  resolveSenderName?(openId: string): Promise<string | undefined>
  uploadMedia?(type: 'image' | 'file', name: string, data: Uint8Array<ArrayBuffer>, check?: () => void): Promise<string>
  sendMedia?(message: MediaMessage, check?: () => void): Promise<FeishuReplyResult>
  start(onMessage: FeishuMessageHandler, onStatus?: FeishuStatusHandler, onStop?: FeishuStopHandler, onQuestion?: QuestionHandler): Promise<void>
  stop(): Promise<void>
  getStatus(): BotConnectionSnapshot
  refreshBotInfo(options?: { force?: boolean }): Promise<FeishuBotInfo>
  addReaction(messageId: string, emojiType: string): Promise<string | null>
  deleteReaction(messageId: string, reactionId: string): Promise<void>
  replyCard(params: {
    messageId: string
    card: Record<string, unknown>
    replyInThread: boolean
    uuid?: string
  }, check?: () => void): Promise<FeishuReplyResult>
  patchCard(messageId: string, card: Record<string, unknown>, check?: () => void): Promise<void>
  replyText(params: {
    messageId: string
    text: string
    replyInThread: boolean
    uuid?: string
  }): Promise<FeishuReplyResult>
  sendCard(params: {
    target: FeishuReceiveTarget
    card: Record<string, unknown>
    uuid?: string
  }, check?: () => void): Promise<{ messageId: string }>
  getMessage(messageId: string, signal?: AbortSignal): Promise<FeishuMessageItem[]>
}
