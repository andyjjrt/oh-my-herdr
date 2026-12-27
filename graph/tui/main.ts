// The graph in a terminal, run with bun: the herdr plugin's pane (herdr-plugin.toml), or by hand.
//
//   bun graph/tui/main.ts                 the live view, for the project in the current directory
//   bun graph/tui/main.ts print [run]     print the graph once
//   bun graph/tui/main.ts open right|down the plugin's action: open the pane beside the focused one
//
// It only reads .omh/; the one thing it does elsewhere is focus a worker's pane.

import { execFile, spawnSync } from 'node:child_process'
import { stripVTControlCharacters } from 'node:util'

import { nextNode, parseRun, readParts, runIds, type Shell, Viewer } from '../core'
import { dagOf, frame } from './frame'

const HERDR = process.env.HERDR_BIN_PATH || 'herdr'
const POLL_MS = 1_000

const shell: Shell = (script, args) =>
  new Promise((resolve, reject) => {
    execFile('sh', ['-c', script, 'sh', ...args], { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 20_000 }, (err, out) => (err ? reject(err) : resolve(out)))
  })

const [mode, arg] = process.argv.slice(2)
if (mode === 'open') open(arg === 'down' ? 'down' : 'right')
else if (mode === 'print' || (mode === undefined && !(process.stdin.isTTY && process.stdout.isTTY))) await print(arg)
else if (mode === undefined) live()
else {
  console.error('usage: bun graph/tui/main.ts [print [run] | open right|down]')
  process.exitCode = 2
}

function open(direction: string): void {
  // The project is where the user is now; once the pane has opened, the focus is on the pane itself.
  let context: Record<string, unknown> = {}
  try {
    context = JSON.parse(process.env.HERDR_PLUGIN_CONTEXT_JSON ?? '{}') ?? {}
  } catch {}
  const cwd = [context.focused_pane_cwd, context.workspace_cwd].find((v): v is string => typeof v === 'string' && v !== '')
  const args = ['plugin', 'pane', 'open', '--plugin', process.env.HERDR_PLUGIN_ID || 'oh-my-herdr', '--entrypoint', 'graph', '--placement', 'split', '--direction', direction, '--focus']
  const res = spawnSync(HERDR, cwd ? [...args, '--cwd', cwd] : args, { stdio: 'inherit' })
  process.exitCode = res.status ?? 1
}

async function print(run: string | undefined): Promise<void> {
  const id = run ?? runIds(await readParts(shell, process.cwd(), null))[0]
  const loaded = id === undefined ? { error: 'no run with a plan.json in this project' } : parseRun(await readParts(shell, process.cwd(), id), id)
  if ('error' in loaded) {
    console.error(loaded.error)
    process.exitCode = 1
    return
  }
  const text = frame({ run: loaded, selected: null, width: process.stdout.columns || 100, height: Infinity, now: Date.now(), place: null }).join('\n')
  console.log(process.stdout.isTTY ? text : stripVTControlCharacters(text))
}

function live(): void {
  const { stdin, stdout } = process
  const v = new Viewer()
  const cwds = [process.cwd()]
  let message: string | null = null
  let last = ''

  const draw = () => {
    const width = stdout.columns || 80
    const height = stdout.rows || 24
    const lines =
      v.run !== null
        ? frame({ run: v.run, selected: v.selected, width, height, now: Date.now(), place: `${v.runs.indexOf(v.id!) + 1}/${v.runs.length}`, message: message ?? v.error })
        : [v.error ?? (v.ready ? 'No run with a plan in this project yet.' : 'reading .omh…'), v.runs.length > 1 ? 'n p run · q quit' : 'q quit']
    const text = lines.join('\x1b[K\r\n')
    if (text === last) return
    last = text
    stdout.write(`\x1b[H${text}\x1b[K\x1b[J`)
  }
  const focus = () => {
    const pane = v.selected === null ? null : v.run?.tasks.get(v.selected)?.pane
    if (!pane) message = 'no worker is holding this task'
    else if (/^w[^:\s]*:p\S+$/.test(pane)) {
      const res = spawnSync(HERDR, ['agent', 'focus', pane], { encoding: 'utf8', timeout: 5_000 })
      message = res.status === 0 ? null : `could not focus ${pane}: ${(res.stderr || res.error?.message || '').trim()}`
    } else if (pane.startsWith('hc:')) message = `worker is in hc: hc attach ${pane.slice(3)}`
    else message = 'this worker is a subagent of the lead; it has no pane'
  }
  const move = (to: Parameters<typeof nextNode>[2]) => {
    const id = v.run === null ? null : nextNode(dagOf(v.run, stdout.columns || 80), v.selected, to)
    if (id !== null) v.select(id)
  }
  const quit = () => process.exit(0)

  process.on('exit', () => {
    stdin.setRawMode(false)
    stdout.write('\x1b[?25h\x1b[?7h\x1b[?1049l')
  })
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(s, quit)
  stdout.write('\x1b[?1049h\x1b[?25l\x1b[?7l') // own screen, no cursor, no line wrap
  stdin.setRawMode(true)
  stdin.setEncoding('utf8')
  stdin.on('end', quit)
  stdin.on('data', data => {
    message = null
    // Several quick key presses can arrive as one chunk.
    for (const key of String(data).match(/\x1b[[O][A-D]|[\s\S]/g) ?? []) {
      if (key === 'q' || key === '\x03') quit()
      else if (key === 'k' || /^\x1b.A$/.test(key)) move('up')
      else if (key === 'j' || /^\x1b.B$/.test(key)) move('down')
      else if (key === 'l' || /^\x1b.C$/.test(key)) move('right')
      else if (key === 'h' || /^\x1b.D$/.test(key)) move('left')
      else if (key === 'n') void v.step(shell, cwds, 1).then(draw)
      else if (key === 'p') void v.step(shell, cwds, -1).then(draw)
      else if (key === '\r') focus()
    }
    draw()
  })
  stdout.on('resize', () => {
    last = ''
    draw()
  })
  // Drawn after every read, changed or not: running times move on.
  const tick = () => void v.refresh(shell, cwds).then(draw)
  draw()
  tick()
  setInterval(tick, POLL_MS)
}
