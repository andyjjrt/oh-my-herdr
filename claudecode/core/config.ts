// GENERATED FILE - do not edit; source: /core/config.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// config.json and agents.json: types, normalization (pure) and loading (through `$`).
// Search order: $OMH_CONFIG → <project>/.omh/config.json → ~/.config/oh-my-herdr/config.json →
// the plugin's skills/oh-my-herdr/assets/config.default.json.

import { BLOCKED_CHECK_URL, blockedCheckUrlProblem } from './blocked-check'
import type { Display, Engine } from './host'
import { mainCheckout } from './worktree'

/** The host whose subagent API a profile targets. */
export type ConfigHost = 'claudecode' | 'opencode'

let currentConfigHost: ConfigHost = 'claudecode'

export function setConfigHost(host: ConfigHost): void {
  currentConfigHost = host
}

export function configHost(): ConfigHost {
  return currentConfigHost
}

/**
 * A named agent + model. For an agent whose launch is `subagent`, `model` (an alias or id) and
 * `subagentType` (`general-purpose`, `Explore`, a plugin's agent) say what Claude Code starts; `args`
 * is unused there.
 */
export type Profile = { agent: string; family: string; args: string[]; quota?: string | null; model?: string; subagentType?: string }

/** Where the run's progress shows, as the `display` option says. */
export function displayOf(v: unknown): Display {
  return v === 'panel' || v === 'off' ? v : 'statusline'
}

export type DiagnoseRules = Partial<Record<string, string[]>>

export type AgentSpec = {
  name: string
  launch: 'herdr-kind' | 'command' | 'subagent'
  /** The host whose subagent API this launch uses; absent means claudecode for `launch: subagent`. */
  host?: ConfigHost
  /** Default child model for a subagent launch; a profile's `model` overrides it. */
  model?: string
  kind?: string
  command?: string[]
  detect_as?: string
  env?: Record<string, string>
  bin: string
  /** Extra launch arguments for every profile of this agent, before the profile's own (placeholders are expanded at spawn). */
  args?: string[]
  /** Read-only launch arguments for `/omh review`: they replace `args` and follow the profile's. Absent: the agent is never used for a review. */
  review_args?: string[]
  /** A preflight before a pane worker starts: `claude-json` checks ~/.claude.json for a trusted cwd, parent or main checkout. */
  trust?: 'claude-json'
  stall_seconds?: number
  diagnose?: DiagnoseRules
  /** Regexes on the last screen lines that say the agent sits at its prompt while its own background commands run. */
  background?: string[]
  /** How long such a worker may wait before the lead is asked to look (default 600). */
  background_seconds?: number
  /** Backends the agent can report status on; absent: not declared, assumed able. */
  reports?: Array<'herdr' | 'hc'>
  /** Per backend, the oldest version that reports status there. */
  min_version?: Partial<Record<'herdr' | 'hc', string>>
  /** Command whose output holds the agent's version. */
  version_cmd?: string[]
}

export type Category = { profiles: string[]; preamble: string | null; /** Overrides the top-level max_task_minutes when set. */ maxTaskMinutes?: number }

export type QuotaConfig = {
  enabled: boolean
  threshold: number
  cacheSeconds: number
  onUnknown: 'allow' | 'block'
  /**
   * Per provider: `enabled: false` skips its checks; `command` (a shell line) makes it a provider of
   * the user's own, read by running the command (core/quota.ts, parseCommandQuota).
   */
  providers: Record<string, { enabled?: boolean; command?: string }>
}

/** Where pane workers run: herdr panes, or herdr-core (`hc`) terminals; `auto` picks herdr inside herdr. */
export type BackendSetting = 'auto' | 'herdr' | 'hc'

export type HcConfig = {
  /** Let hc type notes about a worker into the lead (off: the mod's own wake-ups say it). */
  notify: boolean
  /**
   * Inside the Herdr app: `tab` puts workers in omh tabs of the lead's space (by herdr.space /
   * herdr.tab labels); `none` leaves them as sub-agents, in the agents list without a pane.
   */
  panes: 'tab' | 'none'
  /**
   * Arrange a worker tab of three or more as a grid, by editing that tab in the app's layout document.
   * Off: two panes a tab, side by side, which the app does by itself.
   */
  grid: boolean
}

