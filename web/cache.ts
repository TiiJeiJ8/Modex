import type { HostRequest } from './host.js'

export interface RetainedFile {
  id: string
  name?: string
  bytes?: number
  reason: 'protected' | 'unknown' | 'failed'
}

export interface CacheReport {
  count: number
  bytes: number
  protected: number
  removed: number
  failed: number
  limitMB: number
  unknown?: number | null
  verified?: boolean
  retained?: RetainedFile[]
  reason?: 'source' | 'read' | 'missing' | 'changed' | null
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isCacheLimit(value: unknown): value is number {
  return count(value) && value >= 1 && value <= 1024
}

function retained(value: unknown): value is RetainedFile {
  return record(value) && typeof value.id === 'string' && value.id.length > 0 &&
    (value.name === undefined || typeof value.name === 'string') &&
    (value.bytes === undefined || count(value.bytes)) &&
    (value.reason === 'protected' || value.reason === 'unknown' || value.reason === 'failed')
}

export function isCacheReport(value: unknown): value is CacheReport {
  return record(value) && count(value.count) && count(value.bytes) && count(value.protected) &&
    count(value.removed) && count(value.failed) && isCacheLimit(value.limitMB) &&
    (value.unknown == null || count(value.unknown)) && value.protected + (value.unknown ?? 0) <= value.count &&
    (value.verified === undefined || typeof value.verified === 'boolean') &&
    (value.retained === undefined || Array.isArray(value.retained) && value.retained.every(retained)) &&
    (value.reason == null || value.reason === 'source' || value.reason === 'read' ||
      value.reason === 'missing' || value.reason === 'changed')
}

export function canClearCache(report: CacheReport): boolean {
  if (report.verified === false && report.unknown == null) return false
  return report.count > report.protected + (report.unknown ?? 0)
}

export async function loadCache(request: HostRequest, remove: boolean, limitMB?: number): Promise<CacheReport> {
  if (limitMB !== undefined && !isCacheLimit(limitMB)) throw new Error('操作失败，请刷新后重试。')
  const fields = limitMB === undefined ? {} : { limitMB }
  const report: unknown = await request(remove ? 'clearCache' : 'cacheInfo', fields)
  if (!isCacheReport(report)) throw new Error('操作失败，请刷新后重试。')
  return report
}

export async function openCacheFolder(request: HostRequest, uploadId: string): Promise<void> {
  const opened: unknown = await request('openCacheFolder', { uploadId })
  if (opened !== true) throw new Error('无法打开缓存文件夹，请重新统计。')
}
