import { expect, mock, test } from 'claude-code/testing'
import type { On } from 'claude-code'

const NOW = Date.parse('2026-12-01T15:00:00Z')

const PANE = {
  plugin: 'agy-gemini',
  component: 'Pane',
  requestId: 'agy-gemini',
  props: {
    title: 'Gemini',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 40 },
    view: {},
  },
} as const

const USAGE_JSON = JSON.stringify({
  conversation_id: '',
  status: 'SUCCESS',
  command: {
    name: 'usage',
    data: {
      groups: [
        {
          name: 'Gemini Models',
          buckets: [
            { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.9963, reset_time: '2026-12-08T14:52:00Z' },
            { id: 'gemini-5h', window: '5h', remaining_fraction: 0.15, reset_time: '2026-12-01T19:52:00Z' },
          ],
        },
      ],
    },
  },
})

const USO = {
  command: 'gemini-uso',
  args: '',
  origin: { kind: 'composer' },
  presentation: { isFullscreen: false, columns: 80 },
} as const

/** Stands for the engine beneath the mod. */
function engine(on: On, stdout = USAGE_JSON, onRun?: (argv: readonly string[], env?: Record<string, string>) => void) {
  mock.clock(on, { now: NOW })
  mock.store(on, {
    requests: [
      {
        id: 'r1',
        at: NOW - 120_000,
        source: 'tool',
        mode: 'text',
        model: 'gemini-4-neon-medium',
        prompt: 'Revisa este contrato',
        status: 'ok',
        durationSec: 4.3,
        totalTokens: 10508,
        conversationId: 'abc-123',
      },
    ],
  })
  on('process.run', (_, e) => {
    onRun?.(e.argv, e.init?.env)
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('tool.register', () => ({ value: { tool: 'mcp__agy-gemini__ask' } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'client' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
}

test('the pane shows both limits and the kept history', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run(USO)

  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /^15% disponible$/ }))?.text).toBe('15% disponible')
    expect((await ui.find({ type: 'Text', text: /^99% disponible$/ }))?.text).toBe('99% disponible')
    expect((await ui.find({ type: 'Text', text: /Revisa este contrato/ }))?.text).toContain('Revisa este contrato')
    expect((await ui.find({ type: 'Text', text: /10\.5k tok/ }))?.text).toContain('neon-medium')
    await ui.unmount()
  }
})

test('the widget shows both limits and the last request, compact', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run(USO)

  const ui = await $.ui.mount({
    ...PANE,
    props: { ...PANE.props, placement: 'widget', anchoredEdges: [] },
    surface: 'desktop',
  })
  expect((await ui.find({ type: 'Text', text: /^15%$/ }))?.text).toBe('15%')
  expect((await ui.find({ type: 'Text', text: /^99%$/ }))?.text).toBe('99%')
  expect((await ui.find({ type: 'Text', text: /^Último:/ }))?.text).toContain('10.5k tok')
  expect(await ui.find({ type: 'Text', text: /Revisa este contrato/ })).toBeUndefined()
  await ui.unmount()
})

test('a Gemini call shows as a subagent-style row above the prompt', async ($, on) => {
  mock.clock(on, { now: NOW })
  mock.store(on, {
    requests: [
      {
        // Finished long ago: no longer on the band.
        id: 'old',
        at: NOW - 3_600_000,
        source: 'tool',
        mode: 'text',
        model: 'gemini-4-carbon-low',
        prompt: 'Una pregunta vieja',
        status: 'ok',
        durationSec: 5,
      },
      {
        id: 'tu1',
        at: NOW - 13_000,
        sessionId: 'sesion-1',
        source: 'tool',
        mode: 'text',
        model: 'gemini-4-neon-low',
        prompt: 'Lee README.md y types/index.d.ts de este directorio',
        status: 'running',
        steps: [
          { index: 1, kind: 'thinking', name: 'Razonamiento', state: 'done', durationSec: 3.8 },
          { index: 2, kind: 'tool', name: 'read_file', detail: 'index.d.ts', state: 'active' },
        ],
      },
      {
        // Running, but another session's: its row shows there, not here.
        id: 'tu2',
        at: NOW - 5_000,
        sessionId: 'sesion-2',
        source: 'tool',
        mode: 'text',
        model: 'gemini-4-carbon-low',
        prompt: 'Pedido de otra sesión',
        status: 'running',
      },
    ],
  })
  on('session.id', () => ({ value: 'sesion-1' }))
  on('process.run', () => ({
    value: { exitCode: 0, stdout: USAGE_JSON, stderr: '', isStdoutTruncated: false, isStderrTruncated: false },
  }))
  on('tool.register', () => ({ value: { tool: 'mcp__agy-gemini__ask' } }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('ui.notify', () => ({ value: { isSent: true, channel: 'client' } }))
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const ui = await $.ui.mount({
    plugin: 'agy-gemini',
    component: 'AbovePrompt',
    surface: 'desktop',
    props: { hasSurvey: false, isCollapsed: false, isWorking: true, maxRows: 10, columns: 120 },
  } as never)
  const row = await ui.find({ type: 'Text', text: /^✦ / })
  expect(row?.text).toContain('Gemini 4 Neon (low)')
  expect(row?.text).toContain('● read_file index.d.ts')
  expect(row?.text).toContain('13s')
  expect(await ui.find({ type: 'Text', text: /Una pregunta vieja/ })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /Pedido de otra sesión/ })).toBeUndefined()
  await ui.unmount()
})