export type BlockedCheckConfig = { enabled: boolean; url: string; model: string; falseAlarmBelow: number }

/** How `/omh approve` opens a worktree and starts the new lead. `directory` stays as written; expand it with expandHome. */
export type WorktreeConfig = {
  onApprove: boolean
  /** Where worktrees go, as `<directory>/<repo>/<run>`: absolute, `~`, or `~/...`. */
  directory: string
  /** Shell command run in a new worktree before its lead starts; null: none. */
  setup: string | null
  /** Program and arguments for the new lead; null: the host's default. */
  leadCommand: string[] | null
}

export type Config = {
  file: string
  dir: string
  /** Which host's subagent profiles this config may use. */
  host: ConfigHost
  backend: BackendSetting
  hc: HcConfig
  lead: string | null
  maxConcurrent: number
  /** Panes in one omh-workers tab before the next tab opens. */
  maxPanesPerTab: number
  /** Wake the lead when a task has been out longer than this (0: off). */
  maxTaskMinutes: number
  worktree: WorktreeConfig
  quota: QuotaConfig
  blockedCheck?: BlockedCheckConfig
  profiles: Record<string, Profile>
  categories: Record<string, Category>
  agents: Record<string, AgentSpec>
}

type Json = Record<string, unknown>

const asRecord = (v: unknown): Json => (v !== null && typeof v === 'object' && !Array.isArray(v) ? (v as Json) : {})
const asStrings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : typeof v === 'string' ? [v] : [])

export function normalizeCategory(raw: unknown): Category {
  if (typeof raw === 'string' || Array.isArray(raw)) return { profiles: asStrings(raw), preamble: null }
  const r = asRecord(raw)
  return {
    profiles: asStrings(r.profiles),
    preamble: typeof r.preamble === 'string' ? r.preamble : null,
    ...(typeof r.max_task_minutes === 'number' && { maxTaskMinutes: r.max_task_minutes }),
  }
}

/** The time limit of a task, in ms (0: off): the category's override, else the top-level setting. */
export function maxTaskMs(cfg: Config | null, category: string | null): number {
  if (cfg === null) return 0
  const minutes = (category !== null ? cfg.categories[category]?.maxTaskMinutes : undefined) ?? cfg.maxTaskMinutes
  return minutes > 0 ? Math.round(minutes * 60_000) : 0
}

export type ArgVars = { cwd: string; root: string; omh_dir: string; pr_worktree?: string; review_in?: string; review_out?: string }

const PLACEHOLDER = /\{(cwd|root|omh_dir|pr_worktree|review_in|review_out)\}/g

/**
 * Expand `{cwd}`, `{root}`, `{omh_dir}`, `{pr_worktree}`, `{review_in}` and `{review_out}` in launch args. When the
 * arg holds a JSON value (`{...}`, `[...]`, or `--flag={...}`) that still parses with JSON-escaped
 * values, those are used, so a path with a quote or backslash cannot break it; anything else (a bare
 * `{omh_dir}`, a plain path) gets the raw value. Unknown or unset placeholders are left alone. Pure.
 */
