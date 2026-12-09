// Dynamic plugin directory probing, stable MCP bridge sync (worker-side, uses node:fs/promises)
// plus re-export of pure setup command builders.
import { randomUUID } from 'node:crypto'
import { access, chmod, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { SetupSnapshot } from '../types'

export * from './setup-commands'

const PLUGIN_ID = 'feishu-bots'

export const defaultStableMcpBridgePath = (): string => join(homedir(), '.orca-feishu-bots', 'mcp-bridge.ts')

export type PluginDirInfo = Pick<SetupSnapshot, 'pluginDir' | 'mcpBridgePath' | 'pluginDirSource'>

export const UNRESOLVED_PLUGIN_DIR: PluginDirInfo = {
  pluginDir: null,
  mcpBridgePath: null,
  pluginDirSource: 'unresolved'
}

export function currentModuleUrl(): string {
  return import.meta.url
}

/** `<dir>/src/core/setup-guide.ts` -> `<dir>`, only for `file:` URLs. */
export function pluginDirFromModuleUrl(moduleUrl: string | undefined): string | null {
  if (!moduleUrl || !moduleUrl.startsWith('file:')) return null
  try {
    return dirname(dirname(dirname(fileURLToPath(moduleUrl))))
  } catch {
    return null
  }
}

async function isThisPluginRoot(dir: string): Promise<boolean> {
  try {
    await access(join(dir, 'scripts', 'mcp-bridge.ts'))
    const manifest = JSON.parse(await readFile(join(dir, 'orca-plugin.json'), 'utf8')) as { id?: unknown }
    return manifest.id === PLUGIN_ID
  } catch {
    return false
  }
}

export async function resolvePluginDir(options: { moduleUrl?: string; cwd?: string }): Promise<PluginDirInfo> {
  const candidates: Array<{ source: 'module' | 'cwd'; dir: string | null }> = [
    { source: 'module', dir: pluginDirFromModuleUrl(options.moduleUrl) },
    { source: 'cwd', dir: options.cwd ?? null }
  ]
  for (const { source, dir } of candidates) {
    if (dir && (await isThisPluginRoot(dir))) {
      const root = resolve(dir)
      return {
        pluginDir: root,
        mcpBridgePath: join(root, 'scripts', 'mcp-bridge.ts'),
        pluginDirSource: source
      }
    }
  }
  return UNRESOLVED_PLUGIN_DIR
}

/** Atomically mirrors `scripts/mcp-bridge.ts` into a version-independent path so plugin updates never break Bot MCP configs. */
export async function syncStableMcpBridge(
  sourcePath: string,
  targetPath = defaultStableMcpBridgePath()
): Promise<string> {
  const content = await readFile(sourcePath, 'utf8')
  const resolvedTarget = resolve(targetPath)
  const existing = await readFile(resolvedTarget, 'utf8').catch(() => null)
  if (existing === content) return resolvedTarget
  await mkdir(dirname(resolvedTarget), { recursive: true, mode: 0o700 })
  const tmpPath = `${resolvedTarget}.${process.pid}-${randomUUID()}.tmp`
  try {
    await writeFile(tmpPath, content, { encoding: 'utf8', mode: 0o700 })
    await chmod(tmpPath, 0o700)
    await rename(tmpPath, resolvedTarget)
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined)
    throw err
  }
  return resolvedTarget
}
