import { execFile, spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { openSync, unlinkSync, readSync, closeSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { readFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import type { PluginUpdate } from '../types'
import { orcaCommand } from './orca-command'
import { unrefTimer } from './utils'

const key = 'yakwu.feishu-bots'
const catalogUrl = 'https://raw.githubusercontent.com/stablyai/orca-community-plugins/main/orca-catalog.json'
const tagsUrl = 'https://api.github.com/repos/yakwu/orca-feishu-bots/git/matching-refs/tags/'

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
  if (source.kind === 'git' && repo.test(source.url ?? '') && stable(source.ref?.replace(/^refs\/tags\//, ''))) return tagsUrl
}

function orcaVersion(signal: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(orcaCommand(), ['--version'], { signal, timeout: 5000, windowsHide: true, maxBuffer: 1024 }, (err, stdout) => {
      if (err) reject(err)
      else resolve(stdout.trim())
    })
  })
}

interface Release { version: string; minimumOrca?: string }

export function latestCompatible(current: string, releases: Release[], host?: string) {
  let latest: string | undefined
  for (const { version, minimumOrca } of releases) {
    if (minimumOrca != null && (!host || !stable(host) || !stable(minimumOrca) || newerVersion(host, minimumOrca))) continue
    latest = newerVersion(latest ?? current, version) ?? latest
  }
  return latest
}

export async function checkUpdate(dir: string, signal: AbortSignal): Promise<string | undefined> {
  // Orca 的 plugin list 省略了 Git ref，必须从当前内容哈希对应的安装记录区分标签和固定提交。
  const hash = basename(dir)
  if (basename(dirname(dir)) !== key || !/^[a-f0-9]{64}$/.test(hash)) return
  const record = join(dirname(dir), '.install-provenance', hash + '.json')
  const { entry } = JSON.parse(await readFile(record, 'utf8'))
  const manifest = JSON.parse(await readFile(join(dir, 'orca-plugin.json'), 'utf8'))
  if (entry.pluginKey !== key || entry.contentHash !== hash || entry.version !== manifest.version) return
  const url = updateFeed(entry.source)
  if (!url) return
  const response = await fetch(url, { signal })
  if (!response.ok) throw new Error('Update check failed')
  const data = await response.json()
  if (url === tagsUrl) {
    const tags = data.map(({ ref }: { ref: string }) => ({ version: ref.replace(/^refs\/tags\//, '') }))
    return latestCompatible(manifest.version, tags)
  }
  const releases: Release[] = data.plugins.find((plugin: { id: string }) => plugin.id === key)?.releases ?? []
  const host = releases.some(r => r.minimumOrca != null) ? await orcaVersion(signal) : undefined
  return latestCompatible(manifest.version, releases, host)
}

type Outcome = 'updated' | 'up-to-date' | 'approval' | 'timeout' | 'launch' | 'failed' | 'network' | 'invalid'

export function updateOutcome(code: number | null, output: string): Outcome {
  if (code === 3) return 'approval'
  try {
    const { result, error } = JSON.parse(output)
    if (code === 0 && (result?.status === 'updated' || result?.status === 'up-to-date')) return result.status
    if (/network|fetch|offline|timeout|ENOTFOUND/i.test(error?.message ?? '')) return 'network'
  } catch { /* 输出可能被截断。 */ }
  return code === 0 ? 'invalid' : 'failed'
}

function launchUpdate(fd: number) {
  return spawn(orcaCommand(), ['plugin', 'update', key, '--json'], {
    detached: true, stdio: ['ignore', fd, 'ignore'], windowsHide: true
  })
}

export async function runUpdate(timeoutMs = 90000, launch = launchUpdate): Promise<Outcome> {
  // 先移除临时文件名，子进程持有独立描述符，宿主重启后仍能写完。
  const path = join(tmpdir(), 'orca-update-' + randomUUID())
  const fd = openSync(path, 'wx+', 0o600)
  try {
    unlinkSync(path)
    return await new Promise<Outcome>((resolve) => {
      const child = launch(fd)
      let settled = false
      const timer = setTimeout(() => finish('timeout'), timeoutMs)
      function finish(result: Outcome) {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolve(result)
      }
      child.once('error', () => finish('launch'))
      child.once('exit', code => {
        if (settled) return
        try {
          const bytes = new Uint8Array(16384)
          const length = readSync(fd, bytes, 0, bytes.length, 0)
          finish(updateOutcome(code, new TextDecoder().decode(bytes.subarray(0, length))))
        } catch { finish(code === 3 ? 'approval' : 'failed') }
      })
      child.unref()
    })
  } finally { closeSync(fd) }
}

export function createUpdater(changed: () => void, check = checkUpdate, run: () => Promise<Outcome> = runUpdate) {
  let state: PluginUpdate | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let stopped = false
  let checking: AbortController | undefined

  function publish(next?: PluginUpdate) {
    if (stopped || next === state) return
    state = next
    changed()
  }

  async function refresh(dir: string) {
    const previous = state
    if (stopped || checking || previous?.status === 'updating') return
    const controller = checking = new AbortController()
    const timeout = unrefTimer(setTimeout(() => controller.abort(), 15000))
    try {
      const latestVersion = await check(dir, controller.signal)
      if (controller.signal.aborted || state !== previous || latestVersion === previous?.latestVersion) return
      publish(latestVersion ? { latestVersion, status: 'available' } : undefined)
    } catch { /* 离线时保留上次成功的检测结果。 */ }
    finally {
      clearTimeout(timeout)
      checking = undefined
    }
  }

  async function update() {
    if (stopped || !state || state.status === 'updating' || state.status === 'approval') return
    const { latestVersion } = state
    publish({ latestVersion, status: 'updating' })
    const outcome = await run().catch(() => 'launch' as const)
    if (outcome === 'updated' || outcome === 'up-to-date') publish()
    else if (outcome === 'approval') publish({ latestVersion, status: 'approval' })
    else publish({ latestVersion, status: 'failed', reason: outcome })
    return outcome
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
      checking?.abort()
      clearTimeout(timer)
    }
  }
}
