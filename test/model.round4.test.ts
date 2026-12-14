// Review round 4: whole-line Markdown around trailer fields (regression of the round-3 change).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { buildRunModel, parseVerdict } from '../src/model.ts'
import { completeRaw, REVIEW2 } from './fixtures.ts'

type Json = Record<string, any>
const lines = (...l: string[]) => l.join(String.fromCharCode(10))
const PASS0 = { verdict: 'PASS', blocking: [], suggestions: [] }

test('whole-line bold trailer: PASS with 0 blocking', () => {
  assert.deepEqual(parseVerdict(lines('Done.', '**VERDICT: PASS**', '**BLOCKING: none**', '**SUGGESTIONS: none**')), PASS0)
})

test('whole-line backtick trailer: PASS with 0 blocking', () => {
  assert.deepEqual(parseVerdict(lines('Done.', '`VERDICT: PASS`', '`BLOCKING: none`', '`SUGGESTIONS: none`')), PASS0)
})

test('marked-up empty values (__none__, `none`, *none*) are empty', () => {
  assert.deepEqual(parseVerdict(lines('VERDICT: PASS', 'BLOCKING: __none__', 'SUGGESTIONS: `none`')), PASS0)
  assert.deepEqual(parseVerdict(lines('VERDICT: PASS', 'BLOCKING: *none*', 'SUGGESTIONS: _none_')), PASS0)
})

test('earlier forms still work: field-name bold, dunder names, a real bold item', () => {
  assert.deepEqual(parseVerdict(lines('**VERDICT:** PASS', '**BLOCKING:** none', '**SUGGESTIONS:** none')), PASS0)
  assert.deepEqual(parseVerdict(lines('VERDICT: CHANGES_REQUESTED', 'BLOCKING: __init__.py:12 imports a native module', 'SUGGESTIONS: none')), {
    verdict: 'CHANGES_REQUESTED',
    blocking: ['__init__.py:12 imports a native module'],
    suggestions: []
  })
  const real = parseVerdict(lines('**VERDICT:** CHANGES_REQUESTED', '**BLOCKING:** src/a.ts:1 — x — y', '**SUGGESTIONS:** none'))
  assert.deepEqual(real, { verdict: 'CHANGES_REQUESTED', blocking: ['src/a.ts:1 — x — y'], suggestions: [] })
  // A bold field name followed by a bold value is not a whole-line pair.
  assert.deepEqual(parseVerdict(lines('VERDICT: CHANGES_REQUESTED', '**BLOCKING:** **src/b.ts:2 broken**', 'SUGGESTIONS: none'))?.blocking, ['src/b.ts:2 broken'])
})

test('the review card and event of the fixture run read PASS with 0 blocking for a whole-line bold trailer', () => {
  const raw = completeRaw() as unknown as Json
  const r2 = raw.inbox.result.messages.find((m: Json) => m.sequence === 6)
  r2.body = r2.body.replace('VERDICT: PASS', '**VERDICT: PASS**').replace('BLOCKING: none', '**BLOCKING: none**').replace('SUGGESTIONS: none', '**SUGGESTIONS: none**')
  assert.match(r2.body, /\*\*BLOCKING: none\*\*/)
  const model = buildRunModel(raw)
  const node = model.nodes.find((n) => n.dispatchId === REVIEW2)!
  assert.equal(node.verdict, 'PASS')
  assert.deepEqual(node.blocking, [])
  assert.ok(model.events.some((e) => e.title === 'Review r2: PASS'))
  assert.ok(!model.events.some((e) => /blocking/.test(e.title) && /r2/.test(e.title)))
  assert.equal(model.statusText, 'PASS after 2 review rounds')
})
