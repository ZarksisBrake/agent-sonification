// Strict interchange format. Only musical parameters and anonymous events survive.
export const LETTERS = 'ABCDEFG'
export const VOICES = ['Ритм', 'Бас', 'Мотив', 'Гул', 'Атмосфера', 'Переход', 'Сканер']
export const ROLES = ['kick', 'bass', 'pluck', 'heavy', 'pad', 'riser', 'scan']
export const LEVELS = [.88, .82, .64, .45, .38, .43, .70]
export const MAX_PHRASES = 96
export const MAX_EVENTS = 512
export const MAX_LOG_BYTES = 6 * 1024 * 1024
const KINDS = new Set(['start', 'call', 'result', 'tokens', 'spawn', 'join', 'message', 'abort', 'stop'])
function check(ok) {
  if (!ok) throw new Error('Нужен журнал событий этой студии в формате JSON версии 1.')
}
const int = (x, lo, hi) => Number.isSafeInteger(x) && x >= lo && x <= hi
const level = x => Number.isFinite(x) && x >= 0 && x <= 1
function fields(obj, keys) {
  check(obj && typeof obj === 'object' && !Array.isArray(obj))
  check(Object.keys(obj).length === keys.length && keys.every(k => Object.hasOwn(obj, k)))
}

export function eventsOnly(rows) {
  check(Array.isArray(rows) && rows.length <= MAX_EVENTS)
  return rows.map(row => {
    fields(row, ['kind', 'agent', 'ms', 'value'])
    const {kind, agent, ms, value} = row
    check(KINDS.has(kind) && int(agent, 1, 0x7fffffff) && int(ms, 0, Number.MAX_SAFE_INTEGER) && level(value))
    return {ms, kind, agent, value}
  })
}

// Discard the session clock before arranging each block. Replays use the same grid.
export function phrase(seq, bpm, key, active, events, levels, mask = 0) {
  const rows = eventsOnly(events)
  const origin = rows.length ? Math.min(...rows.map(e => e.ms)) : 0
  for (const row of rows) row.ms = Math.min(60000, row.ms - origin)
  return {seq, bpm, key, active, events: rows, levels: levels.slice(), custom:!!mask, ...(mask ? {mask} : {})}
}

export function parseScore(source) {
  check(typeof source === 'string' && source.length <= MAX_LOG_BYTES)
  let data
  try { data = JSON.parse(source) } catch { check(false) }
  fields(data, ['version', 'phrases'])
  check(data.version === 1 && Array.isArray(data.phrases) && data.phrases.length > 0 && data.phrases.length <= MAX_PHRASES)
  return data.phrases.map(p => {
    fields(p, ['seq', 'bpm', 'key', 'active', 'events', 'levels', 'custom', ...(p?.custom ? ['mask'] : [])])
    check(int(p.seq, 0, 0x7fffffff) && int(p.bpm, 80, 160) && int(p.key, 0, 11) && int(p.active, 0, 65536))
    check(Array.isArray(p.levels) && p.levels.length === 7 && p.levels.every(level))
    check(typeof p.custom === 'boolean')
    if (p.custom) check(int(p.mask, 1, 127))
    const rows = eventsOnly(p.events)
    check(rows.every(e => e.ms <= 60000))
    return phrase(p.seq, p.bpm, p.key, p.active, rows, p.levels, p.mask)
  })
}

export function serialize(phrases) {
  const json = JSON.stringify({version: 1, phrases: phrases.slice(-MAX_PHRASES)})
  parseScore(json)
  return json
}
