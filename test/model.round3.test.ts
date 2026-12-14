// Review round 3 suggestion: strip only paired Markdown markers.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseVerdict, stripMarkers } from '../src/model.ts'

test('suggestion: only paired markers are stripped; names keep their underscores', () => {
  assert.equal(stripMarkers('**none**'), 'none')
  assert.equal(stripMarkers('`a.ts:1`'), 'a.ts:1')
  assert.equal(stripMarkers('__bold__'), '__bold__', 'a bare dunder-like word stays')
  assert.equal(stripMarkers('__init__.py:12 imports fail'), '__init__.py:12 imports fail')
  assert.equal(stripMarkers('_private helper leaks'), '_private helper leaks')
  assert.equal(stripMarkers('**`x.ts:3` broken**'), '`x.ts:3` broken')
  assert.deepEqual(parseVerdict('VERDICT: CHANGES_REQUESTED\nBLOCKING: __init__.py:12 imports a native module; _helpers.py:4 unused\nSUGGESTIONS: none'), {
    verdict: 'CHANGES_REQUESTED',
    blocking: ['__init__.py:12 imports a native module', '_helpers.py:4 unused'],
    suggestions: []
  })
  assert.deepEqual(parseVerdict('**VERDICT:** PASS\n**BLOCKING:** none\n**SUGGESTIONS:** none'), { verdict: 'PASS', blocking: [], suggestions: [] })
})
