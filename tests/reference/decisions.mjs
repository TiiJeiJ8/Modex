import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { mkdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

// One store is shared by all paired clients of a Host. Writes and replies for a
// thread are serialized so two devices cannot submit the same request twice.
export class DecisionHistory {
  cache = new Map()
  operations = new Map()
  listeners = new Set()

  constructor(directory, persist) {
    this.persist = persist
    this.directory = directory
  }

  key(peer, threadId) {
    return createHash('sha256').update(JSON.stringify([peer.home ?? peer.name, threadId])).digest('hex')
  }

  records(peer, threadId) {
    const key = this.key(peer, threadId)
    if (!this.cache.has(key)) {
      let records = []
      if (this.directory) {
        try {
          const data = JSON.parse(readFileSync(join(this.directory, key + '.json'), 'utf8'))
          if (data.version !== 1 || !Array.isArray(data.records)) throw new Error('问答历史格式无效。')
          records = data.records
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
      }
      this.cache.set(key, records)
    }
    return this.cache.get(key)
  }

  find(peer, threadId, turnId, requestId) {
    return this.records(peer, threadId).find(record => record.turnId === turnId && record.requestId === requestId)
  }

  serialize(peer, threadId, operation) {
    const key = this.key(peer, threadId)
    const result = (this.operations.get(key) ?? Promise.resolve()).then(operation)
    this.operations.set(key, result.catch(() => {}))
    return result
  }

  async save(peer, threadId, records) {
    const key = this.key(peer, threadId)
    if (this.persist) await this.persist({ key, records })
    else if (this.directory) {
      await mkdir(this.directory, { recursive: true, mode: 0o700 })
      const path = join(this.directory, key + '.json')
      const temporary = path + '.' + randomUUID() + '.tmp'
      try {
        await writeFile(temporary, JSON.stringify({ version: 1, records }), { mode: 0o600 })
        await rename(temporary, path)
      } finally {
        await rm(temporary, { force: true })
      }
    }
    this.cache.set(key, records)
  }

  submit(peer, threadId, request, answers, send, skipped = false) {
    return this.serialize(peer, threadId, async () => {
      const previous = this.find(peer, threadId, request.turnId, request.id)
      if (previous && previous.status !== 'uncertain') return previous
      if (request.fields.some(field => field.isSecret)) throw new Error('敏感提问无法保存。')
      const records = this.records(peer, threadId)
      const index = previous ? records.indexOf(previous) : records.length
      const record = { id: previous?.id ?? 'decision-' + randomUUID(), requestId: request.id, turnId: request.turnId,
        afterItemId: previous?.afterItemId ?? request.afterItemId, position: previous?.position ?? request.position,
        createdAtMs: previous?.createdAtMs ?? request.createdAtMs,
        fields: request.fields, answers, status: 'uncertain' }
      const prepared = [...records]
      prepared[index] = record
      await this.save(peer, threadId, prepared)
      try {
        await send()
      } catch (error) {
        if (!error.uncertain) await this.save(peer, threadId, records)
        else for (const listener of this.listeners) listener(peer, threadId, record)
        throw error
      }
      const submitted = { ...record, status: skipped ? 'skipped' : 'submitted', submittedAtMs: Date.now() }
      const completed = [...prepared]
      completed[index] = submitted
      try {
        await this.save(peer, threadId, completed)
      } catch (error) {
        error.uncertain = true
        for (const listener of this.listeners) listener(peer, threadId, record)
        throw error
      }
      for (const listener of this.listeners) listener(peer, threadId, submitted)
      return submitted
    })
  }

  remove(peer, threadId) {
    return this.serialize(peer, threadId, async () => {
      const key = this.key(peer, threadId)
      if (this.persist) await this.persist({ key, remove: true })
      else if (this.directory) await rm(join(this.directory, key + '.json'), { force: true })
      this.cache.delete(key)
    })
  }

  retain(peer, threadId, turnIds) {
    return this.serialize(peer, threadId, () =>
      this.save(peer, threadId, this.records(peer, threadId).filter(record => turnIds.has(record.turnId))))
  }

  async fork(peer, threadId, target, turnIds) {
    const records = this.records(peer, threadId).filter(record => turnIds.has(record.turnId))
    await this.serialize(peer, target, () => this.save(peer, target, records.map(record => ({ ...record }))))
  }

  async flush() {
    await Promise.all(this.operations.values())
  }
}

export function decisionText(record) {
  if (record.status === 'skipped') return '已跳过提问'
  return record.fields.map(field => (record.answers[field.id]?.answers ?? []).join('、')).filter(Boolean).join(' · ')
}

export function mergeDecisions(turn, records) {
  if (!turn) return turn
  const decisions = records.filter(record => record.turnId === turn.id)
  if (!decisions.length) return turn
  const ids = new Set(decisions.map(record => record.id))
  const items = turn.items.filter(item => !ids.has(item.id))
  let previous = -1
  for (const record of decisions) {
    const anchor = items.findIndex(item => item.id === record.afterItemId)
    const position = Math.max(previous + 1,
      anchor < 0 ? Math.min(record.position ?? items.length, items.length) : anchor + 1)
    items.splice(position, 0, { ...record, sourceType: 'modexDecision', role: 'decision', layer: 'decision',
      text: decisionText(record), completedAtMs: record.submittedAtMs })
    previous = position
  }
  return { ...turn, items: items.map((item, sequence) => Object.assign(item, { sequence })) }
}