export function expandArgs(args: readonly string[], vars: ArgVars): string[] {
  return args.map(arg => {
    const raw = arg.replace(PLACEHOLDER, (match, name: keyof ArgVars) => vars[name] ?? match)
    if (raw === arg) return arg
    const escaped = arg.replace(PLACEHOLDER, (match, name: keyof ArgVars) => {
      const val = vars[name]
      return val === undefined ? match : JSON.stringify(val).slice(1, -1)
    })
    const start = escaped.search(/[{[]/)
    if (start < 0 || escaped === raw) return raw
    try {
      JSON.parse(escaped.slice(start))
      return escaped
    } catch {
      return raw
    }
  })
}

/** Whether ~/.claude.json has accepted folder trust for `cwd` or one of its parents. Pure. */
export function claudeTrusted(raw: unknown, cwd: string): boolean {
  const projects = asRecord(asRecord(raw).projects)
  let dir = cwd.replace(/\/+$/, '') || '/'
  for (;;) {
    if (asRecord(projects[dir]).hasTrustDialogAccepted === true) return true
    if (dir === '/') return false
    const i = dir.lastIndexOf('/')
    dir = i <= 0 ? '/' : dir.slice(0, i)
  }
}

/** What to tell the user when claude would stop at its folder-trust dialog; `root` is the folder to trust. */
export function claudeTrustMessage(root: string, file = '~/.claude.json'): string {
  const clean = root.replace(/\/+$/, '') || '/'
  return (
    `claude has not trusted ${clean} (per ${file}), so it would stop at its trust dialog. ` +
    `Run once \`cd ${clean} && claude\`, choose "Yes, I trust this folder", and exit. Trusting a repo's main checkout covers all its worktrees. ` +
    `If this check is wrong for your setup, turn it off with "agents": {"claude": {"trust": null}} in config.json.`
  )
}

/**
 * The preflight for `trust: 'claude-json'`: a message when the cwd is untrusted, else null. It reads
 * the file claude itself reads ($CLAUDE_CONFIG_DIR/.claude.json, else ~/.claude.json) and compares the
 * physical path claude records. A linked worktree is trusted when its repo's main checkout is; claude
 * may still ask in a repo only an ancestor of which is trusted, which is left to its dialog. Anything it cannot be sure of (no file, bad JSON, no absolute path)
 * skips the check: a false refusal is worse than the startup timeout it replaces.
 */
export async function claudeTrustProblem($: Engine, cwd: string, agentEnv: Record<string, string> = {}): Promise<string | null> {
  const dir = agentEnv.CLAUDE_CONFIG_DIR || (await $.env.get('CLAUDE_CONFIG_DIR')) || (await $.env.get('HOME')) || ''
  if (dir === '') return null
  const file = `${dir.replace(/\/+$/, '')}/.claude.json`
  let json: unknown
  try {
    json = JSON.parse(await $.fs.read(file))
  } catch {
    return null
  }
  if (!cwd.startsWith('/')) return null // relative to what the pane resolves it against: unknown here
  const real = await $.process.run(['realpath', '--', cwd], { timeoutMs: 5_000 }).catch(() => null)
  const path = real && real.exitCode === 0 && real.stdout.trim() !== '' ? real.stdout.trim() : cwd
  if (claudeTrusted(json, path) || claudeTrusted(json, cwd)) return null
  const main = await mainCheckout($, path)
  if (claudeTrusted(json, main)) return null
  return claudeTrustMessage(main, file)
}

export function normalizeAgent(name: string, raw: unknown): AgentSpec {
  const r = asRecord(raw)
  const launch = r.launch === 'command' ? 'command' : r.launch === 'subagent' ? 'subagent' : 'herdr-kind'
  const command = asStrings(r.command)
  const kind = typeof r.kind === 'string' ? r.kind : undefined
  const host = r.host === 'opencode' ? 'opencode' : r.host === 'claudecode' ? 'claudecode' : undefined
  return {
    name,
    launch,
    ...(host !== undefined && { host }),
    ...(typeof r.model === 'string' && { model: r.model }),
    ...(kind !== undefined && { kind }),
    ...(command.length > 0 && { command }),
    ...(typeof r.detect_as === 'string' && { detect_as: r.detect_as }),
    ...(r.env !== undefined && { env: asRecord(r.env) as Record<string, string> }),
    bin: typeof r.bin === 'string' ? r.bin : (command[0] ?? kind ?? name),
    ...(asStrings(r.args).length > 0 && { args: asStrings(r.args) }),
    ...(asStrings(r.review_args).length > 0 && { review_args: asStrings(r.review_args) }),
    ...(r.trust === 'claude-json' && { trust: 'claude-json' as const }), // null in config.json turns it off
    ...(typeof r.stall_seconds === 'number' && { stall_seconds: r.stall_seconds }),
    ...(Array.isArray(r.background) && { background: r.background.filter((x): x is string => typeof x === 'string') }),
    ...(typeof r.background_seconds === 'number' && { background_seconds: r.background_seconds }),
    ...(r.diagnose !== undefined && { diagnose: asRecord(r.diagnose) as DiagnoseRules }),
    ...(Array.isArray(r.reports) && { reports: r.reports.filter((b): b is 'herdr' | 'hc' => b === 'herdr' || b === 'hc') }),
    ...(minVersions(r.min_version) !== undefined && { min_version: minVersions(r.min_version)! }),
    ...(asStrings(r.version_cmd).length > 0 && { version_cmd: asStrings(r.version_cmd) }),
  }
}

function minVersions(raw: unknown): AgentSpec['min_version'] | undefined {
  const r = asRecord(raw)
  const out: NonNullable<AgentSpec['min_version']> = {}
  for (const b of ['herdr', 'hc'] as const) if (typeof r[b] === 'string' && r[b] !== '') out[b] = r[b] as string
  return Object.keys(out).length > 0 ? out : undefined
}

/** `"name": "<command>"` is short for `{ "command": "<command>" }`. */
function normalizeProviders(raw: unknown): QuotaConfig['providers'] {
  const out: QuotaConfig['providers'] = {}
  for (const [name, v] of Object.entries(asRecord(raw))) {
    if (typeof v === 'string') {
      if (v.trim()) out[name] = { command: v.trim() }
      continue
    }
    const r = asRecord(v)
    out[name] = {
      ...(typeof r.enabled === 'boolean' && { enabled: r.enabled }),
      ...(typeof r.command === 'string' && r.command.trim() !== '' && { command: r.command.trim() }),
    }
  }
  return out
}

const WORKTREE_DIR_DEFAULT = '~/.herdr/worktrees'

const valueKind = (v: unknown): string => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v)

function worktreeDirectoryOk(dir: string): boolean {
  return dir === '~' || dir.startsWith('~/') || dir.startsWith('/')
}

/** Parse `worktree`, falling back to defaults. Bad values are returned as problems for configProblems. */
function normalizeWorktree(raw: unknown): { config: WorktreeConfig; problems: string[] } {
  const config: WorktreeConfig = { onApprove: true, directory: WORKTREE_DIR_DEFAULT, setup: null, leadCommand: null }
  if (raw === undefined) return { config, problems: [] }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    return { config, problems: [`worktree must be an object (got ${valueKind(raw)})`] }
  }
  const w = raw as Json
  const problems: string[] = []
  if (w.on_approve !== undefined) {
    if (typeof w.on_approve === 'boolean') config.onApprove = w.on_approve
    else problems.push(`worktree.on_approve must be true or false (got ${valueKind(w.on_approve)})`)
  }
  if (w.directory !== undefined) {
    if (typeof w.directory !== 'string') {
      problems.push(`worktree.directory must be a string path (got ${valueKind(w.directory)}); using ${WORKTREE_DIR_DEFAULT}`)
    } else if (!worktreeDirectoryOk(w.directory)) {
      problems.push(`worktree.directory must be absolute or start with ~/ (got '${w.directory}'); using ${WORKTREE_DIR_DEFAULT}`)
    } else {
      config.directory = w.directory
    }
  }
  if (w.setup !== undefined && w.setup !== null) {
    if (typeof w.setup === 'string') config.setup = w.setup
    else problems.push(`worktree.setup must be a string or null (got ${valueKind(w.setup)})`)
  }
  if (w.lead_command !== undefined && w.lead_command !== null) {
    const lc = w.lead_command
    if (Array.isArray(lc) && lc.length > 0 && lc.every(x => typeof x === 'string' && x !== '')) config.leadCommand = [...lc]
    else problems.push(`worktree.lead_command must be a non-empty array of strings (got ${valueKind(lc)})`)
  }
  return { config, problems }
}

