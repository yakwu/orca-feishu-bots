import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, realpath } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { FeishuClient, MediaMessage } from '../feishu/types'
import type { BridgeRequestRecord } from '../types'
import { errText } from './utils'

export type Media = NonNullable<BridgeRequestRecord['media']>
export interface Attachment { type: 'file' | 'image' | 'inline'; name: string }
export interface NotifyInput { conversationKey: string; text: string; attachments?: Attachment[]; runId?: string }
export const OUTBOX = join(homedir(), 'agent-output', 'feishu')
const MiB = 1024 * 1024
const MAX_COUNT = 5

export function parseAttachments(raw: unknown): Attachment[] {
  // Some gateways serialize array arguments as a JSON string.
  if (typeof raw === 'string') {
    try { raw = JSON.parse(raw) } catch { throw new Error('attachments 需要 JSON 数组。') }
  }
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_COUNT) throw new Error('每次可发送 1 至 5 个附件。')
  return raw.map((value) => {
    const match = typeof value === 'string' && /^(image|file|inline):(.+)$/u.exec(value)
    if (!match) throw new Error('附件格式为 image:文件名、file:文件名或 inline:文件名。')
    const name = match[2]
    if (name.startsWith('.') || name !== name.trim() || /[\/\\:\x00-\x1f\x7f]/u.test(name) || Buffer.from(name).length > 255) {
      throw new Error('仅允许当前请求或会话发件目录中的非隐藏文件名。')
    }
    return { type: match[1] as Attachment['type'], name }
  })
}

// Check the opened inode against the directory entry before reading any bytes. Bound reads even if the file grows.
async function readAttachment(root: string, item: Attachment, remaining: number): Promise<Uint8Array<ArrayBuffer>> {
  const path = join(root, item.name)
  if (await realpath(root) !== root || !item.name || item.name.startsWith('.') || /[\/\\:]/u.test(item.name)) {
    throw new Error('附件路径无效。')
  }
  const entry = await lstat(path)
  if (!entry.isFile() || entry.nlink !== 1 || await realpath(root) !== root) throw new Error('需要普通文件。')
  const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const stat = await handle.stat()
    const current = await lstat(path)
    if (!stat.isFile() || stat.nlink !== 1 || stat.dev !== entry.dev || stat.ino !== entry.ino ||
        current.dev !== stat.dev || current.ino !== stat.ino ||
        await realpath(path) !== path || await realpath(root) !== root) throw new Error('附件路径已变化。')
    const limit = item.type === 'file' ? 30 : 10
    if (!stat.size || stat.size > limit * MiB || stat.size > remaining) {
      throw new Error('附件不能为空，图片上限 10 MiB，文件及整批上限 30 MiB。')
    }
    const data = new Uint8Array(stat.size)
    let offset = 0
    while (offset < data.length) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset)
      if (!bytesRead) throw new Error('附件读取中断。')
      offset += bytesRead
    }
    const after = await handle.stat()
    if (after.nlink !== 1 || after.size !== stat.size || after.mtimeMs !== stat.mtimeMs) throw new Error('附件已变化。')
    return data
  } finally { await handle.close() }
}

export const fingerprint = (parts: unknown[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')

export async function uploadAttachments(
  client: FeishuClient, attachments: Attachment[], signature: string, check: () => void, scope: string, base = OUTBOX
): Promise<Media> {
  if (!client.uploadMedia || !client.sendMedia) throw new Error('当前连接不支持附件。')
  // The authenticated record chooses the namespace. Never accept a directory from the attachment argument.
  if (!/^(req|conv)_[a-zA-Z0-9_-]+$/.test(scope)) throw new Error('附件目录标识无效。')
  const root = join(base, scope)
  let remaining = 30 * MiB
  const files = []
  for (const item of attachments) {
    check()
    try {
      const data = await readAttachment(root, item, remaining)
      remaining -= data.length
      files.push({ ...item, data })
    } catch (err) {
      const reason = err instanceof Error && !('code' in err) ? err.message : '请检查发件目录、文件名和读取权限。'
      throw new Error(`附件 ${files.length + 1} 读取失败。${reason}`)
    }
  }
  const items: Media['items'] = []
  for (const { type, name, data } of files) {
    check()
    try {
      const key = await client.uploadMedia(type === 'inline' ? 'image' : type, name, data, check)
      items.push({ type, key })
    } catch (err) {
      throw new Error(`附件 ${items.length + 1} 上传失败，尚未发送消息。${errText(err)}`)
    }
  }
  return { fingerprint: signature, items, sent: 0 }
}

export const inlineKeys = (media?: Media) => media?.items.filter(item => item.type === 'inline').map(item => item.key)

export async function sendNativeAttachments(
  client: FeishuClient, id: string, media: Media, destination: MediaMessage['destination'],
  check: () => void, save: (state: Media) => Promise<void>
): Promise<Media> {
  const native = media.items.filter(item => item.type !== 'inline')
  for (let index = media.sent; index < native.length; index++) {
    const { type, key } = native[index]
    if (type === 'inline') continue
    check()
    const uuid = fingerprint([id, index]).slice(0, 40)
    try {
      const reply = await client.sendMedia!({ type, key, destination, uuid }, check)
      media = { ...media, sent: index + 1, lastId: reply.messageId }
      await save(media)
    } catch (err) {
      throw new Error(`原生附件已确认 ${media.sent}/${native.length}，请用相同参数重试。${errText(err)}`)
    }
  }
  check()
  return media
}
