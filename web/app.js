import {LETTERS, VOICES, ROLES, LEVELS, MAX_EVENTS, MAX_LOG_BYTES, MAX_PHRASES,
        eventsOnly, parseScore, phrase, serialize} from './score.js'

const $ = id => document.getElementById(id)
const rate = 48000
const lanes = []
const notes = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B']
notes.forEach((n, i) => $('key').add(new Option(n + ' min', i)))
$('key').value = '5'
for (let i = 0; i < 16; i++) $('steps').append(document.createElement('i'))

let run = null
let replay = null
let log = []
let takeUrl = ''
let pendingFiles = 0
const held = new Map()
const active = r => run === r && !r.stopping
const tempo = () => Math.round(Math.min(160, Math.max(80, +$('bpm').value || 128)))
function notice(text = '') {
  $('notice').textContent = text
  $('notice').hidden = !text
}
function clock(frames) {
  const sec = Math.floor(frames / rate)
  $('clock').textContent = [Math.floor(sec / 60), sec % 60].map(x => String(x).padStart(2, '0')).join(':')
}

function buildLane(i) {
  const el = $('strip').content.firstElementChild.cloneNode(true)
  const q = selector => el.querySelector(selector)
  const name = LETTERS[i]
  $('lanes').append(el)
  const l = {
    i, el, q, on: true, solo: false, file: null, canvas: q('canvas'),
    color: getComputedStyle(el).getPropertyValue('--tone').trim(),
    gain: q('input[type=range]'), gate: q('.gate'), soloKey: q('.solo'),
    detail: q('.detail'), input: q('input[type=file]'),
    a: q('.in'), b: q('.out'), loop: q('.loop'), role: q('select')
  }
  q('kbd').textContent = name
  q('b').textContent = VOICES[i]
  l.gain.value = Math.round(LEVELS[i] * 100)
  for (const [control, label] of [[l.gain, 'Громкость'], [l.gate, 'Включить'], [l.soloKey, 'Соло']]) {
    control.setAttribute('aria-label', label + ' ' + name)
  }
  l.gain.oninput = () => mix()
  l.gate.onclick = () => gate(l, !l.on)
  l.soloKey.onclick = () => {
    l.solo = !l.solo
    if (l.solo) l.on = true
    mix()
  }
  l.detail.onclick = () => {
    q('.editor').hidden = !q('.editor').hidden
    l.detail.setAttribute('aria-expanded', String(!q('.editor').hidden))
  }
  q('.choose').onclick = () => l.input.click()
  q('.reset').onclick = () => {
    l.file = null
    l.a.value = 0
    l.b.value = ''
    l.role.value = 'auto'
    l.loop.checked = true
    q('.detail small').textContent = 'Свой звук ＋'
    l.peaks = null
    draw(l, 0)
    controls()
  }
  l.input.onchange = async () => {
    const file = l.input.files[0]
    l.input.value = ''
    if (run || !file || pendingFiles) return
    pendingFiles++
    controls()
    try {
      if (file.size > 24 * 1024 * 1024) throw Error()
      const ctx = new OfflineAudioContext(2, 1, rate)
      const buffer = await ctx.decodeAudioData(await file.arrayBuffer())
      if (buffer.duration < .04 || buffer.duration > 120) throw Error()
      l.file = buffer
      l.a.value = 0
      l.b.value = Math.min(buffer.duration, 20).toFixed(3)
      l.a.max = l.b.max = buffer.duration
      q('.detail small').textContent = 'Сэмпл · ' + buffer.duration.toFixed(2) + ' с'
      l.peaks = peaks(interleave(l))
      draw(l, 0)
      notice()
    } catch {
      notice('Выбери доступный браузеру аудиофайл до 24 МБ длительностью от 0,04 до 120 секунд.')
    } finally {
      pendingFiles--
      controls()
    }
  }
  for (const field of [l.a, l.b]) field.onchange = () => {
    if (!l.file) return
    const a = Math.max(0, Math.min(+l.a.value, l.file.duration - .04))
    const b = Math.min(l.file.duration, a + 20, Math.max(a + .04, +l.b.value))
    l.a.value = a.toFixed(3)
    l.b.value = b.toFixed(3)
    l.peaks = peaks(interleave(l))
    draw(l, 0)
  }
  return l
}
function interleave(l) {
  const file = l.file
  const a = Math.max(0, Math.min(file.length - 1920, Math.round(+l.a.value * rate)))
  const b = Math.max(a + 1920, Math.min(file.length, a + rate * 20, Math.round(+l.b.value * rate)))
  const left = file.getChannelData(0)
  const right = file.numberOfChannels > 1 ? file.getChannelData(1) : left
  const pcm = new Float32Array((b - a) * 2)
  for (let i = a; i < b; i++) {
    const edge = Math.min(1, (i - a) / 96, (b - i - 1) / 144)
    pcm[(i - a) * 2] = left[i] * edge
    pcm[(i - a) * 2 + 1] = right[i] * edge
  }
  return pcm
}
function sources() {
  return lanes.map(l => l.file ? {
    pcm: interleave(l),
    state: {voice: l.role.value === 'auto' ? ROLES[l.i] : 'raw', loop: l.loop.checked, bpm: tempo()}
  } : null)
}
function peaks(data) {
  const out = new Float32Array(500)
  for (let i = 0; i < data.length; i += 6) {
    const k = Math.floor(i * out.length / data.length)
    out[k] = Math.max(out[k], Math.abs(data[i]), Math.abs(data[i + 1]))
  }
  return out
}
function draw(l, position) {
  const ctx = l.canvas.getContext('2d')
  ctx.clearRect(0, 0, 1000, 80)
  ctx.fillStyle = '#1a292e'
  ctx.fillRect(0, 40, 1000, 1)
  for (let k = 1; k < 16; k++) ctx.fillRect(k * 62.5, 0, k % 4 ? 1 : 3, 80)
  if (!l.peaks) return
  ctx.fillStyle = l.color
  for (let i = 0; i < 500; i++) {
    const y = Math.min(39, Math.sqrt(l.peaks[i]) * 48)
    ctx.fillRect(i * 2, 40 - y, 1.7, y * 2)
  }
  if (position > 0) {
    ctx.fillStyle = '#fff'
    ctx.fillRect(position * 1000, 0, 3, 80)
  }
}
function gate(l, on) {
  l.on = on
  if (!on) l.solo = false
  mix()
}
function levels() {
  const solo = lanes.some(l => l.solo)
  return lanes.map(l => l.on && (!solo || l.solo) ? +l.gain.value / 100 : 0)
}
function mix(send = true) {
  const values = levels()
  for (const l of lanes) {
    l.gate.textContent = l.on ? 'Вкл' : 'Выкл'
    l.gate.setAttribute('aria-pressed', String(l.on))
    l.soloKey.setAttribute('aria-pressed', String(l.solo))
    l.q('output').textContent = l.gain.value + '%'
    l.el.classList.toggle('off', !values[l.i])
  }
  if (send) run?.node?.port.postMessage({type: 'mix', levels: values})
}
function controls() {
  const locked = !!run || pendingFiles > 0
  const playing = run?.current && !run.stopping && !run.transition
  const replayMode = $('source').value === 'replay'
  $('source').disabled = locked
  $('loadLog').hidden = !replayMode
  $('loadLog').disabled = locked
  $('samplePermission').hidden = !replayMode || !replay?.some(p => p.custom)
  $('useFiles').disabled = locked
  $('start').disabled = locked || (replayMode && !replay)
  $('stop').disabled = !run || run.stopping
  $('pause').disabled = !playing
  $('pause').textContent = run?.paused ? 'Продолжить' : 'Пауза'
  $('record').disabled = !playing || run.paused || run.flushing
  $('record').textContent = run?.recording ? '■ Завершить' : '● Запись WAV'
  $('record').classList.toggle('on', !!run?.recording)
  $('saveLog').disabled = !log.length
  $('bpm').disabled = $('key').disabled = replayMode
  for (const l of lanes) {
    l.q('.choose').disabled = locked
    for (const control of [l.a, l.b, l.loop, l.role, l.q('.reset')]) control.disabled = locked || !l.file
  }
}
for (let i = 0; i < 7; i++) lanes.push(buildLane(i))
$('bpm').onchange = () => { $('bpm').value = tempo() }
$('bpm').addEventListener('wheel', e => {
  if (!e.deltaY || e.ctrlKey || $('bpm').disabled) return
  e.preventDefault()
  $('bpm').value = Math.min(160, Math.max(80, tempo() - Math.sign(e.deltaY)))
}, {passive: false})

