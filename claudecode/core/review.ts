// GENERATED FILE - do not edit; source: /core/review.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// Deterministic half of `/omh review`: git diff parsing, `.omh/review.md` path classification,
// reviewer JSON validation, async `file:line` verification, and one-page brief rendering. Pure
// (with an injected FileReader for line checks); imports no host SDK.

import { table } from './md'

// ------------------------------------------------------------------ limits and built-in checks

export const BRIEF_MAX_LINES = 60
export const BRIEF_MAX_CHARS = 3600
export const STAGE1_MAX_DECISIONS = 5
export const STAGE2_MAX_DECISIONS = 3
export const MAX_REVIEWER_JSON_CHARS = 256 * 1024
const MAX_JSON_SCANS = 50
export const MAX_RULES_CHARS = 64 * 1024
export const MAX_INLINE_CHARS = 240
export const MAX_RAW_LINE_CHARS = 160

export type RiskLevel = 'low' | 'medium' | 'high'

const RISK_RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 }

export type ReviewCheckDef = {
  name: string
  description: string
}

export const BUILTIN_CHECKS: readonly ReviewCheckDef[] = [
  {
    name: 'test-authenticity',
    description: 'Verify tests exercise real behaviour rather than mocking away the logic under test or asserting tautologies.',
  },
  {
    name: 'architectural-consistency',
    description: 'Verify changes fit existing module boundaries, conventions, and error-handling patterns.',
  },
  {
    name: 'security',
    description: 'Check auth/authz, injection, path traversal, secrets handling, and untrusted input boundaries.',
  },
  {
    name: 'irreversible-operations',
    description: 'Check destructive writes, schema migrations, deletions, and rollout/rollback safety.',
  },
]

const BUILTIN_CHECK_NAMES: readonly string[] = BUILTIN_CHECKS.map(c => c.name)
const BUILTIN_CHECK_MAP: ReadonlyMap<string, string> = new Map(BUILTIN_CHECKS.map(c => [c.name, c.description]))

// ------------------------------------------------------------------ git diff parsers

export type LineRange = { start: number; end: number }

export type DiffFileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied' | 'typechange' | 'unknown'

export type GitNameStatusEntry = {
  status: DiffFileStatus
  path: string
  oldPath?: string
}

export type GitNumstatEntry = {
  path: string
  oldPath?: string
  binary: boolean
  additions: number
  deletions: number
}

export type GitDiffHunkFile = {
  path: string
  oldPath?: string
  binary: boolean
  deleted: boolean
  added: boolean
  addedRanges: LineRange[]
  deletedRanges: LineRange[]
}

export type DiffFile = {
  path: string
  oldPath?: string
  status: DiffFileStatus
  binary: boolean
  deleted: boolean
  additions: number
  deletions: number
  /** 1-based inclusive line ranges added/modified in PR head. */
  addedRanges: LineRange[]
  /** 1-based inclusive line ranges removed/modified in base. */
  deletedRanges: LineRange[]
}

function statusFromCode(code: string): DiffFileStatus {
  const ch = code.charAt(0).toUpperCase()
  switch (ch) {
    case 'A': return 'added'
    case 'M': return 'modified'
    case 'D': return 'deleted'
    case 'R': return 'renamed'
    case 'C': return 'copied'
    case 'T': return 'typechange'
    default: return 'unknown'
  }
}

/**
 * Unquote a git C-quoted path (e.g. `"dir/\"quoted\" \344\270\255.ts"`).
 * Plain unquoted paths are returned as-is.
 */
export function unquoteGitPath(raw: string): string {
  if (raw.length < 2 || raw[0] !== '"' || raw[raw.length - 1] !== '"') return raw
  const byte = (n: number): string => `%${(n & 0xff).toString(16).padStart(2, '0')}`
  const escapes: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13 }
  try {
    // Percent-encode every byte, then decode once, so octal escapes join up into UTF-8 characters.
    const encoded = raw.slice(1, -1).replace(/\\([0-7]{1,3}|[^])|[^\\]+/g, (text, esc: string | undefined) => {
      if (esc === undefined) return encodeURIComponent(text)
      if (/^[0-7]/.test(esc)) return byte(parseInt(esc, 8))
      const code = escapes[esc]
      return code === undefined ? encodeURIComponent(esc) : byte(code)
    })
    return decodeURIComponent(encoded)
  } catch {
    return raw // Not UTF-8: keep git's quoted form, which is still unambiguous.
  }
}

/**
 * Parse output of:
 *   `git diff --name-status -z -M <base>..<head>`
 *
 * NUL-delimited so spaces, quotes, newlines and non-ASCII paths are preserved verbatim.
 */
export function parseGitNameStatus(stdout: string): GitNameStatusEntry[] {
  if (!stdout) return []
  const tokens = stdout.split('\0')
  const out: GitNameStatusEntry[] = []
  let i = 0
  while (i < tokens.length) {
    const statusRaw = tokens[i++]!
    if (statusRaw === '') continue
    const status = statusFromCode(statusRaw)
    if (status === 'renamed' || status === 'copied') {
      const oldPath = tokens[i++]
      const newPath = tokens[i++]
      if (oldPath !== undefined && newPath !== undefined) {
        out.push({ status, path: newPath, oldPath })
      }
    } else {
      const path = tokens[i++]
      if (path !== undefined) {
        out.push({ status, path })
      }
    }
  }
  return out
}

/**
 * Parse output of:
 *   `git diff --numstat -z -M <base>..<head>`
 *
 * For renames/copies, git emits `<add>\t<del>\t\0<oldPath>\0<newPath>\0`.
 */
export function parseGitNumstat(stdout: string): GitNumstatEntry[] {
  if (!stdout) return []
  const tokens = stdout.split('\0')
  const out: GitNumstatEntry[] = []
  let i = 0
  while (i < tokens.length) {
    const rec = tokens[i++]!
    if (rec === '') continue
    const firstTab = rec.indexOf('\t')
    const secondTab = firstTab >= 0 ? rec.indexOf('\t', firstTab + 1) : -1
    if (firstTab < 0 || secondTab < 0) continue
    const addStr = rec.slice(0, firstTab)
    const delStr = rec.slice(firstTab + 1, secondTab)
    const rest = rec.slice(secondTab + 1)
    const binary = addStr === '-' && delStr === '-'
    const additions = binary ? 0 : Math.max(0, parseInt(addStr, 10) || 0)
    const deletions = binary ? 0 : Math.max(0, parseInt(delStr, 10) || 0)
    if (rest === '') {
      const oldPath = tokens[i++]
      const newPath = tokens[i++]
      if (oldPath !== undefined && newPath !== undefined) {
        out.push({ path: newPath, oldPath, binary, additions, deletions })
      }
    } else {
      out.push({ path: rest, binary, additions, deletions })
    }
  }
  return out
}

function stripDiffPrefix(raw: string, prefix: 'a/' | 'b/'): string {
  // Git appends a trailing tab to `---`/`+++` paths containing spaces in some versions.
  const cleaned = unquoteGitPath(raw.replace(/\t$/, ''))
  return cleaned.startsWith(prefix) ? cleaned.slice(2) : cleaned
}

function parseDiffHeaderPaths(line: string): { aPath: string; bPath: string } | null {
  const rest = line.slice('diff --git '.length)
  // Quoted form: "a/..." "b/..."
  if (rest.startsWith('"')) {
    let i = 1
    while (i < rest.length) {
      if (rest[i] === '\\') { i += 2; continue }
      if (rest[i] === '"') { i++; break }
      i++
    }
    const aRaw = rest.slice(0, i)
    const bRaw = rest.slice(i).trimStart()
    return { aPath: stripDiffPrefix(aRaw, 'a/'), bPath: stripDiffPrefix(bRaw, 'b/') }
  }
  // Unquoted form: a/<path> b/<path> (handle spaces by splitting on ` b/` when unique or matching halves)
  const sep = ' b/'
  const idxs: number[] = []
  let pos = rest.indexOf(sep)
  while (pos >= 0) {
    idxs.push(pos)
    pos = rest.indexOf(sep, pos + 1)
  }
  if (idxs.length === 0 || !rest.startsWith('a/')) return null
  if (idxs.length === 1) {
    const k = idxs[0]!
    return { aPath: rest.slice(2, k), bPath: rest.slice(k + 3) }
  }
  // Prefer the split where both sides match (non-rename with ` b/` inside path).
  for (const k of idxs) {
    const a = rest.slice(2, k)
    const b = rest.slice(k + 3)
    if (a === b) return { aPath: a, bPath: b }
  }
  const k = idxs[idxs.length - 1]!
  return { aPath: rest.slice(2, k), bPath: rest.slice(k + 3) }
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/

/**
 * Parse output of:
 *   `git -c core.quotePath=false diff --unified=0 --no-color --no-ext-diff -M <base>..<head>`
 *
 * Also handles C-quoted paths if `core.quotePath` was not disabled.
 */
export function parseGitUnifiedDiff(stdout: string): GitDiffHunkFile[] {
  if (!stdout) return []
  const lines = stdout.replace(/\r\n/g, '\n').split('\n')
  const files: GitDiffHunkFile[] = []
  let cur: GitDiffHunkFile | null = null
  let aPath = ''
  let bPath = ''
  // Lines left in the current hunk: its content can look like a header (a removed `-- x` reads `--- x`).
  let oldLeft = 0
  let newLeft = 0

  const flush = () => {
    if (!cur) return
    if (!cur.path) cur.path = cur.deleted ? aPath : bPath || aPath
    files.push(cur)
    cur = null
  }

  for (const line of lines) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith('-')) oldLeft--
      else if (line.startsWith('+')) newLeft--
      else if (line.startsWith(' ')) {
        oldLeft--
        newLeft--
      }
      continue
    }
    if (line.startsWith('diff --git ')) {
      flush()
      const parsed = parseDiffHeaderPaths(line)
      aPath = parsed?.aPath ?? ''
      bPath = parsed?.bPath ?? ''
      cur = {
        path: bPath || aPath,
        binary: false,
        deleted: false,
        added: false,
        addedRanges: [],
        deletedRanges: [],
      }
      continue
    }
    if (!cur) continue

    if (line.startsWith('rename from ')) {
      cur.oldPath = unquoteGitPath(line.slice('rename from '.length))
      aPath = cur.oldPath
    } else if (line.startsWith('rename to ')) {
      cur.path = unquoteGitPath(line.slice('rename to '.length))
      bPath = cur.path
    } else if (line.startsWith('copy from ')) {
      cur.oldPath = unquoteGitPath(line.slice('copy from '.length))
      aPath = cur.oldPath
    } else if (line.startsWith('copy to ')) {
      cur.path = unquoteGitPath(line.slice('copy to '.length))
      bPath = cur.path
    } else if (line.startsWith('deleted file mode ')) {
      cur.deleted = true
    } else if (line.startsWith('new file mode ')) {
      cur.added = true
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      cur.binary = true
    } else if (line.startsWith('--- ')) {
      const raw = line.slice(4)
      if (raw === '/dev/null') cur.added = true
      else aPath = stripDiffPrefix(raw, 'a/')
    } else if (line.startsWith('+++ ')) {
      const raw = line.slice(4)
      if (raw === '/dev/null') {
        cur.deleted = true
        cur.path = aPath
      } else {
        bPath = stripDiffPrefix(raw, 'b/')
        cur.path = bPath
      }
    } else if (line.startsWith('@@ ')) {
      const m = HUNK_HEADER.exec(line)
      if (m) {
        const oldStart = parseInt(m[1]!, 10)
        const oldCount = m[2] !== undefined ? parseInt(m[2], 10) : 1
        const newStart = parseInt(m[3]!, 10)
        const newCount = m[4] !== undefined ? parseInt(m[4], 10) : 1
        oldLeft = oldCount
        newLeft = newCount
        if (oldCount > 0) cur.deletedRanges.push({ start: oldStart, end: oldStart + oldCount - 1 })
        if (newCount > 0) cur.addedRanges.push({ start: newStart, end: newStart + newCount - 1 })
      }
    }
  }
  flush()
  return files
}

