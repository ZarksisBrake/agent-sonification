import {readFileSync} from 'node:fs'
import {test} from 'node:test'
import assert from 'node:assert/strict'
import {parseScore, serialize, LEVELS, phrase, MAX_PHRASES} from '../web/score.js'
import {render} from '../web/engine.js'

const example = readFileSync(new URL('../web/example.json', import.meta.url), 'utf8')

test('example, rest and independent deterministic replay', () => {
  const phrases = parseScore(example)
  assert.equal(phrases.length, 4)
  assert.equal(phrases.at(-1).events.length, 0)
  const restored = parseScore(serialize(phrases))
  assert.deepEqual(phrases, restored)
  for (const [i, doc] of phrases.entries()) {
    const first = render(doc)
    const second = render(restored[i])
    assert.deepEqual(second.info, first.info)
    for (let lane = 0; lane < 7; lane++) assert.deepEqual(second.tracks[lane], first.tracks[lane])
  }
})

test('only relative times and last 96 phrases leave the browser', () => {
  const events = [{ms:1234567, agent:2, value:1, kind:'call'},
                  {ms:1234627, agent:2, value:.3, kind:'result'}]
  const data = Array.from({length:100}, (_,i) => phrase(i, 121, 2, 1, events, LEVELS, false))
  const saved = parseScore(serialize(data))
  assert.equal(saved.length, MAX_PHRASES)
  assert.equal(saved[0].seq, 4)
  assert.deepEqual(saved[0].events.map(x=>x.ms), [0, 60])
  assert.equal(events[0].ms, 1234567)
})

test('reject content fields and unbounded data before replay', () => {
  for (const edit of [
    p=>p.events[0].command = 'unused',
    p=>p.events[0].agent = 'unused',
    p=>p.events[0].ms = 100000,
    p=>p.levels.push(1),
    p=>p.bpm = -1,
    p=>p.key = 12,
    p=>p.custom = 'path',
    p=>p.mask = 3,
    p=>{ p.custom = true; p.mask = 128 },
    p=>p.events = Array(513).fill(p.events[0])
  ]) {
    const doc = JSON.parse(example)
    edit(doc.phrases[0])
    assert.throws(() => parseScore(JSON.stringify(doc)))
  }
  assert.throws(() => parseScore('invalid'))
  assert.throws(() => parseScore('{"version":1,"phrases":[]}'))
})

test('sample slots contain only a seven-bit mask', () => {
  const original = phrase(1, 128, 4, 0, [], LEVELS, 8)
  const [decoded] = parseScore(serialize([original]))
  assert.equal(decoded.custom, true)
  assert.equal(decoded.mask, 8)
  assert.deepEqual(decoded, original)
})