async function source(action, session) {
  const result = await fetch('source', {
    method: 'POST', headers: {'Content-Type':'application/json', 'X-Local':'1'},
    body: JSON.stringify({action, session}), keepalive: action === 'stop',
    signal: action === 'stop' ? undefined : AbortSignal.timeout(6000)
  })
  const body = await result.json()
  if (!result.ok) throw Error(body.error || 'Нет связи с локальным источником.')
  return body
}
async function connect(r) {
  const {session} = await source('start')
  if (!active(r)) {
    await source('stop', session)
    return
  }
  r.session = session
  await poll(r, session)
}
async function disconnect(r) {
  clearTimeout(r.poll)
  const old = r.session
  r.session = null
  r.queue.length = 0
  if (old) await source('stop', old).catch(() => notice('Нет ответа сервера. Неактивный источник отключится автоматически.'))
}
async function poll(r, session) {
  const valid = () => active(r) && r.session === session
  try {
    const data = await source('events', session)
    if (!valid()) return
    const events = eventsOnly(data.events)
    r.queue.push(...events)
    if (r.queue.length > MAX_EVENTS) r.queue.splice(0, r.queue.length - MAX_EVENTS)
    r.agents = data.active
    r.total += events.length
    $('status').textContent = 'Codex · ' + (events.length ? 'новых событий ' + events.length : 'нет новых событий') +
      ' · активных агентов ' + data.active + ' · получено ' + r.total
    notice(data.warning)
  } catch {
    if (!valid()) return
    r.agents = 0
    await disconnect(r)
    if (active(r)) notice('Источник недоступен. Музыка продолжается. Проверь сервер и переподключи источник через паузу.')
    return
  }
  if (valid()) r.poll = setTimeout(() => poll(r, session), 1400)
}

