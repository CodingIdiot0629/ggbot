import assert from 'node:assert/strict'
import { versions } from 'node:process'
import { test } from 'node:test'

test('the Agent test entry runs in standalone Node.js', () => {
  assert.equal(versions.electron, undefined)
})
