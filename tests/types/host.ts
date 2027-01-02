import type { HostRequest, HostReply, HostEvent, HostResults, HostParams, WireRequest, View } from '../../web/host.js'
import type { CacheReport } from '../../web/cache.js'
import type { DraftRecord, DraftMention, EditRecoveryRecord } from '../../web/types/draft.js'

declare const request: HostRequest
const info: Promise<CacheReport> = request('cacheInfo', { limitMB: 16 })
const cleared: Promise<CacheReport> = request('clearCache')
const opened: Promise<true> = request('openCacheFolder', { uploadId: 'file' })
const receipt: Promise<HostResults['send']> = request('send', { threadId: 'thread', text: 'body' }, 'operation')
const error: HostReply<'edit'> = { id: 'operation', error: 'failed', uncertain: true, recoverEdit: true }
const empty: HostReply<'leave'> = { id: 'operation' }
const delta: HostEvent = { event: 'delta', threadId: 'thread', turnId: 'turn', itemId: 'item', delta: 'text' }
export { info, cleared, opened, receipt, error, empty, delta }
export type ActionFields = HostParams[keyof HostParams]

declare const recoveryView: View
const recovery: HostReply<'edit'> = {
  id: 'edit-operation', error: 'delivery unknown', uncertain: true, recoverEdit: true, recoveryView
}
const oldRecovery: HostReply<'edit'> = { id: 'old-operation', error: 'unknown', recoveryView: {} }
const omittedReport: HostReply<'cacheInfo'> = { id: 'old-peer' }
const nullResult: HostReply<'stop'> = { id: 'stop-operation', result: null }
const wireSend: WireRequest<'send'> = {
  action: 'send', id: 'operation', revision: 2, threadId: 'thread', text: 'body',
  mentions: [{ type: 'file', name: 'README.md' }]
}
const wireLeave: WireRequest<'leave'> = { action: 'leave', id: 'operation', revision: 2 }
const control = request('control', { threadId: 'thread', operation: 'wait', revision: 2 }, 'control-id')
const normalPermission = request('send', { threadId: 'thread', text: 'body', permission: 'ask', confirmFullAccess: false, mode: null })
const fullPermission = request('send', { threadId: 'thread', text: 'body', permission: 'full', confirmFullAccess: true })
const defaultFields = request('leave', undefined, 'leave-id')
const receiptState: Promise<'pending' | 'accepted' | 'failed' | 'unknown'> = request('receipt', { operation: 'operation' })
const completion: HostResults['complete'] = [
  { type: 'file', path: 'README.md', name: 'README.md', indices: null, size: null },
  { type: 'skill', name: 'review', description: 'Review changes' }
]
const agents: HostResults['agents'] = [{ id: 'agent', name: 'agent', role: null }]
const board: HostResults['board'] = [{ id: 'thread', recent: [{ turnId: 'turn', activity: 'done', fileCount: 0 }] }]
const updates: HostEvent = { event: 'updates', state: {
  current: '0.0.0', status: 'ready', preferences: { autoCheck: true, autoInstall: false, hours: 6 },
  notes: { 'zh-CN': '更新', en: 'Updates' }
} }
const question: HostEvent = { event: 'update', view: { id: 'thread', turn: null, questions: [
  { id: 1, turnId: 'turn', fields: [{ id: 'choice', question: 'Choose', options: null }] }
] } }
const resourceDelta: HostEvent = { event: 'delta', threadId: 'thread', turnId: 'turn', itemId: 'item', delta: ')',
  resources: [{ target: 'README.md', name: 'README.md', kind: 'file', url: '/resource/example' }] }
const legacyDraft: DraftRecord = { text: 'old', files: [{ id: 'upload' }], annotations: ['selection'], top: 8 }
const draftLink: DraftMention = { type: 'thread', id: 'thread', marker: '@thread' }
const editCopy: EditRecoveryRecord = {
  threadId: 'thread', turnId: 'turn', operation: 'edit', text: 'body', state: 'unknown', files: []
}
export { recovery, oldRecovery, omittedReport, nullResult, wireSend, wireLeave, control, defaultFields,
  receiptState, completion, agents, board, updates, question, resourceDelta, legacyDraft, draftLink, editCopy,
  normalPermission, fullPermission }

// Cache actions intentionally share fields, so a runtime choice remains a valid call.
declare const cacheAction: 'cacheInfo' | 'clearCache'
const cacheChoice: Promise<CacheReport> = request(cacheAction, { limitMB: 16 })
export { cacheChoice }
declare const correlatedCall: ['send', HostParams['send']] | ['revokeDevice', HostParams['revokeDevice']]
const correlatedResult: Promise<HostResults['send'] | HostResults['revokeDevice']> = request(...correlatedCall)
export { correlatedResult }

declare const unrelatedAction: 'send' | 'revokeDevice'
declare const unrelatedFields: HostParams['send'] | HostParams['revokeDevice']
// @ts-expect-error An action union cannot authorize the fields for just one possible action.
request(unrelatedAction, { threadId: 'thread', text: 'body' })
// @ts-expect-error Independent unions have no established action/fields correlation.
request(unrelatedAction, unrelatedFields)
// @ts-expect-error An explicit union type argument must preserve the same correlation.
request<'send' | 'revokeDevice'>('send', { deviceId: 'device' })
// @ts-expect-error The third argument is the operation ID string.
request('send', { threadId: 'thread', text: 'body' }, 2)
// @ts-expect-error Revisions are numeric fields at the request level.
request('control', { threadId: 'thread', operation: 'wait', revision: '2' })
// @ts-expect-error A full access request requires the explicit confirmation.
request('send', { threadId: 'thread', text: 'body', permission: 'full' })
// @ts-expect-error Thread mentions must be expanded into text before sending.
request('send', { threadId: 'thread', text: 'body', mentions: [draftLink] })
// @ts-expect-error Wire fields remain correlated with the action discriminator.
const mixedWire: WireRequest = { action: 'send', id: 'operation', deviceId: 'device' }
// @ts-expect-error Revision stays flat on the wire envelope.
const nestedWire: WireRequest<'control'> = { action: 'control', id: 'operation', fields: { revision: 2 }, threadId: 'thread', operation: 'wait' }
// @ts-expect-error A wire request always needs its request identifier.
const noWireId: WireRequest<'leave'> = { action: 'leave' }
// @ts-expect-error Failures carry errors and recovery metadata, not success results.
const mixedReply: HostReply<'send'> = { id: 'operation', error: 'failed', result: { turnId: 'turn' } }
// @ts-expect-error A file completion requires its path.
const missingPath: HostResults['complete'] = [{ type: 'file', name: 'README.md' }]
// @ts-expect-error Receipt results are status strings.
const objectReceipt: HostResults['receipt'] = { status: 'accepted' }
// @ts-expect-error Delta events identify the item as well as the thread and turn.
const missingItem: HostEvent = { event: 'delta', threadId: 'thread', turnId: 'turn', delta: 'text' }
void [mixedWire, nestedWire, noWireId, mixedReply, missingPath, objectReceipt, missingItem]

// @ts-expect-error A folder request requires an upload ID.
request('openCacheFolder')
// @ts-expect-error Numeric fields must not be stringified.
request('cacheInfo', { limitMB: '16' })
// @ts-expect-error A report is not a folder acknowledgement.
const invalid: Promise<boolean> = request('clearCache')
void invalid
// @ts-expect-error Device removal needs the device identifier.
request('revokeDevice', { threadId: 'thread' })
// @ts-expect-error Approval and answer payloads are distinct.
request('approve', { threadId: 't', turnId: 'u', requestId: 1, skip: true })
