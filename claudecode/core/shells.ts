// GENERATED FILE - do not edit; source: /core/shells.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// Background shells a subagent leaves behind. Pure.
//
// Two ways a run left shells spinning for hours (lumewarp, 2026-11-28):
//  - `while pgrep -f "pytest -q"; do sleep 10; done` never ends: the agent's command runs inside a
//    wrapper shell (`zsh -c '... eval <command> ...'`) whose own command line holds the pattern, so
//    pgrep always finds that shell. pkill -f is worse: it kills the wrapper.
//  - a command that outlives its timeout is moved to the background, and a subagent that reports
//    and ends leaves it running: nothing stops it.
// The hosts deny the first before it runs, and stop the second when the subagent ends.

/** Shells that run a command as `<shell> -c '<wrapper>'` and stay its parent: pgrep -f sees them. */
const WRAPPING_SHELLS = new Set(['zsh', 'bash', 'sh', 'dash', 'ksh'])

/** The shell's name from a path or a name (`/usr/bin/zsh` → `zsh`), or null when none is given. */
export function shellName(shell: string | undefined | null): string | null {
  const name = (shell ?? '').trim().split('/').pop() ?? ''
  return name === '' ? null : name
}

/** Whether commands run under this shell are visible to their own `pgrep -f` (zsh among them). */
export function wrapsCommand(shell: string | undefined | null): boolean {
  const name = shellName(shell)
  return name !== null && WRAPPING_SHELLS.has(name)
}

/**
 * The command's simple commands as word lists, quotes removed: split outside quotes at ; & | newline,
 * parentheses (`$(`, subshells) and backticks. Rough, but enough to find pgrep and its arguments.
 */
function simpleCommands(command: string): string[][] {
  const out: string[][] = []
  let cmd: string[] = []
  let word = ''
  let inWord = false
  let quote: '"' | "'" | null = null
  const endWord = () => {
    if (inWord) cmd.push(word)
    word = ''
    inWord = false
  }
  const endCommand = () => {
    endWord()
    if (cmd.length > 0) out.push(cmd)
    cmd = []
  }
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!
    if (quote !== null) {
      if (c === quote) quote = null
      else if (c === '\\' && quote === '"' && i + 1 < command.length) word += command[++i]
      else word += c
      continue
    }
    if (c === '"' || c === "'") { quote = c; inWord = true; continue }
    if (c === '\\' && i + 1 < command.length) { word += command[++i]; inWord = true; continue }
    if (c === '$' && command[i + 1] === '(') { endCommand(); i++; continue }
    if (';&|\n()`'.includes(c)) { endCommand(); continue }
    if (/\s/.test(c)) { endWord(); continue }
    word += c
    inWord = true
  }
  endCommand()
  return out
}

/** Words that can stand before the command itself: keywords, prefixes and assignments. */
const PREFIX_WORDS = new Set(['while', 'until', 'if', 'elif', 'then', 'do', 'else', '!', 'time', 'exec', 'command', 'sudo', 'nohup', 'env', 'nice'])

/** The index of the command word: past keywords, `VAR=value`, and `timeout [opts] DURATION`. */
function commandWordAt(w: readonly string[]): number {
  let i = 0
  while (i < w.length) {
    const x = w[i]!
    if (PREFIX_WORDS.has(x) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(x)) { i++; continue }
    if (x === 'timeout') {
      i++
      while (i < w.length && w[i]!.startsWith('-')) i++
      i++ // the duration
      continue
    }
    return i
  }
  return -1
}

/** pgrep/pkill short options that take a value, so the word after them is not the pattern. */
const TAKES_VALUE_SHORT = new Set(['-d', '-g', '-G', '-P', '-s', '-t', '-u', '-U', '-F'])
/** Long options that take their value as the next word (not `--opt=value`). */
const TAKES_VALUE_LONG = new Set(['--delimiter', '--pgroup', '--group', '--parent', '--session', '--terminal', '--euid', '--uid', '--pidfile', '--signal', '--ns', '--nslist', '--older', '--env', '--cgroup'])

export type SelfMatch = { tool: 'pgrep' | 'pkill'; pattern: string }

/**
 * The first `pgrep -f` / `pkill -f` in a command whose pattern also matches the shell running it.
 * A pattern with a bracket class (`[p]ytest`) does not match its own text, the usual way round it,
 * and is let through.
 */
