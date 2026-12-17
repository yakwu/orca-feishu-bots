import { spawn } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { PluginUpdate } from '../types'
import { orcaCommand } from './orca-command'
import { unrefTimer } from './utils'

const key = 'yakwu.feishu-bots'
const catalogUrl = 'https://raw.githubusercontent.com/stablyai/orca-community-plugins/main/orca-catalog.json'
const releaseUrl = 'https://api.github.com/repos/yakwu/orca-feishu-bots/releases/latest'

interface Source {
  kind: string
  url?: string
  ref?: string
  marketplace?: { url: string; ref: string }
}

function stable(value: unknown): string | undefined {
  if (typeof value !== 'string') return
  return /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value)?.[1]
}

export function newerVersion(current: string, candidate: unknown): string | undefined {
  const installed = stable(current)
  const latest = stable(candidate)
  if (!installed || !latest) return
  const parts = installed.split('.')
  for (const [index, part] of latest.split('.').entries()) {
    if (part !== parts[index]) return BigInt(part) > BigInt(parts[index]) ? latest : undefined
  }
}

export function updateFeed(source: Source): string | undefined {
  if (source.kind === 'marketplace' && source.marketplace?.ref === 'main' &&
      /^https:\/\/github\.com\/stablyai\/orca-community-plugins(?:\.git)?$/.test(source.marketplace.url)) return catalogUrl
  const repo = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)yakwu\/orca-feishu-bots(?:\.git)?$/
  if (source.kind === 'git' && repo.test(source.url ?? '') && stable(source.ref?.replace(/^refs\/tags\//, ''))) return releaseUrl
}

export async function checkUpdate(dir: string): Promise<string | undefined> {
  // Orca 的 plugin list 省略了 Git ref，必须从当前内容哈希对应的安装记录区分标签和固定提交。
  const hash = basename(dir)
  if (basename(dirname(dir)) !== key || !/^[a-f0-9]{64}$/.test(hash)) return
  const record = join(dirname(dir), '.install-provenance', hash + '.json')
  const { entry } = JSON.parse(await readFile(record, 'utf8'))
  const manifest = JSON.parse(await readFile(join(dir, 'orca-plugin.json'), 'utf8'))
  if (entry.pluginKey !== key || entry.contentHash !== hash || entry.version !== manifest.version) return
  const url = updateFeed(entry.source)
  if (!url) return
  const response = await fetch(url, { signal: AbortSignal.timeout(10000) })
  if (!response.ok) throw new Error('Update check failed')
  const data = await response.json()
  if (url === releaseUrl) {
    if (!data.draft && !data.prerelease) return newerVersion(manifest.version, data.tag_name)
    return
  }
  const listing = data.plugins.find((plugin: { id: string }) => plugin.id === key)
  return newerVersion(manifest.version, listing?.releases[0]?.version)
}

function runUpdate(): Promise<number | null> {
  return new Promise((resolve, reject) => {
    const child = spawn(orcaCommand(), ['plugin', 'update', key, '--json'], {
      detached: true, stdio: 'ignore', windowsHide: true
    })
    child.once('error', reject)
    child.once('exit', resolve)
    child.unref()
  })
}

export function createUpdater(changed: () => void, check = checkUpdate, run = runUpdate) {
  let state: PluginUpdate | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false

  function publish(next?: PluginUpdate) {
    if (stopped || next === state) return
    state = next
    changed()
  }

  async function refresh(dir: string) {
    const previous = state
    if (stopped || previous?.status === 'updating') return
    try {
      const latestVersion = await check(dir)
      if (state !== previous || latestVersion === previous?.latestVersion) return
      publish(latestVersion ? { latestVersion, status: 'available' } : undefined)
    } catch { /* 离线时保留上次成功的检测结果。 */ }
  }

  async function update() {
    if (stopped || !state || state.status === 'updating' || state.status === 'approval') return
    const { latestVersion } = state
    publish({ latestVersion, status: 'updating' })
    const code = await run().catch(() => null)
    if (code === 0) publish()
    else publish({ latestVersion, status: code === 3 ? 'approval' : 'failed' })
  }

  return {
    get state() { return state }, refresh, update,
    start(dir: string) {
      const tick = async () => {
        await refresh(dir)
        if (!stopped) timer = unrefTimer(setTimeout(tick, 4 * 60 * 60 * 1000))
      }
      timer = unrefTimer(setTimeout(tick, 30000))
    },
    stop() {
      stopped = true
      clearTimeout(timer)
    }
  }
}