test('/gemini-statusline on wraps the status line and off restores it', async ($, on) => {
  engine(on)
  const files: Record<string, string> = {
    'C:/Users/ana/.claude/settings.json': JSON.stringify({
      theme: 'dark',
      statusLine: { type: 'command', command: 'node "C:/x/mine.js"', refreshInterval: 30 },
    }),
  }
  on('env.get', (_, e) => ({ value: e.name === 'USERPROFILE' ? 'C:/Users/ana' : undefined }))
  on('fs.read', (_, e) => {
    const text = files[e.path.replace(/\\/g, '/')]
    if (text === undefined) throw new Error('ENOENT')
    return { value: text }
  })
  on('fs.write', (_, e) => {
    files[e.path.replace(/\\/g, '/')] = e.text
    return { value: undefined }
  })
  on('ui.status', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('session.machine', () => ({
    value: { sysname: 'Windows_NT', release: '10.0', machine: 'x86_64', packageManagers: [], runtimes: ['node'] },
  }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })

  const run = (args: string) => $.command.run({ ...USO, command: 'gemini-statusline', args })

  expect((await run('on')).text).toContain('Listo')
  const wrapped = JSON.parse(files['C:/Users/ana/.claude/settings.json'] ?? '{}')
  expect(wrapped.theme).toBe('dark')
  expect(wrapped.statusLine.command).toContain('statusline.mjs" --agy-gemini --wrap ')
  expect(wrapped.statusLine.refreshInterval).toBe(5)
  expect(files['C:/Users/ana/.claude/settings.json.agy-gemini.bak']).toContain('mine.js')

  expect((await run('on')).text).toContain('ya está activa')

  expect((await run('off')).text).toContain('volvió a ser la de antes')
  const restored = JSON.parse(files['C:/Users/ana/.claude/settings.json'] ?? '{}')
  expect(restored.statusLine).toEqual({ type: 'command', command: 'node "C:/x/mine.js"', refreshInterval: 30 })
})

test("Gemini's row goes under the other mods' rows in the band", async ($, on) => {
  const ui = await $.ui.mount({
    plugin: 'agy-gemini',
    component: 'AbovePromptList',
    surface: 'desktop',
    props: {
      rows: [
        { plugin: 'agy-gemini', tree: { type: 'Text', props: {}, children: ['gemini'] } },
        { plugin: 'subagent-statusline-desktop', tree: { type: 'Text', props: {}, children: ['status'] } },
      ],
      hasSurvey: false,
      isCollapsed: false,
      isWorking: true,
      maxRows: 10,
      bodyColumns: 100,
      scroll: { offset: 0, bodyRows: 10 },
      view: {},
    },
  } as never)
  // Core stacks the rows in the order the hook leaves: the status line's first.
  expect((await ui.find({ type: 'Text' }))?.text).toBe('status')
  expect((await ui.find({ type: 'Text', text: /^gemini$/ }))?.text).toBe('gemini')
  await ui.unmount()
})

test('/gemini-uso reports the limits as text', async ($, on) => {
  engine(on)
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const out = await $.command.run(USO)
  expect(out.text).toContain('5 horas: 15% disponible')
  expect(out.text).toContain('Semanal: 99% disponible')
})

test('a failed check keeps the error visible', async ($, on) => {
  engine(on, 'Authentication required')
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  const out = await $.command.run(USO)
  expect(out.text).toContain('Authentication required')
})

test('agy is updated once a day, hidden, with its own updater off', async ($, on) => {
  const runs: { argv: string; env?: Record<string, string> }[] = []
  engine(on, USAGE_JSON, (argv, env) => runs.push({ argv: argv.join(' '), env }))
  await $.session.start({ cwd: '/', surface: 'desktop', isInteractive: true })
  await $.command.run(USO)
  await $.command.run(USO)
  // The update runs after the check, unawaited: let it finish.
  for (let i = 0; i < 50; i++) await Promise.resolve()
  const updates = runs.filter(r => r.argv === 'agy update')
  expect(updates.length).toBe(1)
  expect(updates[0]?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBe('true')
  expect(runs.every(r => r.env?.AGY_CLI_DISABLE_AUTO_UPDATE === 'true')).toBe(true)
})
