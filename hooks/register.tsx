import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Bucket, GeminiRequest, GeminiStep, Usage, UsageGroup } from '../types'

// ---------------------------------------------------------------------------
// Settings
// ---------------------------------------------------------------------------

const PANE = 'agy-gemini'
const PANE_TITLE = 'Gemini'
const AGY = 'agy'
// agy checks for updates on its own runs; on Windows that check starts a
// process with no hidden console, which flashes a terminal window. The mod's
// own runs (the usage check every few minutes, the ask tool) leave it off;
// The mod runs `agy update` itself, once a day, in the foreground of its own
// hidden process (see maybeUpdateAgy), so agy stays current with no window.
const AGY_ENV = { AGY_CLI_DISABLE_AUTO_UPDATE: 'true' }
const UPDATE_EVERY_MS = 24 * 60 * 60_000
const POLL_MS = 5 * 60_000
const LOW_FRACTION = 0.2
const HISTORY_MAX = 100
const DEFAULT_MODEL = 'gemini-4-neon-medium'
const TOOL = 'ask'
const TOOL_ID = 'mcp__agy-gemini__ask'

// Change a tag when that value's fields change: it declines what an earlier
// version stored, which outlives a reload.
const usage = atom(
  { plugin: 'agy-gemini', key: 'usage' } as const,
  { checkedAt: 0, groups: [] },
  { shape: 'usage-1' },
)
const requests = atom(
  { plugin: 'agy-gemini', key: 'requests' } as const,
  [],
  { shape: 'requests-1' },
)
const live = atom({ plugin: 'agy-gemini', key: 'live' } as const, {}, { shape: 'live-1' })
const BAND_MAX = 4
// Whether the band last showed other mods' rows (a status line drawn as a band):
// Gemini's row (marked ✦) is then indented under them like a subagent row.
let hasOtherBandRows = false
const GEMINI_BLUE = '#8ab4f8'

/** `gemini-4-neon-low` → `Gemini 4 Neon` and `low`, as a subagent row names its model. */
function modelLabel(model: string): { name: string; effort?: string } {
  const cap = (word: string) => word.charAt(0).toUpperCase() + word.slice(1)
  const gemini = /^gemini-(\d+(?:\.\d+)?)-([a-z]+)-([a-z]+)$/i.exec(model)
  if (gemini) return { name: `Gemini ${gemini[1]} ${cap(gemini[2] ?? '')}`, effort: gemini[3] }
  const orchestrator = /^gemini-pro-orchestrator(?:-([a-z]+))?$/i.exec(model)
  if (orchestrator) return { name: `Orchestrator ${cap(orchestrator[1] ?? 'carbon')}` }
  return { name: model }
}

function shorten(text: string, max: number): string {
  const one = text.replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

/** Only a request Gemini is still working on has a row; the bar leaves when none is left. */
function isOnBand(r: GeminiRequest, now: number): boolean {
  // A row left `running` by a session that ended mid-call is stale after the longest run.
  return r.status === 'running' && now - r.at < 11 * 60_000
}

// Module variables start over at each reload; that is fine for this one.
// The check in flight, so a second caller waits for it instead of reading stale data.
let checking: Promise<void> | undefined

type $ = EngineInterface

// ---------------------------------------------------------------------------
// agy output
// ---------------------------------------------------------------------------

type AgyJson = {
  conversation_id?: string
  status?: string
  response?: string
  duration_seconds?: number
  error?: unknown
  usage?: { input_tokens?: number; output_tokens?: number; total_tokens?: number }
  command?: {
    name?: string
    data?: {
      groups?: {
        name?: string
        buckets?: { window?: string; remaining_fraction?: number; reset_time?: string }[]
      }[]
    }
  }
}

/** The last line of `text` that parses as a JSON object, if any. */
function parseAgyJson(text: string): AgyJson | undefined {
  const lines = text.split(/\r?\n/).filter(line => line.trim().startsWith('{'))
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const value: unknown = JSON.parse(lines[i] ?? '')
      if (value !== null && typeof value === 'object') return value as AgyJson
    } catch {
      // not this line
    }
  }
  return undefined
}

function errorText(value: unknown): string {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value === 'string') return value
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

// ---------------------------------------------------------------------------
// Quota
// ---------------------------------------------------------------------------

function geminiGroup(u: Usage): UsageGroup | undefined {
  return u.groups.find(g => /gemini/i.test(g.name)) ?? u.groups[0]
}

function bucket(group: UsageGroup | undefined, window: string): Bucket | undefined {
  return group?.buckets.find(b => b.window === window)
}

function pct(fraction: number): string {
  return `${Math.floor(fraction * 100)}%`
}

function fmtSpan(ms: number): string {
  if (ms <= 0) return 'ya'
  const min = Math.round(ms / 60_000)
  if (min < 60) return `${min} min`
  const h = Math.floor(min / 60)
  if (h < 24) return `${h} h ${min % 60} min`
  const d = Math.floor(h / 24)
  return `${d} d ${h % 24} h`
}

function fmtAgo(ms: number): string {
  if (ms < 60_000) return 'hace un momento'
  return `hace ${fmtSpan(ms)}`
}