/** Merge outputs of name-status, numstat, and unified diff into normalized DiffFile records. */
export function mergeDiffFiles(parts: {
  nameStatus?: readonly GitNameStatusEntry[]
  numstat?: readonly GitNumstatEntry[]
  hunks?: readonly GitDiffHunkFile[]
}): DiffFile[] {
  const byPath = new Map<string, DiffFile>()
  const ensure = (path: string): DiffFile => {
    let f = byPath.get(path)
    if (!f) {
      f = {
        path,
        status: 'modified',
        binary: false,
        deleted: false,
        additions: 0,
        deletions: 0,
        addedRanges: [],
        deletedRanges: [],
      }
      byPath.set(path, f)
    }
    return f
  }

  for (const ns of parts.nameStatus ?? []) {
    const f = ensure(ns.path)
    f.status = ns.status
    f.deleted = ns.status === 'deleted'
    if (ns.oldPath !== undefined) f.oldPath = ns.oldPath
  }
  for (const num of parts.numstat ?? []) {
    const f = ensure(num.path)
    f.binary = f.binary || num.binary
    f.additions = num.additions
    f.deletions = num.deletions
    if (num.oldPath !== undefined && f.oldPath === undefined) f.oldPath = num.oldPath
  }
  for (const h of parts.hunks ?? []) {
    const f = ensure(h.path)
    f.binary = f.binary || h.binary
    if (h.deleted) {
      f.deleted = true
      if (f.status === 'modified') f.status = 'deleted'
    } else if (h.added && f.status === 'modified') {
      f.status = 'added'
    }
    if (h.oldPath !== undefined && f.oldPath === undefined) {
      f.oldPath = h.oldPath
      if (f.status === 'modified') f.status = 'renamed'
    }
    f.addedRanges = [...h.addedRanges]
    f.deletedRanges = [...h.deletedRanges]
  }
  return [...byPath.values()]
}

// ------------------------------------------------------------------ safe glob matching & .omh/review.md

const MAX_GLOB_LENGTH = 256
const MAX_GLOB_WILDCARDS = 16

function normalizeRepoPath(p: string): string {
  return p.trim().replace(/^\.\//, '').replace(/\/{2,}/g, '/').replace(/\/+$/, '')
}

/** Match one path segment against a pattern segment supporting `*` and `?` in O(N*M) without regex. */
function matchSegment(pattern: string, segment: string): boolean {
  let pi = 0
  let si = 0
  let starPi = -1
  let starSi = -1
  while (si < segment.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === segment[si])) {
      pi++
      si++
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starPi = pi++
      starSi = si
    } else if (starPi !== -1) {
      pi = starPi + 1
      si = ++starSi
    } else {
      return false
    }
  }
  while (pi < pattern.length && pattern[pi] === '*') pi++
  return pi === pattern.length
}

/**
 * Match a repo-relative path against a glob pattern (`*`, `?`, `**`).
 * Iterative two-pointer matching over path segments guarantees polynomial time (no ReDoS).
 */
export function matchGlob(pattern: string, filePath: string): boolean {
  const pat = normalizeRepoPath(pattern)
  const path = normalizeRepoPath(filePath)
  if (!pat || !path) return false
  if (pat.length > MAX_GLOB_LENGTH) return false
  const pSegs = pat.split('/')
  const sSegs = path.split('/')
  let pi = 0
  let si = 0
  let starPi = -1
  let starSi = -1
  while (si < sSegs.length) {
    if (pi < pSegs.length && pSegs[pi] === '**') {
      starPi = pi++
      starSi = si
    } else if (pi < pSegs.length && matchSegment(pSegs[pi]!, sSegs[si]!)) {
      pi++
      si++
    } else if (starPi !== -1) {
      pi = starPi + 1
      si = ++starSi
    } else {
      return false
    }
  }
  while (pi < pSegs.length && pSegs[pi] === '**') pi++
  return pi === pSegs.length
}

export type PathRule = {
  pattern: string
  risk: RiskLevel
  checks: string[]
}

export type ReviewRules = {
  rules: PathRule[]
  checks: Record<string, string>
}

export type ParsedRules = {
  rules: ReviewRules
  warnings: string[]
}

function parseRisk(raw: string): RiskLevel | null {
  const v = raw.trim().toLowerCase()
  if (v === 'low' || v === 'medium' || v === 'high') return v
  return null
}

function stripBackticks(s: string): string {
  const t = s.trim()
  if (t.length >= 2 && t.startsWith('`') && t.endsWith('`')) return t.slice(1, -1).trim()
  return t
}

function validateGlobPattern(pattern: string): string | null {
  const p = normalizeRepoPath(pattern)
  if (!p) return 'empty glob pattern'
  if (p.length > MAX_GLOB_LENGTH) return `glob pattern exceeds ${MAX_GLOB_LENGTH} characters`
  const stars = (p.match(/\*/g) ?? []).length
  if (stars > MAX_GLOB_WILDCARDS) return `glob pattern has too many wildcards (${stars} > ${MAX_GLOB_WILDCARDS})`
  if (p.startsWith('/') || p.split('/').includes('..')) return 'glob pattern must be repo-relative without ".."'
  return null
}

function parseCheckList(raw: string): string[] {
  const cleaned = raw.trim()
  if (!cleaned || cleaned === '-' || cleaned.toLowerCase() === 'none') return []
  return cleaned
    .split(/[,;]/)
    .map(s => stripBackticks(s))
    .filter(Boolean)
}

/**
 * Parse `.omh/review.md` from a string. Forgiving: bad lines emit warnings and never throw.
 *
 * Supported sections:
 * - `## Rules` (or `## Paths`): markdown table (`| Pattern | Risk | Checks |`) or bullet list
 *   (`- \`glob\`: risk (check1, check2)` or `- \`glob\` -> risk: check1, check2`).
 * - `## Checks`: bullet list (`- \`name\`: description`) or `### name` subsections.
 */
