import type { RequestUsageAttribution } from '../types'

/** Values shown in a reply card use the same request-scoped attribution ledger as the panel. */
export interface ReplyUsage {
  modelScopes: Array<{ scope: string; models: string[] }>
  input: number | null
  output: number | null
  cacheRead: number | null
  cacheWrite: number | null
  estimatedUsd: number | null
  status: RequestUsageAttribution['status']
  estimateReason: 'complete' | 'incomplete' | 'unpriced' | 'unavailable'
  hasUnpricedModels?: boolean
}

export function replyUsageFromAttribution(usage: RequestUsageAttribution, options: { requestStatus?: string } = {}): ReplyUsage {
  const failedOrTimedOut = options.requestStatus === 'failed' || options.requestStatus === 'timeout'
  const complete = usage.status === 'final' && !failedOrTimedOut && !usage.hasUnpricedModels && !usage.unattributedCount && !usage.remoteNodes
  const modelScopes = (usage.nodes ?? [])
    .filter(node => node.models?.length || node.model)
    .map(node => ({
      scope: node.role === 'primary' ? '主 Bot（' + node.name + '）' : node.role + '（' + node.name + '）',
      models: node.models?.length ? node.models : [node.model!]
    }))
  return {
    modelScopes,
    input: complete ? usage.total.input : null,
    output: complete ? usage.total.output : null,
    cacheRead: complete ? usage.total.cacheRead : null,
    cacheWrite: complete ? usage.total.cacheWrite : null,
    estimatedUsd: complete ? usage.costUsd : null,
    status: usage.status,
    estimateReason: usage.status === 'pending' ? 'unavailable' : complete ? 'complete' : usage.hasUnpricedModels ? 'unpriced' : 'incomplete',
    ...(usage.hasUnpricedModels ? { hasUnpricedModels: true } : {})
  }
}
