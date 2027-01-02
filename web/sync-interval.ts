import { local } from './storage.js'

export const SYNC_INTERVAL_KEY = 'modex.syncInterval'
export const SYNC_INTERVAL_CHANGE = 'modex-sync-interval'
export const SYNC_INTERVAL_OPTIONS = [500, 1000, 2000, 5000] as const

export type SyncInterval = typeof SYNC_INTERVAL_OPTIONS[number]

export function isSyncInterval(value: unknown): value is SyncInterval {
  return value === 500 || value === '500' ||
    value === 1000 || value === '1000' ||
    value === 2000 || value === '2000' ||
    value === 5000 || value === '5000'
}

export function readSyncInterval(): SyncInterval {
  const value = local.get(SYNC_INTERVAL_KEY)
  return isSyncInterval(value) ? Number(value) as SyncInterval : 2000
}

export function saveSyncInterval(value: unknown): SyncInterval {
  const interval = isSyncInterval(value) ? Number(value) as SyncInterval : 2000
  local.set(SYNC_INTERVAL_KEY, String(interval))
  return interval
}