function statusLine(u: Usage): string | undefined {
  const g = geminiGroup(u)
  const five = bucket(g, '5h')
  const week = bucket(g, 'weekly')
  if (five === undefined && week === undefined) {
    return u.error ? 'Gemini: sin datos' : undefined
  }
  const parts = []
  if (five) parts.push(`5h ${pct(five.remaining)}`)
  if (week) parts.push(`sem ${pct(week.remaining)}`)
  return `Gemini ${parts.join(' · ')}`
}

function checkUsage($: $): Promise<void> {
  if (checking === undefined) {
    checking = runCheck($).finally(() => {
      checking = undefined
    })
    // The daily update runs after the check, outside what callers wait for.
    void checking.then(() => maybeUpdateAgy($)).catch(() => undefined)
  }
  return checking
}

/**
 * Once a day across sessions, `agy update`, while no request of any session is
 * running (Windows keeps a running agy.exe from being replaced). Its outcome
 * only matters to the next run, so failures are left alone.
 */
async function maybeUpdateAgy($: $): Promise<void> {
  const now = await $.clock.now()
  const last = (await $.store.get('agyUpdatedAt')) as number | undefined
  if (typeof last === 'number' && now - last < UPDATE_EVERY_MS) return
  const kept = ((await $.store.get('requests')) as GeminiRequest[] | undefined) ?? []
  if (kept.some(r => isOnBand(r, now))) return
  await $.store.set('agyUpdatedAt', now)
  try {
    await $.process.run([AGY, 'update'], { timeoutMs: 120_000, env: AGY_ENV })
  } catch {
    // tried again tomorrow
  }
}

async function runCheck($: $): Promise<void> {
  {
    const now = await $.clock.now()
    let next: Usage
    try {
      const ran = await $.process.run([AGY, '-p', '/usage', '--output-format', 'json'], {
        timeoutMs: 60_000,
        env: AGY_ENV,
      })
      const json = parseAgyJson(ran.stdout)
      const groups = json?.command?.data?.groups
      if (json === undefined || groups === undefined) {
        const why =
          errorText(json?.error) || ran.stderr.trim() || ran.stdout.trim() || `agy salió con ${ran.exitCode}`
        next = { ...(await read($, usage)), checkedAt: now, error: why.slice(0, 300) }
      } else {
        next = {
          checkedAt: now,
          groups: groups.map(g => ({
            name: g.name ?? '?',
            buckets: (g.buckets ?? []).map(b => ({
              window: b.window ?? '?',
              remaining: typeof b.remaining_fraction === 'number' ? b.remaining_fraction : 0,
              resetTime: b.reset_time ?? '',
            })),
          })),
        }
      }
    } catch (err) {
      next = {
        ...(await read($, usage)),
        checkedAt: now,
        error: `No se pudo ejecutar agy: ${errorText(err instanceof Error ? err.message : err)}`,
      }
    }
    await update($, usage, () => next)
    await $.store.set('usage', next)
    $.ui.status(statusLine(next))
    await maybeWarn($, next)
  }
}

async function maybeWarn($: $, u: Usage): Promise<void> {
  const g = geminiGroup(u)
  for (const window of ['5h', 'weekly']) {
    const b = bucket(g, window)
    if (b === undefined || b.remaining >= LOW_FRACTION) continue
    const key = `${window}:${b.resetTime}`
    if ((await $.store.get(`warned:${window}`)) === key) continue
    await $.store.set(`warned:${window}`, key)
    const name = window === '5h' ? 'de 5 horas' : 'semanal'
    const text = `Gemini: queda ${pct(b.remaining)} del límite ${name}.`
    $.ui.toast(text)
    void $.ui.notify(text, { title: 'Gemini (agy)' })
  }
}

// ---------------------------------------------------------------------------
// Request history
// ---------------------------------------------------------------------------

async function saveRequest($: $, req: GeminiRequest): Promise<void> {
  const list = await update($, requests, list => {
    const others = list.filter(one => one.id !== req.id)
    return [...others, req].slice(-HISTORY_MAX)
  })
  await $.store.set('requests', list)
}

function fromJson(req: GeminiRequest, json: AgyJson | undefined, fallbackError: string): GeminiRequest {
  if (json === undefined) return { ...req, status: 'error', error: fallbackError.slice(0, 300) }
  const isOk = json.status === 'SUCCESS'
  return {
    ...req,
    status: isOk ? 'ok' : 'error',
    durationSec: json.duration_seconds,
    inputTokens: json.usage?.input_tokens,
    outputTokens: json.usage?.output_tokens,
    totalTokens: json.usage?.total_tokens,
    conversationId: json.conversation_id || undefined,
    error: isOk ? undefined : (errorText(json.error) || json.status || 'error').slice(0, 300),
  }
}