// Keep one future block ready. The worklet clock also runs in a hidden tab.
function prepare(r) {
  if (!active(r) || r.next || r.paused) return
  const index = r.index++
  const fromFile = r.list?.[index % r.list.length]
  const replaying = r.mode === 'replay'
  const allowed = replaying ? (fromFile.mask || 0) : 127
  const slots = r.sources.map((item, i) => allowed & (1 << i) ? item : null)
  const mask = slots.reduce((bits, item, i) => item ? bits | (1 << i) : bits, 0)
  const doc = replaying ?
    phrase(fromFile.seq, fromFile.bpm, fromFile.key, fromFile.active, fromFile.events, fromFile.levels, mask) :
    phrase(index, tempo(), +$('key').value, fromFile?.active ?? r.agents,
           fromFile?.events ?? r.queue.splice(0), levels(), mask)
  r.next = {index, doc}
  r.worker.postMessage({...doc, sources:slots})
}
function rendered(r, packet) {
  if (!active(r)) return
  const next = r.next
  if (!next || next.doc.seq !== packet.seq) return
  next.info = packet.info
  next.peaks = packet.tracks.map(peaks)
  const levels = r.mode === 'replay' ? next.doc.levels : undefined
  r.node.port.postMessage({type:'phrase', seq:next.index, tracks:packet.tracks, levels}, packet.tracks.map(t => t.buffer))
}
function startPhrase(r, index) {
  if (r.next?.index === index) {
    r.current = r.next
    r.next = null
  }
  if (!r.current) return
  const {doc, info, peaks: bars} = r.current
  if (r.mode === 'replay') {
    $('bpm').value = doc.bpm
    $('key').value = doc.key
    lanes.forEach((l, i) => {
      l.solo = false
      l.on = doc.levels[i] > 0
      if (l.on) l.gain.value = Math.round(doc.levels[i] * 100)
    })
    mix(false)
  }
  lanes.forEach((l, i) => { l.peaks = bars[i]; draw(l, 0) })
  log.push({...doc, levels:levels()})
  if (log.length > MAX_PHRASES) log.shift()
  $('saveLog').textContent = 'Скачать события · ' + log.length
  $('part').textContent = 'Фраза ' + (index + 1) + ' · ' + info.section + ' · ' + doc.bpm + ' BPM · ' + notes[doc.key] + ' min'
  if (r.mode !== 'codex') {
    $('status').textContent = (r.mode === 'replay' ? 'Повтор' : 'Демо') + ' · событий ' + doc.events.length +
      ' · активных агентов ' + doc.active + ' · энергия ' + Math.round(info.energy * 100) + '%'
  }
  controls()
}
function onAudio(r, msg) {
  if (r !== run) return
  if (msg.type === 'wav') {
    r.recording = r.flushing = false
    if (msg.buffer.byteLength > 44) {
      if (takeUrl) URL.revokeObjectURL(takeUrl)
      takeUrl = URL.createObjectURL(new Blob([msg.buffer], {type:'audio/wav'}))
      $('download').href = $('listen').src = takeUrl
      $('download').hidden = $('listen').hidden = false
      const frames = (msg.buffer.byteLength - 44) / 6
      clock(frames)
      $('take').textContent = 'Готово · ' + (frames / rate).toFixed(2) +
        ' с · стерео WAV 48 кГц / 24 бит. Скачай до завершения следующего дубля или закрытия вкладки.'
    }
    r.saved?.()
    controls()
    return
  }
  if (!active(r)) return
  if (msg.type === 'start') startPhrase(r, msg.seq)
  if (msg.type !== 'tick') return
  if (msg.frames >= 0) clock(msg.frames)
  if (r.current && msg.position >= .48 && !r.next) prepare(r)
  if (document.hidden) return
  for (const l of lanes) draw(l, msg.position)
  Array.from($('steps').children).forEach((step,i) => step.classList.toggle('on', i === Math.floor(16 * msg.position)))
}
async function start() {
  if (run || $('start').disabled) return
  $('listen').pause()
  const r = run = {mode:$('source').value, index:0, agents:0, total:0, queue:[], transition:true}
  notice()
  $('part').textContent = 'Подготовка первой фразы…'
  controls()
  try {
    r.audio = new AudioContext({sampleRate:rate, latencyHint:'interactive'})
    if (r.audio.sampleRate !== rate || !r.audio.audioWorklet) throw Error('Нужен браузер с AudioWorklet и 48 кГц.')
    await r.audio.resume()
    if (!active(r)) return
    await r.audio.audioWorklet.addModule('mixer.js')
    if (!active(r)) return
    r.worker = new Worker('engine.js', {type:'module'})
    r.worker.onmessage = e => rendered(r, e.data)
    r.worker.onerror = () => fail(r)
    r.node = new AudioWorkletNode(r.audio, 'mixer', {numberOfInputs:0, numberOfOutputs:1, outputChannelCount:[2]})
    r.node.onprocessorerror = () => fail(r)
    r.node.port.onmessage = e => onAudio(r, e.data)
    r.node.connect(r.audio.destination)
    r.sources = r.mode === 'replay' && !$('useFiles').checked ? Array(7).fill(null) : sources()
    if (r.mode === 'demo') r.list = parseScore(await (await fetch('example.json')).text())
    if (r.mode === 'codex') await connect(r)
    if (r.mode === 'replay') {
      r.list = replay
      if (replay.some(p => p.custom)) notice($('useFiles').checked ?
        'Разрешены свои файлы на отмеченных дорожках. Остальные партии сыграет синтезатор.' :
        'В журнале были свои сэмплы. Сейчас все партии сыграет синтезатор.')
    }
    if (!active(r)) return
    log = []
    $('saveLog').textContent = 'Скачать события'
    r.transition = false
    mix()
    prepare(r)
    controls()
  } catch {
    if (active(r)) fail(r)
  }
}
function fail(r) {
  if (!active(r)) return
  notice('Поток прерван. Проверь локальный сервер и поддержку Web Audio в браузере.')
  stop()
}
async function pause() {
  const r = run
  if (!r || $('pause').disabled) return
  r.transition = true
  controls()
  try {
    if (!r.paused) {
      r.paused = true
      await Promise.all([r.audio.suspend(), disconnect(r)])
      if (active(r)) $('status').textContent = 'Пауза · источник выключен'
    } else {
      if (r.mode === 'codex') await connect(r)
      if (!active(r)) return
      await r.audio.resume()
      r.paused = false
      if (r.mode !== 'codex') $('status').textContent = r.mode === 'demo' ? 'Демо · продолжение' : 'Повтор · продолжение'
    }
  } catch {
    if (active(r)) fail(r)
  } finally {
    r.transition = false
    controls()
  }
}
async function stop() {
  const r = run
  if (!r || r.stopping) return
  r.stopping = true
  releaseKeys()
  controls()
  r.worker?.terminate()
  const closed = disconnect(r)
  const pending = r.recording || r.flushing
  const done = pending ? new Promise(resolve => { r.saved = resolve }) : null
  r.node?.port.postMessage({type:'stop'})
  if (pending && r.audio?.state === 'suspended') await r.audio.resume().catch(() => {})
  if (pending) {
    await Promise.race([done, new Promise(resolve => setTimeout(resolve, 3000))])
    if (r.recording || r.flushing) notice('Не удалось завершить запись. Проверь состояние браузера.')
  } else {
    await new Promise(resolve => setTimeout(resolve, 25))
  }
  r.node?.disconnect()
  await r.audio?.close().catch(() => {})
  await closed
  run = null
  $('part').textContent = 'Остановлено'
  $('status').textContent = 'Источник выключен'
  for (const l of lanes) draw(l, 0)
  for (const step of $('steps').children) step.classList.remove('on')
  controls()
}
function record() {
  const r = run
  if (!r || $('record').disabled) return
  if (!r.recording) {
    $('listen').pause()
    clock(0)
    r.recording = true
    $('take').textContent = 'Запись микса · Enter завершает отрезок. Лимит 2 минуты.'
  } else r.flushing = true
  r.node.port.postMessage({type:'record', on:!r.flushing})
  controls()
}
$('start').onclick = start
$('pause').onclick = pause
$('stop').onclick = stop
$('record').onclick = record
$('listen').onplay = () => { if (run?.recording) $('listen').pause() }
$('source').onchange = () => {
  notice()
  $('useFiles').checked = false
  $('help').textContent = {
    demo:'Тестовые события повторяются каждые четыре фразы. Аранжировка развивается по циклу из 12 фраз.',
    codex:'«Запустить» подключит локальные события Codex с этого момента. Чтение только на этом компьютере. Пауза отключает источник.',
    replay:'Выбери JSON событий этой студии. После последней фразы повтор начнётся сначала. Уровни задаёт журнал на границе фраз.'
  }[$('source').value]
  controls()
}
$('loadLog').onclick = () => $('logFile').click()
$('logFile').onchange = async () => {
  const file = $('logFile').files[0]
  $('logFile').value = ''
  if (!file || run) return
  $('useFiles').checked = false
  pendingFiles++
  controls()
  try {
    if (file.size > MAX_LOG_BYTES) throw Error()
    replay = parseScore(await file.text())
    const used = lanes.filter(l => replay.some(p => p.mask & (1 << l.i))).map(l => LETTERS[l.i])
    notice('Готово к повтору · фраз ' + replay.length + (used.length ?
      ' · свои сэмплы на ' + used.join(', ') + '. По умолчанию все партии сыграет синтезатор.' : ''))
  } catch {
    replay = null
    notice('Проверь JSON. Нужен файл событий студии до 6 МБ.')
  } finally {
    pendingFiles--
    controls()
  }
}
$('saveLog').onclick = () => {
  if (!log.length) return
  const url = URL.createObjectURL(new Blob([serialize(log)], {type:'application/json'}))
  const a = document.createElement('a')
  a.href = url
  a.download = 'events.json'
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 15000)
}