/** Worktree problems whose bad values fell back to defaults; configProblems reads them by Config identity. */
const worktreeProblems = new WeakMap<Config, string[]>()

/**
 * Expand a leading `~` in a worktree directory to `home` and drop trailing slashes. Config keeps
 * `directory` as written; callers expand it before using the path. Pure.
 */
export function expandHome(directory: string, home: string): string {
  const strip = (p: string) => p.replace(/\/+$/, '') || '/'
  if (directory !== '~' && !directory.startsWith('~/')) return strip(directory)
  const rest = directory.slice(1).replace(/^\/+/, '')
  if (rest === '') return strip(home)
  const base = strip(home)
  return base === '/' ? strip(`/${rest}`) : strip(`${base}/${rest}`)
}

export function normalizeConfig(file: string, raw: unknown, builtinAgents: unknown, host: ConfigHost = currentConfigHost): Config {
  const r = asRecord(raw)
  const q = asRecord(r.quota)
  const h = asRecord(r.hc)
  const bc = asRecord(r.blocked_check)
  const agents: Record<string, AgentSpec> = {}
  for (const [name, a] of Object.entries(asRecord(builtinAgents))) if (!name.startsWith('_')) agents[name] = normalizeAgent(name, a)
  for (const [name, a] of Object.entries(asRecord(r.agents))) {
    agents[name] = normalizeAgent(name, { ...asRecord(builtinAgents)[name] as Json, ...asRecord(a) })
  }
  const profiles: Record<string, Profile> = {}
  for (const [name, p] of Object.entries(asRecord(r.profiles))) {
    const pr = asRecord(p)
    const agent = typeof pr.agent === 'string' ? pr.agent : typeof pr.kind === 'string' ? pr.kind : ''
    const spec = agents[agent]
    const sub = spec?.launch === 'subagent'
    const model = typeof pr.model === 'string' ? pr.model : sub ? spec.model : undefined
    const subagentType = typeof pr.subagent_type === 'string' ? pr.subagent_type : sub ? (spec.kind ?? 'general-purpose') : undefined
    profiles[name] = {
      agent,
      family: typeof pr.family === 'string' ? pr.family : 'unknown',
      args: asStrings(pr.args),
      ...('quota' in pr && { quota: typeof pr.quota === 'string' ? pr.quota : null }),
      ...(model !== undefined && { model }),
      ...(subagentType !== undefined && { subagentType }),
    }
  }
  const categories: Record<string, Category> = {}
  for (const [name, c] of Object.entries(asRecord(r.categories))) {
    const category = normalizeCategory(c)
    category.profiles = category.profiles.filter(p => {
      const profile = profiles[p]
      const spec = profile && agents[profile.agent]
      return !(spec?.launch === 'subagent' && (spec.host ?? 'claudecode') !== host)
    })
    categories[name] = category
  }
  const worktree = normalizeWorktree(r.worktree)
  const cfg: Config = {
    file,
    dir: file.slice(0, file.lastIndexOf('/')),
    host,
    backend: r.backend === 'herdr' || r.backend === 'hc' ? r.backend : 'auto',
    hc: { notify: h.notify === true, panes: h.panes === 'none' ? 'none' : 'tab', grid: h.grid !== false },
    lead: typeof r.lead === 'string' ? r.lead : null,
    maxConcurrent: typeof r.max_concurrent === 'number' ? r.max_concurrent : 0,
    maxPanesPerTab: typeof r.max_panes_per_tab === 'number' && r.max_panes_per_tab >= 1 ? Math.floor(r.max_panes_per_tab) : 4,
    maxTaskMinutes: typeof r.max_task_minutes === 'number' ? r.max_task_minutes : 0,
    worktree: worktree.config,
    quota: {
      enabled: q.enabled !== false,
      threshold: typeof q.threshold === 'number' ? q.threshold : 95,
      cacheSeconds: typeof q.cache_seconds === 'number' ? q.cache_seconds : 120,
      onUnknown: q.on_unknown === 'block' ? 'block' : 'allow',
      providers: normalizeProviders(q.providers),
    },
    blockedCheck: {
      enabled: bc.enabled === true,
      url: bc.url === undefined ? BLOCKED_CHECK_URL : (bc.url as string),
      model: typeof bc.model === 'string' && bc.model.trim() !== '' ? bc.model : 'jev-latest',
      falseAlarmBelow: bc.false_alarm_below === undefined ? 0.1 : (bc.false_alarm_below as number),
    },
    profiles,
    categories,
    agents,
  }
  if (worktree.problems.length > 0) worktreeProblems.set(cfg, worktree.problems)
  return cfg
}