// An agy call typed into Bash or PowerShell: `agy ... -p "..."`, not a quota check.
const AGY_CALL = /(^|[\s;&|(])(?:[^\s;&|(]*[\\/])?agy(?:\.exe)?["']?\s[^\n]*?(?:^|\s)(?:-p|--print|--prompt)\s/i
const QUOTA_CHECK = /(?:-p|--print|--prompt)\s+["']?\/(?:usage|quota)\b/i

function promptOf(command: string): string {
  const m = /(?:-p|--print|--prompt)\s+(?:"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+))/i.exec(command)
  return (m?.[1] ?? m?.[2] ?? m?.[3] ?? command).trim()
}

function modelOf(command: string): string {
  return /--model\s+["']?([\w.-]+)/i.exec(command)?.[1] ?? 'predeterminado'
}

async function watchShell<R extends { text?: string; isError?: boolean }>(
  $: $,
  command: string,
  run: () => Promise<R>,
): Promise<R> {
  if (!AGY_CALL.test(command) || QUOTA_CHECK.test(command)) return run()
  const req: GeminiRequest = {
    id: crypto.randomUUID(),
    at: await $.clock.now(),
    sessionId: await $.session.id(),
    source: 'manual',
    mode: /dangerously-skip-permissions/.test(command) ? 'image' : 'text',
    model: modelOf(command),
    prompt: promptOf(command).slice(0, 500),
    status: 'running',
  }
  await saveRequest($, req)
  const ran = await run()
  const out = ran.text ?? ''
  const json = parseAgyJson(out)
  const done: GeminiRequest =
    json !== undefined
      ? fromJson(req, json, '')
      : ran.isError
        ? { ...req, status: 'error', error: out.slice(0, 300) }
        : { ...req, status: 'ok' }
  await saveRequest($, done)
  void checkUsage($)
  return ran
}

// ---------------------------------------------------------------------------
// The status line wrapper (scripts/statusline.mjs)
// ---------------------------------------------------------------------------

const WRAP_FLAG = '--agy-gemini'
const WRAP_REFRESH_S = 5

type StatusLineSetting = { type?: string; command?: string; refreshInterval?: number; [key: string]: unknown }

// Whether settings.json has the wrapper. A session started before it was put in
// place keeps its old status line, so the band asks the heartbeat instead.
let isStatusLineWrapped = false
const HEARTBEAT_FRESH_MS = 20_000

/** True while the wrapper has run lately: the status line in use draws Gemini's rows. */
async function isWrapperLive($: $, now: number): Promise<boolean> {
  if (!isStatusLineWrapped) return false
  const session = (await $.session.id()).replace(/[^\w-]/g, '')
  if (!session) return false
  const path = (await settingsPath($)).replace(/settings\.json$/, `agy-gemini-heartbeats/${session}`)
  const beat = Number(await $.fs.read(path).catch(() => '0'))
  return Number.isFinite(beat) && now - beat < HEARTBEAT_FRESH_MS
}

async function settingsPath($: $): Promise<string> {
  const config = await $.env.get('CLAUDE_CONFIG_DIR')
  if (config) return `${config.replace(/[\\/]+$/, '')}/settings.json`
  const home = (await $.env.get('USERPROFILE')) ?? (await $.env.get('HOME')) ?? '~'
  return `${home.replace(/[\\/]+$/, '')}/.claude/settings.json`
}

async function readSettings($: $, path: string): Promise<{ text: string; json: Record<string, unknown> }> {
  const text = await $.fs.read(path).catch(() => '')
  if (text.trim() === '') return { text: '', json: {} }
  const json: unknown = JSON.parse(text)
  if (json === null || typeof json !== 'object' || Array.isArray(json)) throw new Error('settings.json no es un objeto JSON')
  return { text, json: json as Record<string, unknown> }
}

function base64url(text: string): string {
  const bytes = new TextEncoder().encode(text)
  let binary = ''
  for (const byte of bytes) binary += String.fromCharCode(byte)
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function wrapperCommand($: $, original: StatusLineSetting | undefined): string {
  const script = `${$.plugin.root.replace(/\\/g, '/')}/scripts/statusline.mjs`
  const wrap = original?.command ? ` --wrap ${base64url(original.command)}` : ''
  return `node "${script}" ${WRAP_FLAG}${wrap}`
}

function isWrapped(statusLine: unknown): statusLine is StatusLineSetting {
  const command = (statusLine as StatusLineSetting | undefined)?.command
  return typeof command === 'string' && command.includes(WRAP_FLAG)
}

async function statusLineOn($: $): Promise<string> {
  const path = await settingsPath($)
  const { text, json } = await readSettings($, path)
  if (isWrapped(json.statusLine)) return 'La fila de Gemini ya está activa en la status line.'
  const machine = await $.session.machine()
  if (!machine.runtimes.includes('node')) {
    return 'Hace falta Node.js en el PATH para la fila de Gemini en la status line. Sin él sigue la fila sobre el prompt.'
  }
  const original = json.statusLine as StatusLineSetting | undefined
  if (original !== undefined && original.type !== undefined && original.type !== 'command') {
    return `Tu status line es de tipo "${original.type}"; solo sé envolver las de tipo "command".`
  }
  if (text !== '') await $.fs.write(`${path}.agy-gemini.bak`, text)
  await $.store.set('originalStatusLine', original ?? null)
  json.statusLine = {
    ...(original ?? {}),
    type: 'command',
    command: wrapperCommand($, original),
    refreshInterval: Math.min(original?.refreshInterval ?? WRAP_REFRESH_S, WRAP_REFRESH_S),
  }
  await $.fs.write(path, `${JSON.stringify(json, null, 2)}\n`)
  isStatusLineWrapped = true
  return [
    'Listo: mientras Gemini trabaje, su fila aparece debajo de tu status line.',
    original?.command ? `Tu status line sigue igual; se ejecuta desde el envoltorio (${path}).` : `No tenías status line; ahora solo muestra a Gemini cuando trabaja (${path}).`,
    `Se refresca cada ${WRAP_REFRESH_S} s. Copia de respaldo: ${path}.agy-gemini.bak. Para quitarlo: /gemini-statusline off`,
    'Las sesiones ya abiertas siguen con la status line de antes (y con la fila de Gemini sobre el prompt): se ve en las sesiones nuevas.',
  ].join('\n')
}

async function statusLineOff($: $): Promise<string> {
  const path = await settingsPath($)
  const { json } = await readSettings($, path)
  if (!isWrapped(json.statusLine)) {
    isStatusLineWrapped = false
    return 'La status line no tiene la fila de Gemini; no hay nada que quitar.'
  }
  let original = (await $.store.get('originalStatusLine')) as StatusLineSetting | null | undefined
  if (original === undefined) {
    // Wrapped without this command (by hand): the backup holds what was there.
    const backup = await readSettings($, `${path}.agy-gemini.bak`).catch(() => undefined)
    original = backup ? ((backup.json.statusLine as StatusLineSetting | undefined) ?? null) : undefined
  }
  if (original === undefined) {
    return `No encontré la status line de antes (ni en el mod ni en ${path}.agy-gemini.bak); no cambié nada.`
  }
  if (original) json.statusLine = original
  else delete json.statusLine
  await $.fs.write(path, `${JSON.stringify(json, null, 2)}\n`)
  await $.store.delete('originalStatusLine')
  isStatusLineWrapped = false
  return original ? 'Listo: tu status line volvió a ser la de antes.' : 'Listo: quité la status line (no tenías una antes).'
}

/** At session start: note whether the status line is wrapped, and keep the script's path current after an update. */
async function refreshStatusLine($: $): Promise<void> {
  const path = await settingsPath($)
  const { json } = await readSettings($, path)
  isStatusLineWrapped = isWrapped(json.statusLine)
  if (!isStatusLineWrapped) return
  const current = json.statusLine as StatusLineSetting
  // Leave a working path alone (a copy of the repo, another install); fix one
  // whose script is gone, as after an update moves the plugin's folder.
  const script = /node\s+"([^"]+statusline\.mjs)"/.exec(current.command ?? '')?.[1]
  const isScriptThere = script !== undefined && (await $.fs.stat(script).then(() => true).catch(() => false))
  if (isScriptThere) return
  const original = (await $.store.get('originalStatusLine')) as StatusLineSetting | null | undefined
  const kept = /--wrap\s+(\S+)/.exec(current.command ?? '')?.[1]
  const wanted = original
    ? wrapperCommand($, original)
    : `${wrapperCommand($, undefined)}${kept !== undefined ? ` --wrap ${kept}` : ''}`
  if (current.command !== wanted) {
    json.statusLine = { ...current, command: wanted }
    await $.fs.write(path, `${JSON.stringify(json, null, 2)}\n`)
  }
}

// ---------------------------------------------------------------------------
// The tool the model calls
// ---------------------------------------------------------------------------

type AskInput = {
  prompt?: string
  model?: string
  mode?: 'text' | 'image'
  cwd?: string
  conversationId?: string
  timeoutMinutes?: number
}

const ASK_SCHEMA = {
  type: 'object',
  properties: {
    prompt: { type: 'string', description: 'El prompt completo para Gemini.' },
    model: {
      type: 'string',
      description:
        'Slug del modelo (`agy models`). Por defecto gemini-4-neon-medium. Neon -low/-high/-xhigh, gemini-4-carbon-*, gemini-4-hydrogen-*, gemini-pro-orchestrator-neon.',
    },
    mode: {
      type: 'string',
      enum: ['text', 'image'],
      description:
        '`text` (por defecto): análisis o respuesta, sin aprobar cambios. `image`: generar una imagen; exige `cwd`, una carpeta nueva y vacía, y corre con --dangerously-skip-permissions --sandbox.',
    },
    cwd: {
      type: 'string',
      description: 'Carpeta de trabajo absoluta para agy (su workspace). Obligatoria en modo image.',
    },
    conversationId: { type: 'string', description: 'Para seguir una conversación anterior.' },
    timeoutMinutes: { type: 'number', description: 'Tiempo máximo, de 1 a 10 minutos. Por defecto 10.' },
  },
  required: ['prompt'],
}

type StepEvent = {
  step_index?: number
  state?: string
  step_type?: string
  tool_name?: string
  text_delta?: string
  duration_seconds?: number
  tool_info?: { name?: string; parameters?: Record<string, unknown> }
}

const STEP_TEXT_FLUSH = 6

/** The main argument of a tool Gemini ran, shortened for a row. */
function stepDetail(params: Record<string, unknown> | undefined): string | undefined {
  if (params === undefined) return undefined
  const preferred = ['Path', 'AbsolutePath', 'FilePath', 'TargetFile', 'CommandLine', 'Command', 'Query', 'Url', 'SearchPath']
  const key = preferred.find(k => typeof params[k] === 'string') ?? Object.keys(params).find(k => typeof params[k] === 'string')
  if (key === undefined) return undefined
  let value = String(params[key]).replace(/\s+/g, ' ').trim()
  if (/path|file/i.test(key)) value = value.split(/[\\/]/).filter(Boolean).pop() ?? value
  return value.length > 70 ? `${value.slice(0, 69)}…` : value
}

function stepState(state: string | undefined): GeminiStep['state'] {
  if (state === 'DONE') return 'done'
  if (state === 'ACTIVE' || state === undefined) return 'active'
  return 'error'
}

/**
 * Runs agy with --output-format stream-json and keeps the request's steps and
 * the text being written up to date as the events arrive.
 */
async function runStreaming(
  $: $,
  argv: string[],
  cwd: string | undefined,
  start: GeminiRequest,
): Promise<{ req: GeminiRequest; result?: AgyJson; stderr: string; code: number | null }> {
  let req = start
  let steps: GeminiStep[] = []
  let result: AgyJson | undefined
  let stderr = ''
  let buffer = ''
  let text = ''
  let unflushed = 0
  const withText = new Set<number>()

  const flushText = async () => {
    unflushed = 0
    const tail = text.slice(-600)
    await update($, live, map => ({ ...map, [req.id]: tail }))
  }

  const onEvent = async (ev: Record<string, unknown>) => {
    if (ev.event === 'init' && typeof ev.conversation_id === 'string') {
      req = { ...req, conversationId: ev.conversation_id }
      await saveRequest($, req)
      return
    }
    if (ev.event === 'result') {
      result = ev.result as AgyJson
      return
    }
    if (ev.event !== 'step_update') return
    const su = ev.step_update as StepEvent
    const index = su.step_index ?? -1
    if (su.step_type !== 'tool' && su.step_type !== 'agent_response') return

    if (su.text_delta) {
      withText.add(index)
      text += su.text_delta
      unflushed++
    }

    const state = stepState(su.state)
    const kind: GeminiStep['kind'] =
      su.step_type === 'tool' ? 'tool' : withText.has(index) ? 'response' : state === 'done' ? 'thinking' : 'response'
    const name =
      kind === 'tool' ? su.tool_name ?? su.tool_info?.name ?? 'herramienta' : kind === 'thinking' ? 'Razonamiento' : 'Respuesta'
    const before = steps.find(s => s.index === index)
    const next: GeminiStep = {
      index,
      kind,
      name,
      detail: kind === 'tool' ? stepDetail(su.tool_info?.parameters) ?? before?.detail : undefined,
      state,
      durationSec: su.duration_seconds ?? before?.durationSec,
    }
    const isChange =
      before === undefined || before.state !== next.state || before.kind !== next.kind || before.name !== next.name
    if (isChange) {
      steps = before === undefined ? [...steps, next] : steps.map(s => (s.index === index ? next : s))
      req = { ...req, steps }
      await saveRequest($, req)
    }
    if (unflushed >= STEP_TEXT_FLUSH || (unflushed > 0 && state !== 'active')) await flushText()
  }

  const stream = $.process.spawn({ argv, cwd, env: AGY_ENV })
  for await (const chunk of stream) {
    if (chunk.stream === 'stderr') {
      stderr = (stderr + chunk.text).slice(-2000)
      continue
    }
    buffer += chunk.text
    let nl = buffer.indexOf('\n')
    while (nl >= 0) {
      const line = buffer.slice(0, nl).trim()
      buffer = buffer.slice(nl + 1)
      nl = buffer.indexOf('\n')
      if (!line.startsWith('{')) {
        if (line) stderr = (stderr + '\n' + line).slice(-2000)
        continue
      }
      try {
        await onEvent(JSON.parse(line) as Record<string, unknown>)
      } catch {
        // a line that is not an event
      }
    }
  }
  const tail = buffer.trim()
  if (tail.startsWith('{')) {
    try {
      await onEvent(JSON.parse(tail) as Record<string, unknown>)
    } catch {
      // not an event
    }
  } else if (tail) {
    stderr = (stderr + '\n' + tail).slice(-2000)
  }
  if (unflushed > 0) await flushText()
  const end = await stream.result
  return { req, result, stderr, code: end.code }
}

async function ask($: $, input: AskInput, toolUseId?: string): Promise<string> {
  const prompt = (input.prompt ?? '').trim()
  if (prompt === '') return 'Falta `prompt`.'
  const mode = input.mode === 'image' ? 'image' : 'text'
  const model = input.model?.trim() || DEFAULT_MODEL
  const minutes = Math.min(10, Math.max(1, input.timeoutMinutes ?? 10))

  if (/^claude-/i.test(model)) return 'Los modelos Claude de agy no se usan desde aquí: para eso ya está Claude.'

  if (mode === 'image') {
    const cwd = input.cwd?.trim()
    if (!cwd) return 'En modo image hace falta `cwd`: una carpeta nueva y vacía creada para la imagen.'
    const isEmpty = await $.fs
      .list(cwd)
      .then(entries => entries.length === 0)
      .catch(() => false)
    if (!isEmpty) return `La carpeta ${cwd} no existe o no está vacía. Crea una carpeta nueva y vacía para la imagen.`
  }

  const argv = [AGY, '-p', prompt, '--output-format', 'stream-json', '--model', model, '--print-timeout', `${minutes}m`]
  if (input.conversationId) argv.push('--conversation', input.conversationId)
  if (mode === 'image') argv.push('--dangerously-skip-permissions', '--sandbox')

  const req: GeminiRequest = {
    id: toolUseId || crypto.randomUUID(),
    at: await $.clock.now(),
    sessionId: await $.session.id(),
    source: 'tool',
    mode,
    model,
    prompt: prompt.slice(0, 500),
    status: 'running',
    steps: [],
  }
  await saveRequest($, req)

  let done: GeminiRequest
  let json: AgyJson | undefined
  try {
    const ran = await runStreaming($, argv, input.cwd?.trim() || undefined, req)
    json = ran.result
    done = fromJson(ran.req, json, ran.stderr.trim() || `agy salió con ${ran.code ?? 'una señal'}`)
    // A step still marked active when the run ended did not finish.
    done.steps = (done.steps ?? []).map(s =>
      s.state === 'active' ? { ...s, state: done.status === 'ok' ? 'done' : 'error' } : s,
    )
  } catch (err) {
    done = { ...req, status: 'error', error: errorText(err instanceof Error ? err.message : err).slice(0, 300) }
  }
  await saveRequest($, done)
  await update($, live, map => {
    const { [done.id]: _gone, ...rest } = map
    return rest
  })
  void checkUsage($)

  if (done.status === 'error') {
    const auth = /authentication required/i.test(done.error ?? '')
      ? '\nHay que correr `agy` en una terminal e iniciar sesión con la cuenta de Google.'
      : ''
    return `Gemini devolvió un error (${model}): ${done.error}${auth}`
  }
  const meta = [
    `modelo: ${model}`,
    done.totalTokens !== undefined ? `tokens: ${done.totalTokens}` : undefined,
    done.durationSec !== undefined ? `duración: ${done.durationSec.toFixed(1)} s` : undefined,
    done.conversationId ? `conversation_id: ${done.conversationId}` : undefined,
  ]
    .filter(Boolean)
    .join(' | ')
  return `${json?.response ?? ''}\n\n[${meta}]`
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    const started = await next(e)

    // Bring back what earlier sessions kept.
    const kept = (await $.store.get('requests')) as GeminiRequest[] | undefined
    if (Array.isArray(kept) && (await read($, requests)).length === 0) {
      await update($, requests, () => kept.slice(-HISTORY_MAX))
    }
    const keptUsage = (await $.store.get('usage')) as Usage | undefined
    if (keptUsage && (await read($, usage)).checkedAt === 0) {
      await update($, usage, () => keptUsage)
      $.ui.status(statusLine(keptUsage))
    }

    await $.tool.register({
      name: TOOL,
      description:
        'Consulta a Gemini (modelos de Google) con el CLI oficial de Antigravity (`agy -p`), usando la suscripción de Google AI de quien lo tiene instalado. Úsalo para una segunda opinión, PDFs o imágenes (pasa la ruta en el prompt), contexto muy largo o generar imágenes (mode: image). Cada pedido queda en el panel Gemini con modelo, tokens y conversation_id. Llamadas puntuales, nunca en bucle.',
      inputSchema: ASK_SCHEMA,
    })
    await $.command.register({ name: 'gemini', description: 'Abre el panel de Gemini (agy)' })
    await $.command.register({
      name: 'gemini-statusline',
      description: 'Muestra a Gemini trabajando debajo de tu status line: on | off',
    })
    void refreshStatusLine($).catch(() => undefined)
    await $.command.register({
      name: 'gemini-uso',
      description: 'Muestra los límites de 5 horas y semanal de Gemini (agy)',
    })

    // The status line carries the limits; the pane opens only on /gemini.
    void checkUsage($)
    $.clock.every(POLL_MS, () => checkUsage($))

    return started
  })

  on('command.run', { command: 'gemini' }, async ($, e) => {
    // `/gemini panel` opens it full size; `/gemini` as a widget. A surface reads
    // the placement only when it first shows the pane, so close it first.
    const isFull = /panel|grande|full/i.test(e.args)
    await $.ui.close({ id: PANE })
    await $.ui.open(isFull ? { id: PANE, title: PANE_TITLE } : { id: PANE, title: PANE_TITLE, placement: 'widget' })
    void checkUsage($)
    return { text: isFull ? 'Panel de Gemini abierto.' : 'Widget de Gemini abierto.' }
  })

  on('command.run', { command: 'gemini-statusline' }, async ($, e) => {
    const arg = e.args.trim().toLowerCase()
    try {
      if (/^(on|activar|si|sí)$/.test(arg)) return { text: await statusLineOn($) }
      if (/^(off|desactivar|no)$/.test(arg)) return { text: await statusLineOff($) }
      await refreshStatusLine($)
      return {
        text: isStatusLineWrapped
          ? 'La fila de Gemini está activa en la status line. /gemini-statusline off para quitarla.'
          : 'La fila de Gemini no está en la status line (se ve sobre el prompt). /gemini-statusline on para ponerla debajo de tu status line.',
      }
    } catch (err) {
      return { text: `No pude cambiar settings.json: ${errorText(err instanceof Error ? err.message : err)}` }
    }
  })

  on('command.run', { command: 'gemini-uso' }, async $ => {
    await checkUsage($)
    const u = await read($, usage)
    const now = await $.clock.now()
    if (u.groups.length === 0) return { text: `Sin datos de agy. ${u.error ?? ''}`.trim() }
    const lines = u.groups.flatMap(g => [
      g.name,
      ...g.buckets.map(b => {
        const name = b.window === '5h' ? '5 horas' : b.window === 'weekly' ? 'Semanal' : b.window
        const reset = Date.parse(b.resetTime)
        const when = reset > 0 ? `se renueva en ${fmtSpan(reset - now)}` : 'sin uso'
        return `  ${name}: ${pct(b.remaining)} disponible, ${when}`
      }),
    ])
    return { text: lines.join('\n') + (u.error ? `\nÚltimo error: ${u.error}` : '') }
  })

  on('tool.run', { tool: TOOL_ID }, async ($, e) => {
    const text = await ask($, e as unknown as AskInput, e.tool_use_id)
    return { result: text }
  }).catch(() => ({ result: 'El mod agy-gemini falló al consultar a Gemini; prueba otra vez o usa `agy -p` directamente.' }))

  // agy typed by hand (or by a subagent) into a shell: record it too.
  // A failure of this mod never blocks the command itself.
  on('tool.run', { tool: 'Bash' }, ($, e, next) => watchShell($, e.command, () => next(e))).catch(
    ($, e, next) => next(e),
  )
  on('tool.run', { tool: 'PowerShell' }, ($, e, next) =>
    watchShell($, String((e as { command?: unknown }).command ?? ''), () => next(e)),
  ).catch(($, e, next) => next(e))

  // -------------------------------------------------------------------------
  // Rows above the prompt, in the style of a subagent status line
  // -------------------------------------------------------------------------

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e)
    const list = await read($, requests)
    const now = await $.clock.now()
    // This session's own requests, as subagent rows show the session's own agents.
    const session = await $.session.id()
    const rows = list.filter(r => isOnBand(r, now) && r.sessionId === session).slice(-BAND_MAX)
    if (rows.length === 0) return next(e)
    // The wrapped status line is drawing these rows right now: stay quiet.
    if (await isWrapperLive($, now)) return next(e)

    const { Box, Text } = $.ui.resolve(e)
    return (
      <Box flexDirection="column">
        {rows.map(r => {
          const { name, effort } = modelLabel(r.model)
          const isRunning = r.status === 'running'
          const step = [...(r.steps ?? [])].reverse().find(s => s.state === 'active')
          const seconds = isRunning ? Math.max(0, Math.round((now - r.at) / 1000)) : Math.round(r.durationSec ?? 0)
          const tokens = r.totalTokens !== undefined ? `${(r.totalTokens / 1000).toFixed(1)}k tok` : undefined
          return (
            <Text wrap="truncate-end">
              <Text color={GEMINI_BLUE}>{hasOtherBandRows ? '  ✦ ' : '✦ '}</Text>
              <Text color={GEMINI_BLUE} bold>
                {name}
              </Text>
              {effort !== undefined && <Text dimColor> ({effort})</Text>}
              <Text dimColor> · </Text>
              <Text>{shorten(r.prompt, 34)}</Text>
              {r.mode === 'image' && <Text dimColor> · imagen</Text>}
              {isRunning && step !== undefined && (
                <Text color="warning">
                  {' '}
                  · ● {step.name}
                  {step.detail !== undefined ? ` ${step.detail}` : ''}
                </Text>
              )}
              {isRunning && step === undefined && <Text color="warning"> · ● trabajando</Text>}
              {tokens !== undefined && <Text dimColor> · {tokens}</Text>}
              <Text dimColor> · {seconds}s</Text>
              {!isRunning && (
                <Text color={r.status === 'ok' ? 'success' : 'error'}> {r.status === 'ok' ? '✓' : '✗'}</Text>
              )}
            </Text>
          )
        })}
      </Box>
    )
  })

  // Gemini's rows go last in the band, under any other mod's rows there (such as
  // a status line drawn as a band on the desktop app), as a subagent row would.
  on('ui.render', { component: 'AbovePromptList' }, ($, e, next) => {
    const rows = e.props.rows
    const hasOthers = rows.some(row => row.plugin !== $.plugin.name)
    if (hasOthers !== hasOtherBandRows) {
      hasOtherBandRows = hasOthers
      // Draw Gemini's row again with the right mark.
      void $.ui.invalidate('ui.render')
    }
    const mine = rows.filter(row => row.plugin === $.plugin.name)
    const last = rows[rows.length - 1]
    if (mine.length === 0 || (mine.length === 1 && last?.plugin === $.plugin.name)) return next(e)
    const others = rows.filter(row => row.plugin !== $.plugin.name)
    return next({ ...e, props: { ...e.props, rows: [...others, ...mine] } })
  }).catch(($, e, next) => next(e))

  // -------------------------------------------------------------------------
  // The pane
  // -------------------------------------------------------------------------

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Progress } = $.ui.resolve(e)
    const u = await read($, usage)
    const list = await read($, requests)
    const now = await $.clock.now()
    const g = geminiGroup(u)

    const bar = (window: string, label: string) => {
      const b = bucket(g, window)
      if (b === undefined) return <Text dimColor>{label}: sin datos</Text>
      const reset = Date.parse(b.resetTime)
      const when = reset > 0 ? `se renueva en ${fmtSpan(reset - now)}` : 'sin uso'
      const color = b.remaining < LOW_FRACTION ? 'error' : b.remaining < 0.5 ? 'warning' : 'success'
      return (
        <Box flexDirection="column">
          <Text>
            <Text bold>{label}</Text> <Text>{pct(b.remaining)} disponible</Text> <Text dimColor>· {when}</Text>
          </Text>
          <Progress label={`Límite ${label}`} value={b.remaining} max={1} valueText={pct(b.remaining)} color={color} />
        </Box>
      )
    }

    const recent = [...list].reverse().slice(0, 25)

    // The widget: small, for the rail beside the chat.
    if (e.props.placement === 'widget') {
      const mini = (window: string, label: string) => {
        const b = bucket(g, window)
        if (b === undefined) return <Text dimColor>{label} sin datos</Text>
        const reset = Date.parse(b.resetTime)
        const color = b.remaining < LOW_FRACTION ? 'error' : b.remaining < 0.5 ? 'warning' : 'success'
        return (
          <Box flexDirection="column">
            <Text>
              <Text>{label}</Text> <Text bold>{pct(b.remaining)}</Text>
              {reset > 0 && <Text dimColor> · {fmtSpan(reset - now)}</Text>}
            </Text>
            <Progress label={`Límite ${label}`} value={b.remaining} max={1} valueText={pct(b.remaining)} color={color} />
          </Box>
        )
      }
      const last = recent[0]
      const running = list.filter(r => r.status === 'running').length
      return (
        <Box flexDirection="column">
          {mini('5h', '5 horas')}
          {mini('weekly', 'Semanal')}
          {running > 0 && <Text color="warning">… {running} pedido(s) en curso</Text>}
          {last !== undefined && running === 0 && (
            <Text dimColor wrap="truncate-end">
              Último: {fmtAgo(now - last.at)} · {last.model.replace(/^gemini-4-/, '')}
              {last.totalTokens !== undefined ? ` · ${(last.totalTokens / 1000).toFixed(1)}k tok` : ''}
            </Text>
          )}
          {u.error !== undefined && (
            <Text color="error" wrap="truncate-end">
              {u.error}
            </Text>
          )}
        </Box>
      )
    }

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="column">
          {bar('5h', '5 horas')}
          {bar('weekly', 'Semanal')}
          <Box flexDirection="row" gap={1}>
            <Text dimColor>{u.checkedAt > 0 ? `Actualizado ${fmtAgo(now - u.checkedAt)}` : 'Consultando…'}</Text>
            <Button key="refresh" label="Actualizar" dimColor onPress={() => checkUsage($)} />
          </Box>
          {u.error !== undefined && <Text color="error">{u.error}</Text>}
        </Box>

        <Box flexDirection="column">
          <Box flexDirection="row" gap={1}>
            <Text bold>Pedidos recientes</Text>
            {list.length > 0 && (
              <Button
                key="clear"
                label="Borrar historial"
                dimColor
                onPress={async () => {
                  await update($, requests, () => [])
                  await $.store.set('requests', [])
                }}
              />
            )}
          </Box>
          {recent.length === 0 && <Text dimColor>Aún no hay pedidos a Gemini.</Text>}
          {recent.map(r => {
            const mark = r.status === 'running' ? '…' : r.status === 'ok' ? '✓' : '✗'
            const color = r.status === 'running' ? 'warning' : r.status === 'ok' ? 'success' : 'error'
            const details = [
              fmtAgo(now - r.at),
              r.model.replace(/^gemini-4-/, ''),
              r.mode === 'image' ? 'imagen' : undefined,
              r.source === 'manual' ? 'manual' : undefined,
              r.totalTokens !== undefined ? `${(r.totalTokens / 1000).toFixed(1)}k tok` : undefined,
              r.durationSec !== undefined ? `${r.durationSec.toFixed(0)} s` : undefined,
            ]
              .filter(Boolean)
              .join(' · ')
            return (
              <Box flexDirection="column">
                <Text>
                  <Text color={color}>{mark}</Text> <Text dimColor>{details}</Text>
                </Text>
                <Text wrap="truncate-end">  {r.prompt.replace(/\s+/g, ' ')}</Text>
                {r.status === 'error' && r.error && (
                  <Text color="error" wrap="truncate-end">
                    {'  '}
                    {r.error}
                  </Text>
                )}
                {r.conversationId && <Text dimColor>  id {r.conversationId}</Text>}
              </Box>
            )
          })}
        </Box>
        <Text dimColor>Los porcentajes los informa agy (/usage); no consumen tokens.</Text>
      </Box>
    )
  })
}
