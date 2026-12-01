#!/usr/bin/env node
// agy-gemini status line wrapper.
//
// Runs the status line the person already had (passed base64url-encoded after
// --wrap; none is fine), prints what it printed, and, only while Gemini is
// working on a request through the agy-gemini mod, adds one row per request
// in the style of a subagent row, only for the session's own requests:
//
//   ✦ Gemini 4 Neon (medium) · Lee README.md… · ● read_file README.md · 13.2k tok · 8s
//
// It reads the mod's own store file (<config>/plugins/store/agy-gemini_*.json)
// and writes only a heartbeat per session (<config>/agy-gemini-heartbeats/<session id>). `/gemini-statusline on|off` in Claude Code puts
// it in place and takes it away.

import { spawnSync } from 'node:child_process'
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const STALE_MS = 11 * 60_000
const MAX_ROWS = 4

const esc = code => `\x1b[${code}m`
const dim = text => `${esc('2')}${text}${esc('22')}`
const blue = text => `${esc('1;94')}${text}${esc('22;39')}`
const yellow = text => `${esc('33')}${text}${esc('39')}`

function readStdin() {
  try {
    return readFileSync(0, 'utf8')
  } catch {
    return ''
  }
}

function runOriginal(input) {
  const at = process.argv.indexOf('--wrap')
  if (at < 0 || !process.argv[at + 1]) return ''
  let command
  try {
    command = Buffer.from(process.argv[at + 1], 'base64url').toString('utf8')
  } catch {
    return ''
  }
  const ran = spawnSync(command, {
    input,
    shell: true,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  })
  return (ran.stdout ?? '').replace(/\s+$/, '')
}

function configDir() {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
}

function storeFile() {
  const dir = join(configDir(), 'plugins', 'store')
  let newest
  let newestAt = 0
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('agy-gemini_') || !name.endsWith('.json')) continue
      const path = join(dir, name)
      const at = statSync(path).mtimeMs
      if (at > newestAt) {
        newest = path
        newestAt = at
      }
    }
  } catch {
    // no store yet
  }
  return newest
}

function modelLabel(model) {
  const cap = word => word.charAt(0).toUpperCase() + word.slice(1)
  const gemini = /^gemini-(\d+(?:\.\d+)?)-([a-z]+)-([a-z]+)$/i.exec(model)
  if (gemini) return { name: `Gemini ${gemini[1]} ${cap(gemini[2])}`, effort: gemini[3] }
  const orchestrator = /^gemini-pro-orchestrator(?:-([a-z]+))?$/i.exec(model)
  if (orchestrator) return { name: `Orchestrator ${cap(orchestrator[1] ?? 'carbon')}` }
  return { name: model }
}

function shorten(text, max) {
  const one = String(text ?? '').replace(/\s+/g, ' ').trim()
  return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

function geminiRows(isUnderOriginal, sessionId) {
  // Only this session's requests, as subagent rows show the session's own agents.
  if (!sessionId) return []
  const path = storeFile()
  if (!path) return []
  let requests
  try {
    requests = JSON.parse(readFileSync(path, 'utf8')).requests
  } catch {
    return []
  }
  if (!Array.isArray(requests)) return []
  const now = Date.now()
  return requests
    .filter(r => r && r.status === 'running' && r.sessionId === sessionId && now - r.at < STALE_MS)
    .slice(-MAX_ROWS)
    .map(r => {
      const { name, effort } = modelLabel(String(r.model ?? ''))
      const step = [...(r.steps ?? [])].reverse().find(s => s.state === 'active')
      const doing = step ? `● ${step.name}${step.detail ? ` ${step.detail}` : ''}` : '● trabajando'
      const parts = [
        `${blue(name)}${effort ? dim(` (${effort})`) : ''}`,
        shorten(r.prompt, 34),
        r.mode === 'image' ? 'imagen' : undefined,
        yellow(doing),
        typeof r.totalTokens === 'number' ? `${(r.totalTokens / 1000).toFixed(1)}k tok` : undefined,
        `${Math.max(0, Math.round((now - r.at) / 1000))}s`,
      ].filter(Boolean)
      // Gemini's star; indented like a subagent row under the person's own status line.
      const mark = `${isUnderOriginal ? '  ' : ''}${esc('94')}✦${esc('39')}`
      return `${mark} ${parts.join(dim(' · '))}`
    })
}

const input = readStdin()
const original = runOriginal(input)
let session = ''
try {
  session = String(JSON.parse(input).session_id ?? '')
} catch {
  session = ''
}
let rows = []
try {
  rows = geminiRows(original !== '', session)
} catch {
  rows = []
}
// The heartbeat, one per session: tells the mod in that session that this
// status line is the one in use, so its own row above the prompt can stay
// quiet. A session whose status line is another (one started before the
// wrapper was put in place, or the desktop app, which draws none) writes none
// and keeps that row. Heartbeats older than a day are cleared on the way.
try {
  const sessionId = session.replace(/[^\w-]/g, '')
  if (sessionId) {
    const dir = join(configDir(), 'agy-gemini-heartbeats')
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, sessionId), String(Date.now()))
    for (const name of readdirSync(dir)) {
      const path = join(dir, name)
      if (Date.now() - statSync(path).mtimeMs > 86_400_000) rmSync(path, { force: true })
    }
  }
} catch {
  // not essential
}
process.stdout.write([original, ...rows].filter(line => line !== '').join('\n'))