export function selfMatchingPgrep(command: string): SelfMatch | null {
  for (const w of simpleCommands(command)) {
    const at = commandWordAt(w)
    const name = at < 0 ? '' : w[at]!
    // `sh -c '<script>'` and `eval '<script>'`: the script is a command of its own.
    const inner = name === 'eval' ? w.slice(at + 1).join(' ') : wrapsCommand(name) ? w[w.indexOf('-c', at) + 1] : undefined
    if (inner !== undefined && (name === 'eval' || w.indexOf('-c', at) > at)) {
      const hit = selfMatchingPgrep(inner)
      if (hit !== null) return hit
      continue
    }
    if (name !== 'pgrep' && name !== 'pkill' && !name.endsWith('/pgrep') && !name.endsWith('/pkill')) continue
    let full = false
    let pattern: string | null = null
    for (let i = at + 1; i < w.length; i++) {
      const x = w[i]!
      if (x === '--full') { full = true; continue }
      if (x.startsWith('--')) { if (TAKES_VALUE_LONG.has(x)) i++; continue }
      if (x.startsWith('-') && x.length > 1) {
        if (/^-\d+$/.test(x)) continue // pkill -9
        if (/^-[A-Za-z]*f/.test(x)) full = true
        if (TAKES_VALUE_SHORT.has(x)) i++
        continue
      }
      pattern = x
      break
    }
    if (!full || pattern === null || pattern === '') continue
    if (/\[[^\]]+\]/.test(pattern)) continue
    return { tool: w[at]!.endsWith('pkill') ? 'pkill' : 'pgrep', pattern }
  }
  return null
}

/** Why the command was refused, and what to do instead. */
export function selfMatchText(hit: SelfMatch, shell: string): string {
  const name = shellName(shell) ?? 'the shell'
  const what =
    hit.tool === 'pkill'
      ? `it would kill the ${name} that runs this command`
      : 'it always finds that shell, so a wait loop on it never ends and a check on it is always true'
  return [
    `oh-my-herdr: \`${hit.tool} -f "${hit.pattern}"\` matches its own ${name}: the command runs as \`${name} -c '…'\`, whose command line holds the pattern, so ${what}.`,
    'To wait for a command you started in the background, wait for its completion notice instead of polling.',
    'To wait on a file or output, bound the loop: `timeout 170 sh -c \'until grep -q passed out.txt; do sleep 5; done\'`.',
    `To look for a process anyway, bracket one letter so the pattern does not match itself: \`${hit.tool} -f "${bracketed(hit.pattern)}"\`.`,
  ].join(' ')
}

function bracketed(pattern: string): string {
  const i = pattern.search(/[A-Za-z0-9]/)
  return i < 0 ? pattern : `${pattern.slice(0, i)}[${pattern[i]}]${pattern.slice(i + 1)}`
}

/** A background task id in a shell tool's result: its record's field, else its text. */
export function backgroundIdOf(result: unknown, text: string | undefined): string | null {
  const id = result !== null && typeof result === 'object' ? (result as { backgroundTaskId?: unknown }).backgroundTaskId : undefined
  if (typeof id === 'string' && id !== '') return id
  const m = /\bbackground(?: with)? \(?ID: ([A-Za-z0-9_-]+)/.exec(text ?? '')
  return m ? m[1]! : null
}

/** Which background shells each subagent started. In memory: a reload forgets, and the stop is best-effort. */
export class ShellLedger {
  private byAgent = new Map<string, Set<string>>()

  add(agentId: string, taskId: string): void {
    const set = this.byAgent.get(agentId) ?? new Set<string>()
    set.add(taskId)
    this.byAgent.set(agentId, set)
  }

  of(agentId: string): string[] {
    return [...(this.byAgent.get(agentId) ?? [])]
  }

  /** The agent's shells, forgotten: called once it has ended and they are being stopped. */
  take(agentId: string): string[] {
    const ids = this.of(agentId)
    this.byAgent.delete(agentId)
    return ids
  }
}

export type RunningTask = { id: string; type?: string; status?: string; command?: string }

/** The agent's own shells that are still running, from the host's list of in-flight work. */
export function leftoverShells(own: readonly string[], running: readonly RunningTask[] | undefined): RunningTask[] {
  const mine = new Set(own)
  return (running ?? []).filter(t => mine.has(t.id) && (t.type === undefined || t.type === 'shell') && (t.status === undefined || t.status === 'running' || t.status === 'pending'))
}

/** What a subagent is told when it tries to finish with shells still running; `forced` when the host stops the rest at its end. */
export function leftoverText(shells: readonly RunningTask[], stopTool: string, forced = true): string {
  const list = shells.map(t => `- ${t.id}${t.command ? `: ${t.command.replace(/\s+/g, ' ').slice(0, 160)}` : ''}`)
  return [
    `oh-my-herdr: you are finishing with ${shells.length} background command${shells.length === 1 ? '' : 's'} of yours still running:`,
    ...list,
    `Stop each one you no longer need with ${stopTool} before your final reply${forced ? '; anything left is stopped when you end' : ''}.`,
  ].join('\n')
}