const keys = {Digit1:0, Digit2:1, Digit3:2, Digit4:3, Numpad1:0, Numpad2:1,
  Numpad3:2, Numpad4:3, Numpad7:4, Numpad8:5, Numpad9:6}
function up(i, code, time) {
  const pad = held.get(i)
  if (!pad) return
  if (code && (!pad.codes.delete(code) || pad.codes.size)) return
  held.delete(i)
  if (code && time - pad.time < 200 && !pad.on) return
  gate(lanes[i], false)
}
function releaseKeys() {
  for (const i of held.keys()) up(i)
}
window.addEventListener('keydown', e => {
  if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey || e.shiftKey ||
      e.target.closest('select,input,textarea,audio,summary,[contenteditable]')) return
  const i = keys[e.code]
  if (i === undefined && !['Space', 'Enter', 'NumpadEnter'].includes(e.code)) return
  e.preventDefault()
  if (e.repeat) return
  if (e.code === 'Space') return run ? stop() : start()
  if (i === undefined) return record()
  if (held.has(i)) return held.get(i).codes.add(e.code)
  const l = lanes[i]
  held.set(i, {on:l.on, time:e.timeStamp, codes:new Set([e.code])})
  if (lanes.some(x => x.solo)) l.solo = true
  gate(l, true)
})
window.addEventListener('keyup', e => up(keys[e.code], e.code, e.timeStamp))
window.addEventListener('blur', releaseKeys)
document.addEventListener('visibilitychange', () => { if (document.hidden) releaseKeys() })
window.addEventListener('pagehide', () => {
  if (run) {
    run.worker?.terminate()
    disconnect(run)
    run.audio?.close()
  }
})
controls()
mix()
for (const lane of lanes) draw(lane, 0)