export function parseReviewRules(markdown: string): ParsedRules {
  const warnings: string[] = []
  const rules: PathRule[] = []
  const checks: Record<string, string> = {}

  const size = markdown.length
  if (size > MAX_RULES_CHARS) {
    warnings.push(`rules file exceeds ${MAX_RULES_CHARS} character limit; truncated before parsing`)
  }
  const source = size > MAX_RULES_CHARS ? markdown.slice(0, MAX_RULES_CHARS) : markdown
  // Strip HTML comments before line-by-line parsing.
  const withoutComments = source.replace(/<!--[\s\S]*?-->/g, '')
  const lines = withoutComments.replace(/\r\n/g, '\n').split('\n')

  type Section = 'none' | 'rules' | 'checks' | 'unknown'
  let section: Section = 'none'
  let currentCheckName: string | null = null
  let currentCheckLines: string[] = []

  const flushCheckSub = () => {
    if (currentCheckName !== null) {
      const desc = currentCheckLines.join(' ').replace(/\s+/g, ' ').trim()
      if (desc) checks[currentCheckName] = desc
      else warnings.push(`check '${currentCheckName}' has an empty description`)
      currentCheckName = null
      currentCheckLines = []
    }
  }

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1
    const raw = lines[idx]!
    const trimmed = raw.trim()

    if (/^##\s+/.test(trimmed)) {
      flushCheckSub()
      const heading = trimmed.replace(/^##\s+/, '').trim().toLowerCase()
      if (heading === 'rules' || heading === 'paths' || heading === 'path rules') section = 'rules'
      else if (heading === 'checks' || heading === 'custom checks') section = 'checks'
      else {
        section = 'unknown'
        warnings.push(`line ${lineNo}: unknown section '## ${trimmed.replace(/^##\s+/, '').trim()}' ignored`)
      }
      continue
    }

    if (/^#\s+/.test(trimmed)) continue
    if (!trimmed) continue

    if (section === 'rules') {
      // Table row: | pattern | risk | checks |
      if (trimmed.startsWith('|')) {
        const cols = trimmed.replace(/^\|/, '').replace(/\|$/, '').split('|').map(c => c.trim())
        // Skip header or separator row.
        if (cols.every(c => /^:?-{2,}:?$/.test(c))) continue
        if (cols[0]?.toLowerCase() === 'pattern' && cols[1]?.toLowerCase() === 'risk') continue
        if (cols.length < 2) {
          warnings.push(`line ${lineNo}: table rule needs at least Pattern and Risk columns`)
          continue
        }
        const pattern = stripBackticks(cols[0]!)
        const globErr = validateGlobPattern(pattern)
        if (globErr) {
          warnings.push(`line ${lineNo}: ${globErr}`)
          continue
        }
        const risk = parseRisk(cols[1]!)
        if (!risk) {
          warnings.push(`line ${lineNo}: invalid risk '${cols[1]}' (expected low, medium, or high)`)
          continue
        }
        const ruleChecks = cols[2] ? parseCheckList(cols[2]) : []
        rules.push({ pattern: normalizeRepoPath(pattern), risk, checks: ruleChecks })
        continue
      }

      // Bullet rule:
      // - `argocd/**`: low
      // - `db/**`: high (sql-pitfalls, irreversible-operations)
      // - `src/auth/**` -> high: security, test-authenticity
      if (/^[-*]\s+/.test(trimmed)) {
        const body = trimmed.replace(/^[-*]\s+/, '').trim()
        const mArrow = /^(.+?)\s*->\s*([a-zA-Z]+)(?:\s*:\s*(.*))?$/.exec(body)
        const mColon = /^(.+?)\s*:\s*([a-zA-Z]+)(?:\s*\(([^)]*)\)|\s*,\s*(.*))?$/.exec(body)
        const m = mArrow ?? mColon
        if (!m) {
          warnings.push(`line ${lineNo}: could not parse rule '${trimmed}'`)
          continue
        }
        const pattern = stripBackticks(m[1]!)
        const globErr = validateGlobPattern(pattern)
        if (globErr) {
          warnings.push(`line ${lineNo}: ${globErr}`)
          continue
        }
        const risk = parseRisk(m[2]!)
        if (!risk) {
          warnings.push(`line ${lineNo}: invalid risk '${m[2]}' (expected low, medium, or high)`)
          continue
        }
        const rawChecks = mArrow ? (m[3] ?? '') : (m[3] ?? m[4] ?? '')
        rules.push({ pattern: normalizeRepoPath(pattern), risk, checks: parseCheckList(rawChecks) })
        continue
      }

      warnings.push(`line ${lineNo}: ignored unrecognised rule line '${trimmed}'`)
      continue
    }

    if (section === 'checks') {
      if (/^###\s+/.test(trimmed)) {
        flushCheckSub()
        const name = stripBackticks(trimmed.replace(/^###\s+/, ''))
        if (!name) {
          warnings.push(`line ${lineNo}: empty check heading`)
        } else {
          currentCheckName = name
        }
        continue
      }
      if (currentCheckName !== null) {
        currentCheckLines.push(trimmed)
        continue
      }
      if (/^[-*]\s+/.test(trimmed)) {
        const body = trimmed.replace(/^[-*]\s+/, '').trim()
        const colon = body.indexOf(':')
        if (colon <= 0) {
          warnings.push(`line ${lineNo}: check bullet must be '- \`name\`: description'`)
          continue
        }
        const name = stripBackticks(body.slice(0, colon))
        const desc = body.slice(colon + 1).trim()
        if (!name || !desc) {
          warnings.push(`line ${lineNo}: check name and description must be non-empty`)
          continue
        }
        checks[name] = desc
        continue
      }
      warnings.push(`line ${lineNo}: ignored unrecognised line in Checks section`)
    }
  }
  flushCheckSub()

  // Warn about check names referenced in rules that are neither built-in nor defined in Checks.
  for (const r of rules) {
    for (const c of r.checks) {
      if (!BUILTIN_CHECK_MAP.has(c) && !(c in checks)) {
        warnings.push(`rule '${r.pattern}' references unknown check '${c}' (no description in Checks section)`)
      }
    }
  }

  return { rules: { rules, checks }, warnings }
}

export type FileClassification = {
  path: string
  risk: RiskLevel
  checks: string[]
  matchedPatterns: string[]
}

export type PrClassification = {
  risk: RiskLevel
  checks: ReviewCheckDef[]
  files: FileClassification[]
}

function classifyPath(path: string, rules: readonly PathRule[]): { risk: RiskLevel; checks: string[]; patterns: string[] } {
  const matched = rules.filter(r => matchGlob(r.pattern, path))
  if (matched.length === 0) return { risk: 'medium', checks: [...BUILTIN_CHECK_NAMES], patterns: [] }
  const risk = matched.reduce<RiskLevel>((best, r) => (RISK_RANK[r.risk] > RISK_RANK[best] ? r.risk : best), 'low')
  const explicit = [...new Set(matched.flatMap(r => r.checks))]
  return {
    risk,
    checks: explicit.length > 0 ? explicit : risk === 'low' ? [] : [...BUILTIN_CHECK_NAMES],
    patterns: matched.map(r => r.pattern),
  }
}

/**
 * Classify changed files using optional project rules.
 *
 * Precedence:
 * - When one or more project rules match a file, take the highest risk among all matching rules
 *   (high > medium > low) and the union of their named checks. If matching rules name no checks,
 *   low-risk files get no checks and medium/high-risk files inherit the built-in general checks.
 * - A renamed file is classified under its old path too, so a move out of a high-risk folder stays high.
 * - When no project rule matches a file (or no rules file is provided), default to medium risk
 *   with the built-in general checks.
 */
export function classifyFiles(
  files: readonly (string | Pick<DiffFile, 'path' | 'oldPath'>)[],
  projectRules?: ReviewRules,
): PrClassification {
  const userRules = projectRules?.rules ?? []
  const userChecks = projectRules?.checks ?? {}
  const classified: FileClassification[] = []
  let overallRisk: RiskLevel = 'low'
  const allCheckNames = new Set<string>()

  for (const item of files) {
    const path = normalizeRepoPath(typeof item === 'string' ? item : item.path)
    const oldPath = typeof item === 'string' || item.oldPath === undefined ? path : normalizeRepoPath(item.oldPath)
    const now = classifyPath(path, userRules)
    const before = oldPath === path ? now : classifyPath(oldPath, userRules)
    const risk = RISK_RANK[before.risk] > RISK_RANK[now.risk] ? before.risk : now.risk
    const checkNames = [...new Set([...now.checks, ...before.checks])]
    const patterns = [...new Set([...now.patterns, ...before.patterns])]

    if (RISK_RANK[risk] > RISK_RANK[overallRisk]) overallRisk = risk
    for (const c of checkNames) allCheckNames.add(c)
    classified.push({
      path,
      risk,
      checks: checkNames,
      matchedPatterns: patterns,
    })
  }

  const checks: ReviewCheckDef[] = [...allCheckNames].map(name => ({
    name,
    description: userChecks[name] ?? BUILTIN_CHECK_MAP.get(name) ?? name,
  }))

  return { risk: overallRisk, checks, files: classified }
}

// ------------------------------------------------------------------ reviewer JSON types & validation

export type CitationScope = 'pr' | 'related' | 'deleted'

export type Citation = {
  file: string
  line: number
  endLine?: number
  scope?: CitationScope
}

export type FindingSeverity = 'red' | 'yellow'

export type ReviewFinding = {
  id: string
  severity: FindingSeverity
  title: string
  detail: string
  citation: Citation
  needsAuthorEvidence?: boolean
}

export type ReviewDecision = {
  id: string
  title: string
  chosen: string
  alternative: string
  affected: string
  whyHuman: string
  citation: Citation
  lean: string
}

export type ReadingMapItem = {
  citation: Citation
  reason: string
}

export type SkippableFile = {
  file: string
  reason: string
}

export type Stage1Output = {
  prType: string
  dataFlow: string[]
  findings: ReviewFinding[]
  decisions: ReviewDecision[]
  mustRead: ReadingMapItem[]
  skippable: SkippableFile[]
  reviewedScope: string[]
  notReviewedScope: string[]
}

export type EvidenceCompleteness = 'complete' | 'partial' | 'missing'

export type BehaviourMismatch = {
  summary: string
  citation?: Citation
  needsAuthorEvidence?: boolean
}

export type Stage2Output = {
  evidenceCompleteness: EvidenceCompleteness
  mismatches: BehaviourMismatch[]
  missingEvidence: string[]
  findings: ReviewFinding[]
  decisions?: ReviewDecision[]
  replyQuestions: string[]
}

export type RecheckVerdict = 'keep' | 'downgrade' | 'remove'

export type RecheckItem = {
  findingId: string
  verdict: RecheckVerdict
  reason: string
  citation?: Citation
}

export type RecheckOutput = {
  decisions: RecheckItem[]
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; errors: string[] }

function isRecord(v: unknown): v is Record<string, unknown> {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
}

/** Extract a JSON object from raw reviewer text (plain JSON, fenced code block, or surrounded by prose). */
export function extractJson(raw: string): ValidationResult<unknown> {
  const size = raw.length
  if (size > MAX_REVIEWER_JSON_CHARS) {
    return { ok: false, errors: [`reviewer output exceeds ${MAX_REVIEWER_JSON_CHARS} character limit (got ${size})`] }
  }
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, errors: ['reviewer output is empty'] }

  // 1. Direct parse when the whole response is JSON.
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (isRecord(parsed)) return { ok: true, value: parsed }
    } catch {
      // Fall through to fenced / balanced scan in case trailing prose follows the JSON.
    }
  }

  // 2. Fenced code blocks (```json ... ``` or ``` ... ```).
  const lines = trimmed.replace(/\r\n/g, '\n').split('\n')
  let inFence = false
  let fenceMarker = ''
  let buf: string[] = []
  let lastParseErr: string | null = null
  for (const line of lines) {
    const t = line.trim()
    if (!inFence) {
      const m = /^(`{3,}|~{3,})\s*(?:json)?\s*$/i.exec(t)
      if (m) {
        inFence = true
        fenceMarker = m[1]![0]!.repeat(m[1]!.length)
        buf = []
      }
    } else if (t.startsWith(fenceMarker) && t.slice(fenceMarker.length).trim() === '') {
      inFence = false
      const candidate = buf.join('\n').trim()
      if (candidate.startsWith('{')) {
        try {
          const parsed: unknown = JSON.parse(candidate)
          if (isRecord(parsed)) return { ok: true, value: parsed }
        } catch (err) {
          lastParseErr = err instanceof Error ? err.message : String(err)
        }
      }
      buf = []
    } else {
      buf.push(line)
    }
  }

  // 3. Balanced top-level `{ ... }` scan respecting JSON strings. The attempts are capped because each
  // one may read to the end of the text.
  let attempts = 0
  for (let start = trimmed.indexOf('{'); start >= 0 && attempts < MAX_JSON_SCANS; start = trimmed.indexOf('{', start + 1)) {
    attempts++
    let depth = 0
    let inString = false
    let escape = false
    for (let i = start; i < trimmed.length; i++) {
      const ch = trimmed[i]!
      if (inString) {
        if (escape) escape = false
        else if (ch === '\\') escape = true
        else if (ch === '"') inString = false
      } else {
        if (ch === '"') inString = true
        else if (ch === '{') depth++
        else if (ch === '}') {
          depth--
          if (depth === 0) {
            const slice = trimmed.slice(start, i + 1)
            try {
              const parsed: unknown = JSON.parse(slice)
              if (isRecord(parsed)) return { ok: true, value: parsed }
            } catch (err) {
              lastParseErr = err instanceof Error ? err.message : String(err)
            }
            break
          }
        }
      }
    }
  }

  return {
    ok: false,
    errors: [lastParseErr ? `invalid JSON object: ${lastParseErr}` : 'no JSON object found in reviewer output'],
  }
}

function unwrapInput(raw: string | unknown): ValidationResult<Record<string, unknown>> {
  if (typeof raw === 'string') {
    const extracted = extractJson(raw)
    if (!extracted.ok) return extracted
    if (!isRecord(extracted.value)) return { ok: false, errors: ['root JSON value must be an object'] }
    return { ok: true, value: extracted.value }
  }
  if (!isRecord(raw)) return { ok: false, errors: ['root value must be a JSON object'] }
  return { ok: true, value: raw }
}

const CITATION_SCOPES: readonly CitationScope[] = ['pr', 'related', 'deleted']
const SEVERITIES: readonly FindingSeverity[] = ['red', 'yellow']
const COMPLETENESS_VALUES: readonly EvidenceCompleteness[] = ['complete', 'partial', 'missing']
const RECHECK_VERDICTS: readonly RecheckVerdict[] = ['keep', 'downgrade', 'remove']

function parseCitation(raw: unknown, prefix: string, errors: string[]): Citation | null {
  if (!isRecord(raw)) {
    errors.push(`${prefix}: must be an object with { file, line, endLine?, scope? }`)
    return null
  }
  const file = typeof raw.file === 'string' ? raw.file.trim() : ''
  if (!file) errors.push(`${prefix}.file: must be a non-empty string`)
  const line = raw.line
  if (typeof line !== 'number' || !Number.isInteger(line) || line < 1) {
    errors.push(`${prefix}.line: must be a positive integer`)
  }
  let endLine: number | undefined
  if (raw.endLine !== undefined) {
    if (typeof raw.endLine !== 'number' || !Number.isInteger(raw.endLine) || (typeof line === 'number' && raw.endLine < line)) {
      errors.push(`${prefix}.endLine: must be an integer >= line`)
    } else {
      endLine = raw.endLine
    }
  }
  let scope: CitationScope | undefined
  if (raw.scope !== undefined) {
    if (typeof raw.scope !== 'string' || !(CITATION_SCOPES as readonly string[]).includes(raw.scope)) {
      errors.push(`${prefix}.scope: must be one of ${CITATION_SCOPES.join(', ')}`)
    } else {
      scope = raw.scope as CitationScope
    }
  }
  if (!file || typeof line !== 'number' || !Number.isInteger(line) || line < 1) return null
  return { file, line, ...(endLine !== undefined ? { endLine } : {}), ...(scope !== undefined ? { scope } : {}) }
}

function parseFindingsArray(raw: unknown, fieldName: string, errors: string[], seenIds: Set<string>): ReviewFinding[] {
  if (!Array.isArray(raw)) {
    errors.push(`${fieldName}: must be an array`)
    return []
  }
  const out: ReviewFinding[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    const p = `${fieldName}[${i}]`
    if (!isRecord(item)) {
      errors.push(`${p}: must be an object`)
      continue
    }
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id) errors.push(`${p}.id: must be a non-empty string`)
    else if (seenIds.has(id)) errors.push(`${p}.id: duplicate finding id '${id}'`)
    else seenIds.add(id)

    const sev = item.severity
    if (typeof sev !== 'string' || !(SEVERITIES as readonly string[]).includes(sev)) {
      errors.push(`${p}.severity: must be "red" or "yellow" (got ${JSON.stringify(sev)})`)
    }
    const title = typeof item.title === 'string' ? item.title.trim() : ''
    if (!title) errors.push(`${p}.title: must be a non-empty string`)
    const detail = typeof item.detail === 'string' ? item.detail.trim() : ''
    if (!detail) errors.push(`${p}.detail: must be a non-empty string`)
    const citation = parseCitation(item.citation, `${p}.citation`, errors)
    if (item.needsAuthorEvidence !== undefined && typeof item.needsAuthorEvidence !== 'boolean') {
      errors.push(`${p}.needsAuthorEvidence: must be a boolean when provided`)
    }
    if (id && typeof sev === 'string' && (SEVERITIES as readonly string[]).includes(sev) && title && detail && citation) {
      out.push({
        id,
        severity: sev as FindingSeverity,
        title,
        detail,
        citation,
        ...(item.needsAuthorEvidence === true ? { needsAuthorEvidence: true } : {}),
      })
    }
  }
  return out
}

function parseDecisionsArray(
  raw: unknown,
  fieldName: string,
  errors: string[],
  max: number,
): ReviewDecision[] {
  if (!Array.isArray(raw)) {
    errors.push(`${fieldName}: must be an array`)
    return []
  }
  if (raw.length > max) {
    errors.push(`${fieldName}: must have at most ${max} items (got ${raw.length})`)
  }
  const seenIds = new Set<string>()
  const out: ReviewDecision[] = []
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i]
    const p = `${fieldName}[${i}]`
    if (!isRecord(item)) {
      errors.push(`${p}: must be an object`)
      continue
    }
    const id = typeof item.id === 'string' ? item.id.trim() : ''
    if (!id) errors.push(`${p}.id: must be a non-empty string`)
    else if (seenIds.has(id)) errors.push(`${p}.id: duplicate decision id '${id}'`)
    else seenIds.add(id)

    const title = typeof item.title === 'string' ? item.title.trim() : ''
    if (!title) errors.push(`${p}.title: must be a non-empty string`)
    const chosen = typeof item.chosen === 'string' ? item.chosen.trim() : ''
    if (!chosen) errors.push(`${p}.chosen: must be a non-empty string`)
    const alternative = typeof item.alternative === 'string' ? item.alternative.trim() : ''
    if (!alternative) errors.push(`${p}.alternative: must be a non-empty string`)
    const affected = typeof item.affected === 'string' ? item.affected.trim() : ''
    if (!affected) errors.push(`${p}.affected: must be a non-empty string`)
    const whyHuman = typeof item.whyHuman === 'string' ? item.whyHuman.trim() : ''
    if (!whyHuman) errors.push(`${p}.whyHuman: must be a non-empty string`)
    const citation = parseCitation(item.citation, `${p}.citation`, errors)
    const lean = typeof item.lean === 'string' ? item.lean.trim() : ''
    if (!lean) errors.push(`${p}.lean: must be a non-empty string`)

    if (id && title && chosen && alternative && affected && whyHuman && citation && lean) {
      out.push({ id, title, chosen, alternative, affected, whyHuman, citation, lean })
    }
  }
  return out
}

function parseStringArray(
  raw: unknown,
  fieldName: string,
  errors: string[],
  opts: { optional?: boolean; min?: number; max?: number } = {},
): string[] {
  if (raw === undefined && opts.optional) return []
  if (!Array.isArray(raw)) {
    errors.push(`${fieldName}: must be an array of non-empty strings`)
    return []
  }
  const out: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i]
    if (typeof v !== 'string' || !v.trim()) {
      errors.push(`${fieldName}[${i}]: must be a non-empty string`)
    } else {
      out.push(v.trim())
    }
  }
  if (opts.min !== undefined && raw.length < opts.min) {
    errors.push(`${fieldName}: must have at least ${opts.min} items (got ${raw.length})`)
  }
  if (opts.max !== undefined && raw.length > opts.max) {
    errors.push(`${fieldName}: must have at most ${opts.max} items (got ${raw.length})`)
  }
  return out
}

/** Validate Stage 1 reviewer JSON (diff + code only, without PR description). */
export function validateStage1(raw: string | unknown): ValidationResult<Stage1Output> {
  const unwrapped = unwrapInput(raw)
  if (!unwrapped.ok) return unwrapped
  const r = unwrapped.value
  const errors: string[] = []

  const prType = typeof r.prType === 'string' ? r.prType.trim() : ''
  if (!prType) errors.push('prType: must be a non-empty string')

  const dataFlow = parseStringArray(r.dataFlow, 'dataFlow', errors, { min: 3, max: 5 })
  const findings = parseFindingsArray(r.findings, 'findings', errors, new Set())
  const decisions = r.decisions !== undefined
    ? parseDecisionsArray(r.decisions, 'decisions', errors, STAGE1_MAX_DECISIONS)
    : []

  const mustRead: ReadingMapItem[] = []
  if (!Array.isArray(r.mustRead)) {
    errors.push('mustRead: must be an array of 1 to 3 items')
  } else {
    if (r.mustRead.length < 1 || r.mustRead.length > 3) {
      errors.push(`mustRead: must have 1 to 3 items (got ${r.mustRead.length})`)
    }
    for (let i = 0; i < r.mustRead.length; i++) {
      const item = r.mustRead[i]
      const p = `mustRead[${i}]`
      if (!isRecord(item)) {
        errors.push(`${p}: must be an object with { citation, reason }`)
        continue
      }
      const citation = parseCitation(item.citation, `${p}.citation`, errors)
      const reason = typeof item.reason === 'string' ? item.reason.trim() : ''
      if (!reason) errors.push(`${p}.reason: must be a non-empty string`)
      if (citation && reason) mustRead.push({ citation, reason })
    }
  }

  const skippable: SkippableFile[] = []
  if (r.skippable !== undefined) {
    if (!Array.isArray(r.skippable)) {
      errors.push('skippable: must be an array of { file, reason }')
    } else {
      for (let i = 0; i < r.skippable.length; i++) {
        const item = r.skippable[i]
        const p = `skippable[${i}]`
        if (!isRecord(item)) {
          errors.push(`${p}: must be an object with { file, reason }`)
          continue
        }
        const file = typeof item.file === 'string' ? item.file.trim() : ''
        const reason = typeof item.reason === 'string' ? item.reason.trim() : ''
        if (!file) errors.push(`${p}.file: must be a non-empty string`)
        if (!reason) errors.push(`${p}.reason: must be a non-empty string`)
        if (file && reason) skippable.push({ file, reason })
      }
    }
  }

  const reviewedScope = parseStringArray(r.reviewedScope, 'reviewedScope', errors, { optional: true })
  const notReviewedScope = parseStringArray(r.notReviewedScope, 'notReviewedScope', errors, { optional: true })

  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    value: { prType, dataFlow, findings, decisions, mustRead, skippable, reviewedScope, notReviewedScope },
  }
}

/** Validate Stage 2 reviewer JSON (PR description comparison). */
export function validateStage2(raw: string | unknown): ValidationResult<Stage2Output> {
  const unwrapped = unwrapInput(raw)
  if (!unwrapped.ok) return unwrapped
  const r = unwrapped.value
  const errors: string[] = []

  const comp = r.evidenceCompleteness
  if (typeof comp !== 'string' || !(COMPLETENESS_VALUES as readonly string[]).includes(comp)) {
    errors.push(`evidenceCompleteness: must be one of ${COMPLETENESS_VALUES.join(', ')} (got ${JSON.stringify(comp)})`)
  }

  const mismatches: BehaviourMismatch[] = []
  if (!Array.isArray(r.mismatches)) {
    errors.push('mismatches: must be an array')
  } else {
    for (let i = 0; i < r.mismatches.length; i++) {
      const item = r.mismatches[i]
      const p = `mismatches[${i}]`
      if (!isRecord(item)) {
        errors.push(`${p}: must be an object with { summary, citation?, needsAuthorEvidence? }`)
        continue
      }
      const summary = typeof item.summary === 'string' ? item.summary.trim() : ''
      if (!summary) errors.push(`${p}.summary: must be a non-empty string`)
      const citation = item.citation !== undefined ? parseCitation(item.citation, `${p}.citation`, errors) : undefined
      if (item.needsAuthorEvidence !== undefined && typeof item.needsAuthorEvidence !== 'boolean') {
        errors.push(`${p}.needsAuthorEvidence: must be a boolean when provided`)
      }
      if (summary) {
        mismatches.push({
          summary,
          ...(citation ? { citation } : {}),
          ...(item.needsAuthorEvidence === true ? { needsAuthorEvidence: true } : {}),
        })
      }
    }
  }

  const missingEvidence = parseStringArray(r.missingEvidence, 'missingEvidence', errors)
  const findings = r.findings !== undefined ? parseFindingsArray(r.findings, 'findings', errors, new Set()) : []
  const decisions = r.decisions !== undefined
    ? parseDecisionsArray(r.decisions, 'decisions', errors, STAGE2_MAX_DECISIONS)
    : undefined
  const replyQuestions = parseStringArray(r.replyQuestions, 'replyQuestions', errors, { max: 3 })

  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    value: {
      evidenceCompleteness: comp as EvidenceCompleteness,
      mismatches,
      missingEvidence,
      findings,
      ...(decisions !== undefined ? { decisions } : {}),
      replyQuestions,
    },
  }
}

/** Validate second-reviewer recheck JSON for red findings. */
export function validateRecheck(raw: string | unknown): ValidationResult<RecheckOutput> {
  const unwrapped = unwrapInput(raw)
  if (!unwrapped.ok) return unwrapped
  const r = unwrapped.value
  const errors: string[] = []

  const decisions: RecheckItem[] = []
  if (!Array.isArray(r.decisions)) {
    errors.push('decisions: must be an array')
  } else {
    const seen = new Set<string>()
    for (let i = 0; i < r.decisions.length; i++) {
      const item = r.decisions[i]
      const p = `decisions[${i}]`
      if (!isRecord(item)) {
        errors.push(`${p}: must be an object with { findingId, verdict, reason }`)
        continue
      }
      const findingId = typeof item.findingId === 'string' ? item.findingId.trim() : ''
      if (!findingId) errors.push(`${p}.findingId: must be a non-empty string`)
      else if (seen.has(findingId)) errors.push(`${p}.findingId: duplicate decision for '${findingId}'`)
      else seen.add(findingId)

      const verdict = item.verdict
      if (typeof verdict !== 'string' || !(RECHECK_VERDICTS as readonly string[]).includes(verdict)) {
        errors.push(`${p}.verdict: must be one of ${RECHECK_VERDICTS.join(', ')} (got ${JSON.stringify(verdict)})`)
      }
      const reason = typeof item.reason === 'string' ? item.reason.trim() : ''
      if (!reason) errors.push(`${p}.reason: must be a non-empty string`)
      const citation = item.citation !== undefined ? parseCitation(item.citation, `${p}.citation`, errors) : undefined

      if (findingId && typeof verdict === 'string' && (RECHECK_VERDICTS as readonly string[]).includes(verdict) && reason) {
        decisions.push({
          findingId,
          verdict: verdict as RecheckVerdict,
          reason,
          ...(citation ? { citation } : {}),
        })
      }
    }
  }

  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, value: { decisions } }
}

export type RecheckApplied = {
  findings: ReviewFinding[]
  kept: string[]
  downgraded: Array<{ id: string; reason: string }>
  removed: Array<{ id: string; reason: string }>
  warnings: string[]
}

/** Apply second-reviewer recheck verdicts to findings. Only red findings are modified. */
export function applyRecheck(findings: readonly ReviewFinding[], recheck: RecheckOutput): RecheckApplied {
  const byId = new Map<string, RecheckItem>(recheck.decisions.map(d => [d.findingId, d]))
  const used = new Set<string>()
  const out: ReviewFinding[] = []
  const kept: string[] = []
  const downgraded: Array<{ id: string; reason: string }> = []
  const removed: Array<{ id: string; reason: string }> = []
  const warnings: string[] = []

  for (const f of findings) {
    if (f.severity !== 'red') {
      out.push(f)
      continue
    }
    const dec = byId.get(f.id)
    if (!dec) {
      out.push(f)
      kept.push(f.id)
      warnings.push(`red finding '${f.id}' had no recheck decision; kept as red`)
      continue
    }
    used.add(f.id)
    if (dec.verdict === 'keep') {
      out.push(dec.citation ? { ...f, citation: dec.citation } : f)
      kept.push(f.id)
    } else if (dec.verdict === 'downgrade') {
      out.push({
        ...f,
        severity: 'yellow',
        ...(dec.citation ? { citation: dec.citation } : {}),
      })
      downgraded.push({ id: f.id, reason: dec.reason })
    } else {
      removed.push({ id: f.id, reason: dec.reason })
    }
  }

  for (const dec of recheck.decisions) {
    if (!used.has(dec.findingId)) {
      warnings.push(`recheck decision for '${dec.findingId}' did not match any red finding`)
    }
  }

  return { findings: out, kept, downgraded, removed, warnings }
}

// ------------------------------------------------------------------ line checks (async citation verification)

export type FileVersion = 'head' | 'base'

/** Returns file contents, a precomputed line count, or null if the file does not exist at `version`. */
export type FileReader = (path: string, version: FileVersion) => Promise<string | { lineCount: number } | null>

export function countLines(text: string): number {
  if (text.length === 0) return 0
  const normalized = text.replace(/\r\n/g, '\n')
  const parts = normalized.split('\n')
  // A trailing newline does not create an extra empty line at the end of a file.
  return normalized.endsWith('\n') ? parts.length - 1 : parts.length
}

/** Reject absolute paths, drive letters, backslashes, NUL bytes, and `..` segments. */
export function validateCitationPath(raw: string): { ok: true; path: string } | { ok: false; reason: string } {
  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, reason: 'citation path is empty' }
  if (trimmed.includes('\0')) return { ok: false, reason: 'citation path contains NUL byte' }
  if (trimmed.includes('\\')) return { ok: false, reason: 'citation path must use forward slashes' }
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) {
    return { ok: false, reason: `absolute path '${trimmed}' is not allowed` }
  }
  const stripped = trimmed.replace(/^\.\//, '')
  const segs = stripped.split('/')
  if (segs.some(s => s === '..')) {
    return { ok: false, reason: `path traversal ('..') is not allowed in '${trimmed}'` }
  }
  if (segs.some(s => s === '' || s === '.')) {
    return { ok: false, reason: `invalid path segment in '${trimmed}'` }
  }
  return { ok: true, path: stripped }
}

export type CitationCheckResult =
  | { ok: true; citation: Citation; version: FileVersion; lineCount: number }
  | { ok: false; reason: string }

async function readLineCount(
  reader: FileReader,
  cache: Map<string, number | null>,
  path: string,
  version: FileVersion,
): Promise<number | null> {
  const key = `${version}:${path}`
  if (cache.has(key)) return cache.get(key)!
  const res = await reader(path, version)
  const count = res === null ? null : typeof res === 'string' ? countLines(res) : res.lineCount
  cache.set(key, count)
  return count
}

async function verifyCitationWithCache(
  citation: Citation,
  prFilesByPath: ReadonlyMap<string, DiffFile>,
  reader: FileReader,
  cache: Map<string, number | null>,
): Promise<CitationCheckResult> {
  const pathCheck = validateCitationPath(citation.file)
  if (!pathCheck.ok) return pathCheck
  const path = pathCheck.path
  const endLine = citation.endLine ?? citation.line
  if (!Number.isInteger(citation.line) || citation.line < 1 || !Number.isInteger(endLine) || endLine < citation.line) {
    return { ok: false, reason: `invalid line range ${citation.line}-${endLine} for '${path}'` }
  }

  const scope: CitationScope = citation.scope ?? 'pr'
  const diffFile = prFilesByPath.get(path)

  if (scope === 'pr') {
    if (!diffFile) {
      return {
        ok: false,
        reason: `file '${path}' is not in the PR diff (mark scope: "related" to cite existing code)`,
      }
    }
    if (diffFile.deleted) {
      return {
        ok: false,
        reason: `file '${path}' was deleted in this PR (mark scope: "deleted" to cite base lines)`,
      }
    }
    const lineCount = await readLineCount(reader, cache, path, 'head')
    if (lineCount === null) {
      return { ok: false, reason: `file '${path}' does not exist at PR head` }
    }
    if (endLine > lineCount) {
      return {
        ok: false,
        reason: `line ${citation.line}${citation.endLine ? `-${citation.endLine}` : ''} is out of range for '${path}' at PR head (1..${lineCount})`,
      }
    }
    return {
      ok: true,
      citation: { ...citation, file: path, scope },
      version: 'head',
      lineCount,
    }
  }

  if (scope === 'related') {
    const lineCount = await readLineCount(reader, cache, path, 'head')
    if (lineCount === null) {
      return { ok: false, reason: `related file '${path}' does not exist at PR head` }
    }
    if (endLine > lineCount) {
      return {
        ok: false,
        reason: `line ${citation.line}${citation.endLine ? `-${citation.endLine}` : ''} is out of range for related file '${path}' at PR head (1..${lineCount})`,
      }
    }
    return {
      ok: true,
      citation: { ...citation, file: path, scope },
      version: 'head',
      lineCount,
    }
  }

  // scope === 'deleted': checked against the base version.
  const lineCount = await readLineCount(reader, cache, path, 'base')
  if (lineCount === null) {
    return { ok: false, reason: `deleted citation '${path}' does not exist at base commit` }
  }
  if (endLine > lineCount) {
    return {
      ok: false,
      reason: `line ${citation.line}${citation.endLine ? `-${citation.endLine}` : ''} is out of range for '${path}' at base commit (1..${lineCount})`,
    }
  }
  return {
    ok: true,
    citation: { ...citation, file: path, scope: 'deleted' },
    version: 'base',
    lineCount,
  }
}

function indexPrFiles(prFiles: readonly DiffFile[]): Map<string, DiffFile> {
  const m = new Map<string, DiffFile>()
  for (const f of prFiles) m.set(normalizeRepoPath(f.path), f)
  return m
}

/** Verify a single citation against the PR diff and injected file reader. */
export async function verifyCitation(
  citation: Citation,
  prFiles: readonly DiffFile[],
  reader: FileReader,
): Promise<CitationCheckResult> {
  return verifyCitationWithCache(citation, indexPrFiles(prFiles), reader, new Map())
}

export type VerifiedFinding = ReviewFinding & {
  verifiedVersion: FileVersion
}

export type RejectedFinding = {
  finding: ReviewFinding
  reason: string
}

export type VerifiedDecision = ReviewDecision & {
  verifiedVersion: FileVersion
}

export type RejectedDecision = {
  decision: ReviewDecision
  reason: string
}

/** Verify every finding's citation; invalid citations are returned separately with their reasons. */
export async function verifyFindings(
  findings: readonly ReviewFinding[],
  prFiles: readonly DiffFile[],
  reader: FileReader,
): Promise<{ verified: VerifiedFinding[]; rejected: RejectedFinding[] }> {
  const byPath = indexPrFiles(prFiles)
  const cache = new Map<string, number | null>()
  const verified: VerifiedFinding[] = []
  const rejected: RejectedFinding[] = []

  for (const f of findings) {
    const res = await verifyCitationWithCache(f.citation, byPath, reader, cache)
    if (res.ok) {
      verified.push({ ...f, citation: res.citation, verifiedVersion: res.version })
    } else {
      rejected.push({ finding: f, reason: res.reason })
    }
  }
  return { verified, rejected }
}

/** Verify every decision's citation; invalid citations are returned separately with their reasons. */
export async function verifyDecisions(
  decisions: readonly ReviewDecision[],
  prFiles: readonly DiffFile[],
  reader: FileReader,
): Promise<{ verified: VerifiedDecision[]; rejected: RejectedDecision[] }> {
  const byPath = indexPrFiles(prFiles)
  const cache = new Map<string, number | null>()
  const verified: VerifiedDecision[] = []
  const rejected: RejectedDecision[] = []

  for (const d of decisions) {
    const res = await verifyCitationWithCache(d.citation, byPath, reader, cache)
    if (res.ok) {
      verified.push({ ...d, citation: res.citation, verifiedVersion: res.version })
    } else {
      rejected.push({ decision: d, reason: res.reason })
    }
  }
  return { verified, rejected }
}

/** Verify must-read ranges; invalid ranges are returned separately with their reasons. */
export async function verifyReadingMap(
  items: readonly ReadingMapItem[],
  prFiles: readonly DiffFile[],
  reader: FileReader,
): Promise<{ verified: ReadingMapItem[]; rejected: Array<{ item: ReadingMapItem; reason: string }> }> {
  const byPath = indexPrFiles(prFiles)
  const cache = new Map<string, number | null>()
  const verified: ReadingMapItem[] = []
  const rejected: Array<{ item: ReadingMapItem; reason: string }> = []

  for (const item of items) {
    const res = await verifyCitationWithCache(item.citation, byPath, reader, cache)
    if (res.ok) {
      verified.push({ ...item, citation: res.citation })
    } else {
      rejected.push({ item, reason: res.reason })
    }
  }
  return { verified, rejected }
}

// ------------------------------------------------------------------ sanitization

// ANSI CSI, OSC, and 2-byte ESC sequences.
const ANSI_ESCAPE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/g
// Bidi override / isolate / directional marks (Trojan Source & layout spoofing).
const BIDI_CHARS = /[\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g
// C0/C1 control characters excluding \n and \t.
const CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F]/g

/**
 * Sanitize untrusted reviewer/PR text for inline markdown use.
 * Strips terminal escapes, bidi and control chars, collapses newlines, escapes HTML/pipes/fences,
 * and enforces a per-field character limit so untrusted text cannot forge sections or break layout.
 */
export function sanitizeInline(
  text: string,
  maxLen: number = MAX_INLINE_CHARS,
  opts?: { escapePipe?: boolean },
): string {
  let s = text
    .replace(ANSI_ESCAPE, '')
    .replace(BIDI_CHARS, '')
    .replace(CONTROL_CHARS, '')
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    .replace(/\s{2,}/g, ' ')
    .trim()
  s = s
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/`{3,}/g, m => m.split('').join(' '))
    .replace(/~{3,}/g, m => m.split('').join(' '))
    // No live links or images: an image alone would call out to a server the PR author chose.
    .replace(/\]\(/g, ']\\(')
  if (opts?.escapePipe !== false) {
    s = s.replace(/\|/g, '\\|')
  }
  if (s.length > maxLen) {
    s = `${s.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`
  }
  return s
}

/** Sanitize multi-line raw text for fenced fallback output (preserves newlines, wraps long lines). */
export function sanitizeRawText(text: string): string {
  const cleaned = text
    .replace(ANSI_ESCAPE, '')
    .replace(BIDI_CHARS, '')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(CONTROL_CHARS, '')
    .replace(/\t/g, '  ')
  const out: string[] = []
  for (const line of cleaned.split('\n')) {
    if (line.length <= MAX_RAW_LINE_CHARS) {
      out.push(line)
    } else {
      for (let i = 0; i < line.length; i += MAX_RAW_LINE_CHARS) {
        out.push(line.slice(i, i + MAX_RAW_LINE_CHARS))
      }
    }
  }
  return out.join('\n')
}

function safeFenceFor(content: string): string {
  let maxRun = 2
  const matches = content.match(/`+/g)
  if (matches) {
    for (const m of matches) {
      if (m.length > maxRun) maxRun = m.length
    }
  }
  return '`'.repeat(maxRun + 1)
}

// ------------------------------------------------------------------ recommended action & brief rendering

export type RecommendedAction =
  | '先退回作者'
  | '需要你決定'
  | '資訊不足，先補證據'
  | '沒有需要你決定的事'

export const MISSING_DESCRIPTION_NOTICE = '未取得 PR 描述，舉證與言行一致未檢查'
export const NO_DECISIONS_NOTICE = '沒有找到需要你決定的事（這不代表可以直接核准）'
const HOMEWORK_ITEM_CHARS = 2000
const HOMEWORK_GREETING = '感謝提交這個 PR，以下幾點想請你協助確認或調整：'

/** Compute the decision card's recommended action deterministically from verified state. */
export function computeRecommendedAction(args: {
  verifiedRedCount: number
  decisionCount?: number
  rejectedRedCount?: number
  rejectedDecisionCount?: number
  descriptionAvailable: boolean
  evidenceCompleteness?: EvidenceCompleteness
  missingEvidenceCount?: number
  incomplete?: boolean
}): RecommendedAction {
  if (args.verifiedRedCount > 0) return '先退回作者'
  if ((args.decisionCount ?? 0) > 0) return '需要你決定'
  if (
    !args.descriptionAvailable ||
    (args.rejectedRedCount ?? 0) > 0 ||
    (args.rejectedDecisionCount ?? 0) > 0 ||
    args.evidenceCompleteness !== 'complete' || // absent when stage 2 failed: nothing was compared
    args.incomplete === true ||
    (args.missingEvidenceCount ?? 0) > 0
  ) {
    return '資訊不足，先補證據'
  }
  return '沒有需要你決定的事'
}

const RISK_LABEL: Record<RiskLevel, string> = {
  low: '低 (low)',
  medium: '中 (medium)',
  high: '高 (high)',
}

const COMPLETENESS_LABEL: Record<EvidenceCompleteness, string> = {
  complete: '完整',
  partial: '部分完整',
  missing: '不足',
}

export function formatCitation(c: Citation): string {
  const safeFile = sanitizeInline(c.file, 160).replace(/`/g, '')
  const loc = c.endLine && c.endLine > c.line ? `${safeFile}:${c.line}-${c.endLine}` : `${safeFile}:${c.line}`
  const tag = c.scope === 'related' ? ' (既有相關碼)' : c.scope === 'deleted' ? ' (已刪除/base)' : ''
  return `\`${loc}\`${tag}`
}

export type RecheckSummary = {
  status: 'completed' | 'skipped' | 'failed'
  reason?: string
  downgraded?: readonly { id: string; title?: string; reason: string }[]
  removed?: readonly { id: string; title?: string; reason: string }[]
}

export type BriefInput = {
  prType: string
  risk: RiskLevel
  descriptionAvailable: boolean
  evidenceCompleteness?: EvidenceCompleteness
  reviewedScope: readonly string[]
  notReviewedScope: readonly string[]
  /** Some changed code was not reviewed (diff cut, or a changed file the reviewer skipped): never "no red flags". */
  incomplete?: boolean
  decisions?: readonly ReviewDecision[]
  decisionsNote?: string
  rejectedDecisions?: readonly RejectedDecision[]
  dataFlow: readonly string[]
  mismatches?: readonly BehaviourMismatch[]
  missingEvidence?: readonly string[]
  findings: readonly ReviewFinding[]
  rejectedFindings?: readonly RejectedFinding[]
  recheck?: RecheckSummary
  mustRead: readonly ReadingMapItem[]
  skippable: readonly SkippableFile[]
  replyQuestions?: readonly string[]
}

export type RenderedBrief = {
  brief: string
  homework: string
  fullFindings: string
  action: RecommendedAction
  truncated: boolean
  omitted: {
    red: number
    yellow: number
    skippable: number
    other: number
  }
}

function formatFindingLine(f: ReviewFinding, detailLimit: number = MAX_INLINE_CHARS): string {
  const icon = f.severity === 'red' ? '🔴' : '🟡'
  const tag = f.needsAuthorEvidence ? ' [需作者舉證]' : ''
  return `- ${icon} ${formatCitation(f.citation)} **${sanitizeInline(f.title, 100)}**：${sanitizeInline(f.detail, detailLimit)}${tag}`
}

function formatDecisionLines(
  d: ReviewDecision,
  index: number,
  titleLimit: number,
  fieldLimit: number,
): string[] {
  // Never render `lean` here: it is reserved for interactive discussion after the user responds.
  return [
    `**${index + 1}. ${sanitizeInline(d.title, titleLimit)}**（${formatCitation(d.citation)}）`,
    `- 選擇：${sanitizeInline(d.chosen, fieldLimit)}；另一條路：${sanitizeInline(d.alternative, fieldLimit)}`,
    `- 影響：${sanitizeInline(d.affected, fieldLimit)}`,
    `- 為何需人工判斷：${sanitizeInline(d.whyHuman, fieldLimit)}`,
  ]
}

function formatHomeworkFinding(f: ReviewFinding, detailLimit: number = MAX_INLINE_CHARS): string {
  const label = f.severity === 'red' ? '[需修正]' : '[建議確認]'
  const tag = f.needsAuthorEvidence ? '（請補充舉證）' : ''
  return `- ${label} ${formatCitation(f.citation)} **${sanitizeInline(f.title, 100)}**：${sanitizeInline(f.detail, detailLimit)}${tag}`
}

function buildDecisionCard(
  input: BriefInput,
  action: RecommendedAction,
  cellLimit: number = 140,
  heading: string = '## 3. 決策卡',
): string[] {
  const completeness = input.descriptionAvailable
    ? COMPLETENESS_LABEL[input.evidenceCompleteness ?? 'missing']
    : MISSING_DESCRIPTION_NOTICE
  const reviewed =
    input.reviewedScope.length > 0
      ? sanitizeInline(input.reviewedScope.join('、'), cellLimit, { escapePipe: false })
      : '未指定'
  const notReviewedParts = [...input.notReviewedScope]
  if (!input.descriptionAvailable && !notReviewedParts.includes(MISSING_DESCRIPTION_NOTICE)) {
    notReviewedParts.push(MISSING_DESCRIPTION_NOTICE)
  }
  const rejectedCount = (input.rejectedFindings?.length ?? 0) + (input.rejectedDecisions?.length ?? 0)
  if (rejectedCount > 0) {
    notReviewedParts.push(`${rejectedCount} 項引用無效未列入驗證結果（見完整報告）`)
  }
  const notReviewed =
    notReviewedParts.length > 0
      ? sanitizeInline(notReviewedParts.join('、'), cellLimit, { escapePipe: false })
      : '無'

  const decisionCount = input.decisions?.length ?? 0
  const tbl = table(
    ['欄位', '內容'],
    [
      ['類型', sanitizeInline(input.prType, 60, { escapePipe: false })],
      ['風險', RISK_LABEL[input.risk]],
      ['建議動作', action],
      ['需要你決定', `${decisionCount} 項`],
      ['舉證完整度', completeness],
      ['已檢視範圍', reviewed],
      ['未檢視範圍', notReviewed],
    ],
  )
  return [heading, ...tbl.split('\n')]
}

function buildFullFindings(input: BriefInput, action: RecommendedAction): string {
  const reds = input.findings.filter(f => f.severity === 'red')
  const yellows = input.findings.filter(f => f.severity === 'yellow')
  const decisions = input.decisions ?? []
  const decisionSection: string[] = ['## 需要你決定']
  if (decisions.length > 0) {
    for (let i = 0; i < decisions.length; i++) {
      decisionSection.push(...formatDecisionLines(decisions[i]!, i, 120, MAX_INLINE_CHARS))
    }
  } else {
    decisionSection.push(`- ${NO_DECISIONS_NOTICE}`)
  }
  if (input.decisionsNote?.trim()) {
    decisionSection.push(`- 註：${sanitizeInline(input.decisionsNote, 200)}`)
  }

  const out: string[] = [
    '# PR 審查完整報告',
    '',
    ...buildDecisionCard(input, action, 240, '## 決策卡'),
    '',
    ...decisionSection,
    '',
    '## 紅燈',
    ...(reds.length > 0 ? reds.map(f => formatFindingLine(f, MAX_INLINE_CHARS)) : ['- 無']),
    '',
    '## 黃燈',
    ...(yellows.length > 0 ? yellows.map(f => formatFindingLine(f, MAX_INLINE_CHARS)) : ['- 無']),
  ]

  if (input.recheck) {
    if (input.recheck.status === 'failed' || input.recheck.status === 'skipped') {
      out.push(
        '',
        '## 複查狀態',
        `- 紅燈未經第二位審查者複查：${sanitizeInline(input.recheck.reason ?? '複查未完成', 200)}`,
      )
    }
    if (input.recheck.downgraded && input.recheck.downgraded.length > 0) {
      out.push('', '## 複查降級項目（紅燈 → 黃燈）')
      for (const d of input.recheck.downgraded) {
        const label = d.title ? `${sanitizeInline(d.id, 60)} ${sanitizeInline(d.title, 100)}` : sanitizeInline(d.id, 60)
        out.push(`- ${label} — 降級原因：${sanitizeInline(d.reason, 200)}`)
      }
    }
    if (input.recheck.removed && input.recheck.removed.length > 0) {
      out.push('', '## 複查移除項目（紅燈已移除）')
      for (const r of input.recheck.removed) {
        const label = r.title ? `${sanitizeInline(r.id, 60)} ${sanitizeInline(r.title, 100)}` : sanitizeInline(r.id, 60)
        out.push(`- ${label} — 移除原因：${sanitizeInline(r.reason, 200)}`)
      }
    }
  }

  const hasRejected =
    (input.rejectedDecisions && input.rejectedDecisions.length > 0) ||
    (input.rejectedFindings && input.rejectedFindings.length > 0)
  if (hasRejected) {
    out.push('', '## 未通過引用驗證的項目（未驗證）')
    for (const r of input.rejectedDecisions ?? []) {
      out.push(
        `- [決定] ${sanitizeInline(r.decision.title, 100)} (${sanitizeInline(`${r.decision.citation.file}:${r.decision.citation.line}`, 120)}) — 略過原因：${sanitizeInline(r.reason, 180)}`,
      )
    }
    for (const r of input.rejectedFindings ?? []) {
      const sev = r.finding.severity === 'red' ? '紅燈' : '黃燈'
      out.push(
        `- [${sev}] ${sanitizeInline(r.finding.title, 100)} (${sanitizeInline(`${r.finding.citation.file}:${r.finding.citation.line}`, 120)}) — 略過原因：${sanitizeInline(r.reason, 180)}`,
      )
    }
  }

  if (input.mismatches && input.mismatches.length > 0) {
    out.push('', '## 未提及的行為變更')
    for (const m of input.mismatches) {
      const loc = m.citation ? ` (${formatCitation(m.citation)})` : ''
      const tag = m.needsAuthorEvidence ? ' [需作者舉證]' : ''
      out.push(`- ${sanitizeInline(m.summary)}${loc}${tag}`)
    }
  }

  if (input.missingEvidence && input.missingEvidence.length > 0) {
    out.push('', '## 缺少舉證')
    for (const e of input.missingEvidence) {
      out.push(`- [需作者舉證] ${sanitizeInline(e)}`)
    }
  }

  // Complete here, since the one-page brief may trim them.
  if (input.dataFlow.length > 0) {
    out.push('', '## 實際資料流', ...input.dataFlow.map((s, i) => `${i + 1}. ${sanitizeInline(s)}`))
  }
  if (input.mustRead.length > 0) {
    out.push('', '## 必看範圍', ...input.mustRead.map(m => `- ${formatCitation(m.citation)} — ${sanitizeInline(m.reason)}`))
  }
  if (input.replyQuestions && input.replyQuestions.length > 0) {
    out.push('', '## 回覆問題', ...input.replyQuestions.map(q => `- ${sanitizeInline(q)}`))
  }

  if (input.skippable.length > 0) {
    out.push('', '## 可略過檔案')
    for (const s of input.skippable) {
      out.push(`- \`${sanitizeInline(s.file, 140).replace(/`/g, '')}\` — ${sanitizeInline(s.reason, 160)}`)
    }
  }

  return out.join('\n')
}

/**
 * Render the one-page Traditional Chinese decision brief, the copyable homework message,
 * and the complete findings output. Enforces `BRIEF_MAX_LINES` and `BRIEF_MAX_CHARS`;
 * decisions are never dropped, the decision card survives truncation, and red findings
 * are never dropped silently.
 */
export function renderBrief(input: BriefInput): RenderedBrief {
  const reds = input.findings.filter(f => f.severity === 'red')
  const yellows = input.findings.filter(f => f.severity === 'yellow')
  const decisions = input.decisions ?? []
  const decisionsNote = input.decisionsNote?.trim() ?? ''
  const rejectedRedCount = (input.rejectedFindings ?? []).filter(r => r.finding.severity === 'red').length

  const action = computeRecommendedAction({
    ...(input.incomplete ? { incomplete: true } : {}),
    verifiedRedCount: reds.length,
    decisionCount: decisions.length,
    rejectedRedCount,
    rejectedDecisionCount: input.rejectedDecisions?.length ?? 0,
    descriptionAvailable: input.descriptionAvailable,
    evidenceCompleteness: input.evidenceCompleteness,
    missingEvidenceCount: input.missingEvidence?.length ?? 0,
  })

  const fullFindings = buildFullFindings(input, action)

  // Prepare homework lines in author-facing order: red -> yellow -> missing evidence -> reply questions.
  const homeworkRedLines = reds.map(f => formatHomeworkFinding(f))
  const homeworkYellowLines = yellows.map(f => formatHomeworkFinding(f))
  const homeworkMissingLines = (input.missingEvidence ?? []).map(
    e => `- [請補充舉證] ${sanitizeInline(e)}`,
  )
  const homeworkQuestionLines = (input.replyQuestions ?? []).map(
    q => `- [想請教] ${sanitizeInline(q)}`,
  )
  const allHomeworkItems = [
    ...homeworkRedLines,
    ...homeworkYellowLines,
    ...homeworkMissingLines,
    ...homeworkQuestionLines,
  ]
  // The saved message is pasted as is, so its items keep their full text; only the brief's copy is cut short.
  const homework =
    allHomeworkItems.length > 0
      ? [
          HOMEWORK_GREETING,
          ...[...reds, ...yellows].map(f => formatHomeworkFinding(f, HOMEWORK_ITEM_CHARS)),
          ...(input.missingEvidence ?? []).map(e => `- [請補充舉證] ${sanitizeInline(e, HOMEWORK_ITEM_CHARS)}`),
          ...(input.replyQuestions ?? []).map(q => `- [想請教] ${sanitizeInline(q, HOMEWORK_ITEM_CHARS)}`),
        ].join('\n')
      : ''

  // Prepare other section item arrays so we can trim lowest-priority items cleanly when over budget.
  const flowLines = input.dataFlow.slice(0, 5).map((step, i) => `${i + 1}. ${sanitizeInline(step)}`)
  const mismatchLines: string[] = []
  if (!input.descriptionAvailable) {
    mismatchLines.push(`- ${MISSING_DESCRIPTION_NOTICE}`)
  } else {
    for (const m of input.mismatches ?? []) {
      const loc = m.citation ? ` (${formatCitation(m.citation)})` : ''
      const tag = m.needsAuthorEvidence ? ' [需作者舉證]' : ''
      mismatchLines.push(`- 未提及的行為變更：${sanitizeInline(m.summary)}${loc}${tag}`)
    }
  }

  const mustReadLines = input.mustRead
    .slice(0, 3)
    .map(m => `- 必讀：${formatCitation(m.citation)} — ${sanitizeInline(m.reason, 160)}`)
  const skippableLines = input.skippable.map(
    s => `- 可略過：\`${sanitizeInline(s.file, 140).replace(/`/g, '')}\` — ${sanitizeInline(s.reason, 140)}`,
  )

  let keepRed = homeworkRedLines.length
  let keepYellow = homeworkYellowLines.length
  let keepMissingEvidence = homeworkMissingLines.length
  let keepQuestions = homeworkQuestionLines.length
  let keepSkip = skippableLines.length
  let keepMismatch = mismatchLines.length
  let keepMustRead = mustReadLines.length
  let keepFlow = flowLines.length
  let cardCellLimit = 140
  let decisionTitleLimit = 100
  let decisionFieldLimit = 160
  let decisionsNoteLimit = 160
  let decisionsShortened = false

  const assemble = (): string => {
    const s1: string[] = ['## 1. 需要你決定']
    if (decisions.length > 0) {
      for (let i = 0; i < decisions.length; i++) {
        s1.push(...formatDecisionLines(decisions[i]!, i, decisionTitleLimit, decisionFieldLimit))
      }
    } else {
      s1.push(`- ${NO_DECISIONS_NOTICE}`)
    }
    if (decisionsNote) {
      s1.push(`- 註：${sanitizeInline(decisionsNote, decisionsNoteLimit)}`)
    }

    const s2: string[] = ['## 2. 給作者的功課']
    const keptHomework = [
      ...homeworkRedLines.slice(0, keepRed),
      ...homeworkYellowLines.slice(0, keepYellow),
      ...homeworkMissingLines.slice(0, keepMissingEvidence),
      ...homeworkQuestionLines.slice(0, keepQuestions),
    ]
    if (allHomeworkItems.length === 0) {
      s2.push('- 目前沒有需要退回作者處理的項目')
    } else if (keptHomework.length > 0) {
      s2.push(HOMEWORK_GREETING, ...keptHomework)
    } else {
      s2.push('- （功課內容超出單頁上限，請見完整報告）')
    }

    const s3 = buildDecisionCard(input, action, cardCellLimit, '## 3. 決策卡')
    // Internal status and truncation notes stay under the decision card, never inside copyable homework.
    if (input.recheck) {
      const removedN = input.recheck.removed?.length ?? 0
      const downgradedN = input.recheck.downgraded?.length ?? 0
      if (input.recheck.status === 'completed' && (removedN > 0 || downgradedN > 0)) {
        const parts: string[] = []
        if (removedN > 0) parts.push(`移除 ${removedN} 項紅燈`)
        if (downgradedN > 0) parts.push(`降級 ${downgradedN} 項紅燈為黃燈`)
        s3.push(`- （複查已${parts.join('、')}，原因見完整報告）`)
      } else if ((input.recheck.status === 'failed' || input.recheck.status === 'skipped') && reds.length > 0) {
        s3.push(`- ⚠️ 紅燈未經複查（${sanitizeInline(input.recheck.reason ?? '複查未完成', 80)}）`)
      }
    }
    if (homeworkRedLines.length > keepRed) {
      s3.push(`- ⚠️ 另有 ${homeworkRedLines.length - keepRed} 項紅燈超出單頁上限，請務必檢視完整報告`)
    }
    if (homeworkYellowLines.length > keepYellow) {
      s3.push(`- …另有 ${homeworkYellowLines.length - keepYellow} 項黃燈（見完整報告）`)
    }
    if (homeworkMissingLines.length > keepMissingEvidence) {
      s3.push(`- …另有 ${homeworkMissingLines.length - keepMissingEvidence} 項缺少舉證（見完整報告）`)
    }
    if (homeworkQuestionLines.length > keepQuestions) {
      s3.push(`- …另有 ${homeworkQuestionLines.length - keepQuestions} 個回覆問題（見完整報告）`)
    }

    const s4: string[] = ['## 4. 實際資料流與語意落差']
    if (keepFlow > 0) s4.push(...flowLines.slice(0, keepFlow))
    else s4.push('- （已移至完整報告）')
    if (keepMismatch > 0) s4.push(...mismatchLines.slice(0, keepMismatch))
    if (mismatchLines.length > keepMismatch) {
      s4.push(`- …另有 ${mismatchLines.length - keepMismatch} 項語意落差（見完整報告）`)
    }

    const s5: string[] = ['## 5. 最小閱讀地圖']
    if (keepMustRead > 0) s5.push(...mustReadLines.slice(0, keepMustRead))
    else s5.push('- 無必讀範圍')
    if (keepSkip > 0) s5.push(...skippableLines.slice(0, keepSkip))
    if (skippableLines.length > keepSkip) {
      s5.push(`- …另有 ${skippableLines.length - keepSkip} 個可略過檔案（見完整報告）`)
    }

    return ['# PR 審查簡報', '', ...s1, '', ...s2, '', ...s3, '', ...s4, '', ...s5].join('\n')
  }

  const fits = (text: string): boolean =>
    text.length <= BRIEF_MAX_CHARS && text.split('\n').length <= BRIEF_MAX_LINES

  let brief = assemble()

  // Trim in priority order: skippable -> yellow -> mismatches -> missing evidence -> questions ->
  // mustRead -> flow -> red (with explicit warning) -> card cell width -> decision field widths.
  // Decisions themselves are never dropped.
  while (!fits(brief)) {
    if (keepSkip > 0) keepSkip--
    else if (keepYellow > 0) keepYellow--
    else if (keepMismatch > 0) keepMismatch--
    else if (keepMissingEvidence > 0) keepMissingEvidence--
    else if (keepQuestions > 0) keepQuestions--
    else if (keepMustRead > 1) keepMustRead--
    else if (keepFlow > 1) keepFlow--
    else if (keepRed > 0) keepRed--
    else if (cardCellLimit > 40) cardCellLimit = Math.max(40, cardCellLimit - 20)
    else if (
      (decisions.length > 0 || decisionsNote.length > 0) &&
      (decisionFieldLimit > 20 || decisionTitleLimit > 20 || decisionsNoteLimit > 20)
    ) {
      decisionFieldLimit = Math.max(20, decisionFieldLimit - 20)
      decisionTitleLimit = Math.max(20, decisionTitleLimit - 10)
      decisionsNoteLimit = Math.max(20, decisionsNoteLimit - 20)
      decisionsShortened = true
    } else break
    brief = assemble()
  }

  const omitted = {
    red: homeworkRedLines.length - keepRed,
    yellow: homeworkYellowLines.length - keepYellow,
    skippable: skippableLines.length - keepSkip,
    other:
      (mismatchLines.length - keepMismatch) +
      (homeworkMissingLines.length - keepMissingEvidence) +
      (homeworkQuestionLines.length - keepQuestions) +
      (mustReadLines.length - keepMustRead) +
      (flowLines.length - keepFlow),
  }
  const truncated =
    omitted.red > 0 ||
    omitted.yellow > 0 ||
    omitted.skippable > 0 ||
    omitted.other > 0 ||
    decisionsShortened

  return { brief, homework, fullFindings, action, truncated, omitted }
}