/** A subagent the config routes some category to: its type and model (undefined: the lead's). */
export type SubagentKind = { type: string; model: string | undefined }

/** Every subagent kind the categories route to, in config order, each once. Pure. */
export function routedSubagents(cfg: Config): SubagentKind[] {
  const out: SubagentKind[] = []
  for (const c of Object.values(cfg.categories)) {
    for (const name of c.profiles) {
      if (!isSubagentProfile(cfg, name)) continue
      const p = cfg.profiles[name]!
      const k = { type: p.subagentType ?? 'general-purpose', model: p.model }
      if (!out.some(o => o.type === k.type && o.model === k.model)) out.push(k)
    }
  }
  return out
}

export const kindText = (k: SubagentKind): string => `${k.type} · ${k.model ?? "the lead's model"}`

/**
 * The lead's own Agent tool call, held to the subagents the config routes to. Pure. With none, the
 * user chose external agents only: refused, with scouts named instead. A type the config does not
 * route to is refused; a model it does not list for that type becomes its first listed one.
 */
export function agentCallRule(cfg: Config, input: { subagent_type?: unknown; model?: unknown }): { deny: string } | { model: string | undefined } | null {
  const kinds = routedSubagents(cfg)
  if (kinds.length === 0) {
    return {
      deny: `oh-my-herdr: the config (${cfg.file}) routes no category to a subagent, only to external agents, so the lead starts no subagents. Explore with omh_dispatch scouts instead (task id \`scout-<name>\`, intent explore or research), or read it yourself. To allow subagents, add a subagent profile to a category.`,
    }
  }
  const type = typeof input.subagent_type === 'string' && input.subagent_type !== '' ? input.subagent_type : 'general-purpose'
  const models = kinds.filter(k => k.type === type).map(k => k.model)
  if (models.length === 0) {
    return { deny: `oh-my-herdr: subagent_type '${type}' is not one the config (${cfg.file}) routes to. Allowed: ${kinds.map(kindText).join('; ')}. Use one of those, or an omh_dispatch scout.` }
  }
  const asked = typeof input.model === 'string' && input.model !== '' ? input.model : undefined
  if (models.includes(asked)) return null
  return { model: models[0] }
}

