import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { rpcError } from '../src/rpc.mjs'

test('Codex RPC replies preserve actionable error flags', async () => {
  const lines = await readFile(new URL('./fixtures/rpc-v1.jsonl', import.meta.url), 'utf8')
  for (const line of lines.trim().split('\n')) {
    const { error, flag } = JSON.parse(line)
    assert.equal(rpcError(error)[flag], true)
  }
})