export type RawFallbackInput = {
  stage: 'stage1' | 'stage2' | 'recheck'
  rawText: string
  errors: readonly string[]
  risk: RiskLevel
  reviewedScope?: readonly string[]
  notReviewedScope?: readonly string[]
  descriptionAvailable?: boolean
}

/**
 * Render an explicitly unverified (`未驗證`) fallback brief when reviewer output fails validation twice.
 * Sanitizes untrusted text and enforces the same one-page length limits.
 */
export function renderRawFallback(input: RawFallbackInput): RenderedBrief {
  const action: RecommendedAction = '資訊不足，先補證據'
  const descAvail = input.descriptionAvailable ?? true
  const safeRaw = sanitizeRawText(input.rawText)
  const fence = safeFenceFor(safeRaw)

  const notReviewed = [
    ...(input.notReviewedScope ?? []),
    `${input.stage} JSON 驗證兩次失敗（未驗證）`,
    ...(!descAvail ? [MISSING_DESCRIPTION_NOTICE] : []),
  ]
  const card = table(
    ['欄位', '內容'],
    [
      ['類型', '未驗證'],
      ['風險', RISK_LABEL[input.risk]],
      ['建議動作', `${action}（未驗證）`],
      ['舉證完整度', descAvail ? '未驗證' : MISSING_DESCRIPTION_NOTICE],
      ['已檢視範圍', input.reviewedScope?.length ? sanitizeInline(input.reviewedScope.join('、'), 140, { escapePipe: false }) : '未指定'],
      ['未檢視範圍', sanitizeInline(notReviewed.join('、'), 140, { escapePipe: false })],
    ],
  )

  const errLines = input.errors.slice(0, 5).map(e => `- ${sanitizeInline(e, 160)}`)
  const fullFindings = [
    '# PR 審查原始輸出（未驗證）',
    '',
    '## 驗證錯誤',
    ...(input.errors.length > 0 ? input.errors.map(e => `- ${sanitizeInline(e, 240)}`) : ['- 未知錯誤']),
    '',
    '## 原始文字（未驗證）',
    fence,
    safeRaw || '(空白輸出)',
    fence,
  ].join('\n')

  const headerLines = [
    '# PR 審查簡報（未驗證）',
    '',
    '## 1. 決策卡',
    ...card.split('\n'),
    '',
    '## 驗證失敗原因（未驗證）',
    ...(errLines.length > 0 ? errLines : ['- 審查者輸出未通過格式驗證']),
    '',
    '## 原始輸出（未驗證，未通過行號與格式檢查）',
  ]

  const rawLines = (safeRaw || '(空白輸出)').split('\n')
  const overheadLines = headerLines.length + 3 // fence + optional truncation line + fence
  const maxBodyLines = Math.max(1, BRIEF_MAX_LINES - overheadLines)
  let kept = rawLines.slice(0, maxBodyLines)
  let truncated = rawLines.length > kept.length

  const build = (body: string[], isTrunc: boolean): string => {
    const out = [...headerLines, fence, ...body, fence]
    if (isTrunc) out.push(`- …原始輸出已截斷（共 ${rawLines.length} 行，完整內容見完整報告）`)
    return out.join('\n')
  }

  let brief = build(kept, truncated)
  while ((brief.length > BRIEF_MAX_CHARS || brief.split('\n').length > BRIEF_MAX_LINES) && kept.length > 1) {
    kept = kept.slice(0, kept.length - 1)
    truncated = true
    brief = build(kept, truncated)
  }
  if (brief.length > BRIEF_MAX_CHARS && kept.length === 1) {
    const excess = brief.length - BRIEF_MAX_CHARS + 1
    kept = [kept[0]!.slice(0, Math.max(0, kept[0]!.length - excess)) + '…']
    truncated = true
    brief = build(kept, truncated)
  }

  return {
    brief,
    homework: '',
    fullFindings,
    action,
    truncated,
    omitted: { red: 0, yellow: 0, skippable: 0, other: truncated ? rawLines.length - kept.length : 0 },
  }
}
