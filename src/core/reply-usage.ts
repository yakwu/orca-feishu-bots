import type { RequestUsageAttribution } from '../types'

/** Values shown in a reply card use the same request-scoped attribution ledger as the panel. */
export interface ReplyUsage {
  models: string[]
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  estimatedUsd: number | null
  status: RequestUsageAttribution['status']
  hasUnpricedModels?: boolean
}

export function replyUsageFromAttribution(usage: RequestUsageAttribution): ReplyUsage {
  return {
    models: usage.byModel.map(entry => entry.model),
    input: usage.total.input,
    output: usage.total.output,
    cacheRead: usage.total.cacheRead,
    cacheWrite: usage.total.cacheWrite,
    estimatedUsd: usage.costUsd,
    status: usage.status,
    ...(usage.hasUnpricedModels ? { hasUnpricedModels: true } : {})
  }
}
