import test from 'node:test'
import assert from 'node:assert/strict'
import { activity } from './reference/activity.mjs'
import { runtimeModule } from './runtime.mjs'

const { eventLayer, exceptionCounts, isTurnResult, timelineItems } = await import(runtimeModule('timeline.js'))

const message = (id, phase, text = id) => ({ id, role: 'agent', phase, text })
const command = (id, status = 'completed', exitCode = 0) => ({ id, role: 'tool', kind: 'command', status, exitCode })
const turn = (items, status = 'completed') => ({ id: 'turn', status, items })
const shown = rows => rows.filter(row => !row.folded && row.group !== 'work').flatMap(row => row.items ?? [row]).map(item => item.id)
const replay = rows => rows.filter(row => row.group !== 'work').flatMap(row => row.items ?? [row]).map(item => item.id)

test('one execution summary preserves result anchors and expands in original order', () => {
  const items = [
    { id: 'user', role: 'user', text: 'task' }, message('comment-1', 'commentary'), command('read'),
    message('partial', 'partial_answer'), { id: 'decision', role: 'decision', text: 'mobile' },
    { id: 'supplement', role: 'user', text: 'also check keyboard' }, message('comment-2', 'commentary'), command('check', 'failed', 1),
    { id: 'plan', role: 'plan', text: 'Plan' }, { id: 'compact', role: 'tool', kind: 'contextCompaction', status: 'completed' },
    message('final', 'final_answer'), message('legacy', undefined)
  ]
  const rows = timelineItems(turn(items))
  assert.equal(rows.filter(row => row.group === 'work').length, 1)
  assert.deepEqual(shown(rows), ['user', 'partial', 'supplement', 'plan', 'final', 'legacy'])
  assert.deepEqual(replay(rows), items.map(item => item.id))
  assert.equal(rows[1].group, 'work')
  assert.equal(eventLayer(items[4]), 'decision')
  assert.equal(eventLayer(items[9]), 'system')
})

test('running turns group consecutive tools and retain the latest commentary beside results', () => {
  const items = [message('old', 'commentary'), command('done'), message('partial', 'partial_answer'),
    message('latest', 'commentary'), command('current', 'inProgress')]
  const rows = timelineItems(turn(items, 'inProgress'))
  assert.deepEqual(shown(rows), ['done', 'partial', 'latest', 'current'])
  const consecutive = timelineItems(turn([items[1], items[4]], 'inProgress'))
  assert.equal(consecutive.length, 1)
  assert.deepEqual(consecutive[0].items, [items[1], items[4]])
  assert.deepEqual(replay(rows), items.map(item => item.id))
  assert.equal(rows.filter(row => row.group === 'work').length, 1)
  assert.deepEqual(shown(timelineItems(turn([...items, message('follow-up', 'commentary')], 'inProgress'))),
    ['done', 'partial', 'current', 'follow-up'])
  const compact = { id: 'compact', role: 'tool', kind: 'contextCompaction', status: 'completed' }
  assert.equal(timelineItems(turn([...items, compact], 'inProgress')).find(row => row.id === 'compact').folded, true)
  const compressing = timelineItems(turn([{ ...compact, status: 'inProgress' }], 'inProgress'))
  assert.equal(compressing.some(row => row.group === 'work'), false)
})

test('interrupted, failed and missing-result turns retain the last useful progress', () => {
  assert.equal(isTurnResult(message('partial', 'partial_answer')), false)
  assert.equal(isTurnResult(message('legacy', undefined)), true)
  for (const status of ['interrupted', 'failed', 'completed']) {
    const rows = timelineItems(turn([message('old', 'commentary'), command('run'), message('latest', 'commentary')], status))
    assert.deepEqual(shown(rows), ['latest'])
    assert.equal(rows.filter(row => row.group === 'work').length, 1)
  }
})

test('plan and final are merged only when the complete bodies match exactly', () => {
  const plan = { id: 'plan', role: 'plan', text: '# Plan\nbody' }
  const final = message('final', 'final_answer', plan.text)
  const merged = timelineItems(turn([plan, final]))
  assert.deepEqual(shown(merged), ['plan'])
  assert.deepEqual(merged[0].aliases, ['final'])
  for (const text of [plan.text + '\n', '# Plan\nBody', 'Summary']) {
    assert.deepEqual(shown(timelineItems(turn([plan, { ...final, text }]))), ['plan', 'final'])
  }
})

test('exceptions retain precise categories regardless of a later successful result', () => {
  const fixtures = [
    [{ type: 'commandExecution', status: 'completed', exitCode: 1 }, 'commandExit'],
    [{ type: 'commandExecution', status: 'failed' }, 'commandError'],
    [{ type: 'commandExecution', status: 'declined' }, 'approvalDenied'],
    [{ type: 'fileChange', status: 'failed', error: 'ENOENT missing' }, 'fileAccess'],
    [{ type: 'commandExecution', exitCode: 1, aggregatedOutput: 'EACCES permission denied' }, 'permissionDenied'],
    [{ type: 'mcpToolCall', status: 'failed', error: 'server unavailable' }, 'toolError'],
    [{ type: 'error', status: 'failed', error: 'provider stopped' }, 'turnError'],
    [{ type: 'commandExecution', status: 'interrupted', exitCode: 130 }, 'interrupted']
  ]
  const events = fixtures.map(([item, category]) => {
    const event = activity(item)
    assert.equal(event.issueCategory, category)
    return event
  })
  assert.equal(exceptionCounts([...events, command('success'), message('final', 'final_answer')]).length, fixtures.length)
  assert.equal(activity({ type: 'commandExecution', exitCode: 0, status: 'completed' }).issueCategory, undefined)
  for (const output of ['Expected EACCES permission denied', 'Handled ENOENT no such file or directory']) {
    assert.equal(activity({ type: 'commandExecution', exitCode: 0, status: 'completed', aggregatedOutput: output }).issueCategory,
      undefined)
  }
})