/** Whether a profile runs as a subagent of this host rather than in a herdr pane. */
export function isSubagentProfile(cfg: Config, profile: string): boolean {
  const p = cfg.profiles[profile]
  const spec = p && cfg.agents[p.agent]
  return spec?.launch === 'subagent' && (spec.host ?? 'claudecode') === cfg.host
}

/** Problems that make a config unusable or a category misroute; empty when fine. */
export function configProblems(cfg: Config): string[] {
  const out: string[] = []
  if (cfg.maxTaskMinutes < 0) out.push(`max_task_minutes is negative (${cfg.maxTaskMinutes}); 0 turns the time gate off`)
  for (const [name, p] of Object.entries(cfg.profiles)) {
    if (!p.agent) out.push(`profile '${name}' has no "agent"`)
    else if (!cfg.agents[p.agent]) out.push(`profile '${name}' uses unknown agent '${p.agent}'`)
  }
  for (const [name, c] of Object.entries(cfg.categories)) {
    if (c.profiles.length === 0) out.push(`category '${name}' lists no profiles`)
    for (const p of c.profiles) if (!cfg.profiles[p]) out.push(`category '${name}' lists undefined profile '${p}'`)
    if (c.maxTaskMinutes !== undefined && c.maxTaskMinutes < 0) out.push(`category '${name}' has a negative max_task_minutes (${c.maxTaskMinutes}); 0 turns it off`)
  }
  if (cfg.lead !== null && !cfg.profiles[cfg.lead]) out.push(`lead profile '${cfg.lead}' is not defined`)
  const known = new Set(['claude', 'opencode-go', ...Object.keys(cfg.quota.providers).filter(n => cfg.quota.providers[n]!.command !== undefined)])
  for (const [name, p] of Object.entries(cfg.profiles)) {
    if (typeof p.quota === 'string' && !known.has(p.quota)) out.push(`profile '${name}' bills quota '${p.quota}', which is neither built in nor given a "command" under quota.providers`)
  }
  for (const [name, a] of Object.entries(cfg.agents)) {
    const raw = a as { reports?: unknown[] }
    if (raw.reports !== undefined && raw.reports.length === 0) out.push(`agent '${name}' has an empty "reports" list`)
    for (const [b, v] of Object.entries(a.min_version ?? {})) {
      if (versionParts(v).length === 0) out.push(`agent '${name}' has min_version.${b} '${v}', which is not a version`)
      else if (a.reports && !a.reports.includes(b as 'herdr' | 'hc')) out.push(`agent '${name}' has min_version.${b} but does not list '${b}' in "reports"`)
    }
  }
  if (cfg.blockedCheck?.enabled === true) {
    const urlProblem = blockedCheckUrlProblem(cfg.blockedCheck.url)
    if (urlProblem !== null) out.push(`blocked_check.url ${urlProblem}`)
    const threshold = cfg.blockedCheck.falseAlarmBelow
    if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0 || threshold > 1) {
      out.push(`blocked_check.false_alarm_below must be a number between 0 and 1 (got ${String(threshold)})`)
    }
  }
  out.push(...(worktreeProblems.get(cfg) ?? []))
  return out
}

/** The numeric parts of a version: `2026.11.21-2` → [2026, 11, 21, 2]. */
function versionParts(v: string): number[] {
  return (v.match(/\d+/g) ?? []).map(Number)
}

/** Negative when a is older than b, by numeric parts (missing parts count as 0). */
export function compareVersions(a: string, b: string): number {
  const x = versionParts(a)
  const y = versionParts(b)
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0)
    if (d !== 0) return d
  }
  return 0
}

/**
 * Warnings for each agent a profile uses that can't report status on `backend`, or whose version
 * (from `versions`, null: unknown) is older than its `min_version` there. Pure.
 */
export function statusReportProblems(cfg: Config, backend: 'herdr' | 'hc', versions: Record<string, string | null>): string[] {
  const out: string[] = []
  const agents = [...new Set(Object.values(cfg.profiles).map(p => p.agent))]
  for (const name of agents) {
    const a = cfg.agents[name]
    if (!a) continue
    if (a.reports && !a.reports.includes(backend)) {
      out.push(`agent '${name}' cannot report status on the ${backend} backend (it reports on: ${a.reports.join(', ') || 'none'})`)
      continue
    }
    const min = a.min_version?.[backend]
    const have = versions[name]
    if (min !== undefined && typeof have === 'string' && compareVersions(have, min) < 0) {
      out.push(`agent '${name}' ${have} is older than ${min}, the first version that reports status on the ${backend} backend; workers will time out at startup`)
    }
  }
  return out
}

export async function configCandidates($: Engine, omhDir: string): Promise<string[]> {
  const home = (await $.env.get('HOME')) ?? ''
  const xdg = (await $.env.get('XDG_CONFIG_HOME')) ?? `${home}/.config`
  const explicit = await $.env.get('OMH_CONFIG')
  return [
    ...(explicit ? [explicit] : []),
    `${omhDir}/config.json`,
    `${xdg}/oh-my-herdr/config.json`,
    `${$.plugin.root}/skills/oh-my-herdr/assets/config.default.json`,
  ]
}

export async function loadConfig($: Engine, omhDir: string, host: ConfigHost = currentConfigHost): Promise<Config> {
  const builtin = JSON.parse(await $.fs.read(`${$.plugin.root}/skills/oh-my-herdr/assets/agents.json`)) as unknown
  for (const file of await configCandidates($, omhDir)) {
    if (!(await $.fs.exists(file))) continue
    let raw: unknown
    try {
      raw = JSON.parse(await $.fs.read(file))
    } catch (err) {
      throw new Error(`invalid JSON in ${file}: ${(err as Error).message}`)
    }
    return normalizeConfig(file, raw, builtin, host)
  }
  throw new Error('no config.json found')
}
