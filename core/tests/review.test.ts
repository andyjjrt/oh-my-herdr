import { describe, expect, test } from 'bun:test'
import {
  applyRecheck,
  BRIEF_MAX_CHARS,
  BRIEF_MAX_LINES,
  BUILTIN_CHECKS,
  classifyFiles,
  computeRecommendedAction,
  extractJson,
  matchGlob,
  MAX_REVIEWER_JSON_CHARS,
  mergeDiffFiles,
  MISSING_DESCRIPTION_NOTICE,
  NO_DECISIONS_NOTICE,
  parseGitNameStatus,
  parseGitNumstat,
  parseGitUnifiedDiff,
  parseReviewRules,
  renderBrief,
  renderRawFallback,
  sanitizeInline,
  STAGE1_MAX_DECISIONS,
  STAGE2_MAX_DECISIONS,
  unquoteGitPath,
  validateRecheck,
  validateStage1,
  validateStage2,
  verifyCitation,
  verifyDecisions,
  verifyFindings,
  verifyReadingMap,
  type BriefInput,
  type DiffFile,
  type FileReader,
  type ReviewDecision,
  type ReviewFinding,
} from '../review'

describe('git diff parsers', () => {
  test('unquoteGitPath decodes C-quoted escapes and UTF-8 octal sequences', () => {
    expect(unquoteGitPath('plain/path.ts')).toBe('plain/path.ts')
    expect(unquoteGitPath('"dir/\\"quoted\\" \\344\\270\\255\\346\\226\\207.ts"')).toBe('dir/"quoted" 中文.ts')
  })

  test('parseGitNameStatus handles spaces, quotes, non-ASCII, renames and deletions', () => {
    const out = [
      'A', 'src/new file.ts',
      'M', 'src/"quoted" 檔案.ts',
      'D', 'old/removed.ts',
      'R095', 'old/a b.ts', 'new/a b.ts',
      'C100', 'src/base.ts', 'src/copy.ts',
      '',
    ].join('\0')
    expect(parseGitNameStatus(out)).toEqual([
      { status: 'added', path: 'src/new file.ts' },
      { status: 'modified', path: 'src/"quoted" 檔案.ts' },
      { status: 'deleted', path: 'old/removed.ts' },
      { status: 'renamed', oldPath: 'old/a b.ts', path: 'new/a b.ts' },
      { status: 'copied', oldPath: 'src/base.ts', path: 'src/copy.ts' },
    ])
  })

  test('parseGitNumstat handles text, binary and NUL-delimited renames', () => {
    const out = [
      '12\t3\tsrc/app.ts',
      '-\t-\tassets/logo 圖片.png',
      '4\t1\t', 'old/name.ts', 'new/name.ts',
      '',
    ].join('\0')
    expect(parseGitNumstat(out)).toEqual([
      { path: 'src/app.ts', binary: false, additions: 12, deletions: 3 },
      { path: 'assets/logo 圖片.png', binary: true, additions: 0, deletions: 0 },
      { path: 'new/name.ts', oldPath: 'old/name.ts', binary: false, additions: 4, deletions: 1 },
    ])
  })

  test('parseGitUnifiedDiff and mergeDiffFiles extract ranges, renames, deletions, binary and non-ASCII', () => {
    const unified = [
      'diff --git a/src/auth.ts b/src/auth.ts',
      'index 111..222 100644',
      '--- a/src/auth.ts',
      '+++ b/src/auth.ts',
      '@@ -10,0 +11,3 @@ export function login() {',
      '+const a = 1',
      '+const b = 2',
      '+const c = 3',
      '@@ -25 +28,2 @@ export function logout() {',
      '-old()',
      '+new1()',
      '+new2()',
      'diff --git a/old/legacy.ts b/old/legacy.ts',
      'deleted file mode 100644',
      '--- a/old/legacy.ts',
      '+++ /dev/null',
      '@@ -1,4 +0,0 @@',
      '-a',
      '-b',
      '-c',
      '-d',
      'diff --git "a/docs/\\344\\270\\255\\346\\226\\207.md" "b/docs/\\344\\270\\255\\346\\226\\207.md"',
      '--- "a/docs/\\344\\270\\255\\346\\226\\207.md"',
      '+++ "b/docs/\\344\\270\\255\\346\\226\\207.md"',
      '@@ -2 +2 @@',
      '-old',
      '+new',
      'diff --git a/assets/icon.png b/assets/icon.png',
      'Binary files a/assets/icon.png and b/assets/icon.png differ',
    ].join('\n')

    const hunks = parseGitUnifiedDiff(unified)
    const nameStatus = parseGitNameStatus(
      ['M', 'src/auth.ts', 'D', 'old/legacy.ts', 'M', 'docs/中文.md', 'M', 'assets/icon.png', ''].join('\0'),
    )
    const numstat = parseGitNumstat(
      ['5\t1\tsrc/auth.ts', '0\t4\told/legacy.ts', '1\t1\tdocs/中文.md', '-\t-\tassets/icon.png', ''].join('\0'),
    )

    const merged = mergeDiffFiles({ nameStatus, numstat, hunks })
    expect(merged).toEqual([
      {
        path: 'src/auth.ts',
        status: 'modified',
        binary: false,
        deleted: false,
        additions: 5,
        deletions: 1,
        addedRanges: [{ start: 11, end: 13 }, { start: 28, end: 29 }],
        deletedRanges: [{ start: 25, end: 25 }],
      },
      {
        path: 'old/legacy.ts',
        status: 'deleted',
        binary: false,
        deleted: true,
        additions: 0,
        deletions: 4,
        addedRanges: [],
        deletedRanges: [{ start: 1, end: 4 }],
      },
      {
        path: 'docs/中文.md',
        status: 'modified',
        binary: false,
        deleted: false,
        additions: 1,
        deletions: 1,
        addedRanges: [{ start: 2, end: 2 }],
        deletedRanges: [{ start: 2, end: 2 }],
      },
      {
        path: 'assets/icon.png',
        status: 'modified',
        binary: true,
        deleted: false,
        additions: 0,
        deletions: 0,
        addedRanges: [],
        deletedRanges: [],
      },
    ])
  })
})

describe('project rules (.omh/review.md) and path classification', () => {
  test('no rules file uses built-in general checks at medium risk', () => {
    const res = classifyFiles(['src/app.ts', 'README.md'])
    expect(res.risk).toBe('medium')
    expect(res.checks.map(c => c.name)).toEqual(BUILTIN_CHECKS.map(c => c.name))
    expect(res.files.every(f => f.risk === 'medium')).toBe(true)
  })

  test('parses table and bullet rules, check descriptions, precedence (higher risk wins), and warnings', () => {
    const md = `
# Review Rules
<!-- comment ignored -->

## Rules
| Pattern | Risk | Checks |
| --- | --- | --- |
| \`argocd/**\` | low | |
| \`argocd/prod/**\` | high | irreversible-operations, rollout-check |
| \`db/migrations/**\` | high | sql-pitfalls |
| \`bad/risk/**\` | extreme | security |
| \`../escape/**\` | high | security |

- \`docs/**\`: low
- \`src/auth/**\` -> high: security, test-authenticity
- malformed rule line without risk

## Checks
- \`sql-pitfalls\`: Watch for cross-database JOINs and table locks without concurrent index creation.

### rollout-check
Ensure rollback steps and feature flags exist.

## Unknown Section
ignored text
`
    const parsed = parseReviewRules(md)
    expect(parsed.warnings.length).toBeGreaterThanOrEqual(4)
    expect(parsed.warnings.some(w => w.includes('extreme'))).toBe(true)
    expect(parsed.warnings.some(w => w.includes('..'))).toBe(true)
    expect(parsed.warnings.some(w => w.includes('Unknown Section'))).toBe(true)

    // Single low-risk match stays low with no required checks.
    const lowOnly = classifyFiles(['argocd/dev/app.yaml'], parsed.rules)
    expect(lowOnly.risk).toBe('low')
    expect(lowOnly.checks).toEqual([])

    // Multiple rules match argocd/prod/app.yaml: high beats low!
    const overlap = classifyFiles(['argocd/prod/app.yaml', 'db/migrations/001.sql'], parsed.rules)
    expect(overlap.risk).toBe('high')
    expect(overlap.files[0]?.risk).toBe('high')
    expect(overlap.files[0]?.matchedPatterns).toEqual(['argocd/**', 'argocd/prod/**'])
    expect(overlap.checks.find(c => c.name === 'sql-pitfalls')?.description).toContain('cross-database JOINs')
    expect(overlap.checks.find(c => c.name === 'rollout-check')?.description).toContain('rollback steps')
  })

  test('glob matching resists catastrophic backtracking', () => {
    const start = performance.now()
    const matched = matchGlob('a*a*a*a*a*a*a*a*a*b', `${'a'.repeat(80)}c`)
    const elapsed = performance.now() - start
    expect(matched).toBe(false)
    expect(elapsed).toBeLessThan(50)
    expect(matchGlob('**/*.ts', 'a/b/c.ts')).toBe(true)
    expect(matchGlob('**/*.ts', 'root.ts')).toBe(true)
  })
})

describe('reviewer JSON extraction, validation and recheck', () => {
  test('extractJson handles fenced blocks, surrounding prose, malformed JSON and size limit', () => {
    const fenced = 'Here is my review:\n```json\n{"ok": 1}\n```\nThanks!'
    expect(extractJson(fenced)).toEqual({ ok: true, value: { ok: 1 } })

    const prose = 'Summary: {"a": "b {not close}"} done.'
    expect(extractJson(prose)).toEqual({ ok: true, value: { a: 'b {not close}' } })

    const bad = '```json\n{broken}\n```'
    const badRes = extractJson(bad)
    expect(badRes.ok).toBe(false)
    if (!badRes.ok) expect(badRes.errors[0]).toContain('invalid JSON')

    const huge = 'x'.repeat(MAX_REVIEWER_JSON_CHARS + 10)
    const hugeRes = extractJson(huge)
    expect(hugeRes.ok).toBe(false)
    if (!hugeRes.ok) expect(hugeRes.errors[0]).toContain('character limit')
  })

  test('validateStage1, validateStage2, validateRecheck return precise errors on malformed input', () => {
    const s1Bad = validateStage1({
      prType: '',
      dataFlow: ['only one'],
      findings: [{ id: 'F1', severity: 'info', title: '', detail: 'x', citation: { file: '', line: 0 } }],
      mustRead: [],
    })
    expect(s1Bad.ok).toBe(false)
    if (!s1Bad.ok) {
      expect(s1Bad.errors.some(e => e.includes('prType'))).toBe(true)
      expect(s1Bad.errors.some(e => e.includes('dataFlow'))).toBe(true)
      expect(s1Bad.errors.some(e => e.includes('findings[0].severity'))).toBe(true)
      expect(s1Bad.errors.some(e => e.includes('findings[0].citation.line'))).toBe(true)
      expect(s1Bad.errors.some(e => e.includes('mustRead'))).toBe(true)
    }

    const s2Bad = validateStage2({
      evidenceCompleteness: 'unknown',
      mismatches: 'nope',
      missingEvidence: [''],
      replyQuestions: ['q1', 'q2', 'q3', 'q4'],
    })
    expect(s2Bad.ok).toBe(false)
    if (!s2Bad.ok) {
      expect(s2Bad.errors.some(e => e.includes('evidenceCompleteness'))).toBe(true)
      expect(s2Bad.errors.some(e => e.includes('replyQuestions'))).toBe(true)
    }

    const rcBad = validateRecheck({
      decisions: [{ findingId: 'F1', verdict: 'ignore', reason: '' }],
    })
    expect(rcBad.ok).toBe(false)
    if (!rcBad.ok) {
      expect(rcBad.errors.some(e => e.includes('verdict'))).toBe(true)
      expect(rcBad.errors.some(e => e.includes('reason'))).toBe(true)
    }
  })

  test('applyRecheck keeps, downgrades, removes red findings and warns on unmatched decisions', () => {
    const findings: ReviewFinding[] = [
      { id: 'R1', severity: 'red', title: 'SQL injection', detail: 'unsanitized', citation: { file: 'a.ts', line: 10 } },
      { id: 'R2', severity: 'red', title: 'Race condition', detail: 'maybe', citation: { file: 'a.ts', line: 20 } },
      { id: 'R3', severity: 'red', title: 'False alarm', detail: 'no evidence', citation: { file: 'a.ts', line: 30 } },
      { id: 'Y1', severity: 'yellow', title: 'Style note', detail: 'minor', citation: { file: 'a.ts', line: 40 } },
    ]
    const recheck = validateRecheck({
      decisions: [
        { findingId: 'R1', verdict: 'keep', reason: 'confirmed in handler' },
        { findingId: 'R2', verdict: 'downgrade', reason: 'mitigated by caller lock' },
        { findingId: 'R3', verdict: 'remove', reason: 'dead branch' },
        { findingId: 'UNKNOWN', verdict: 'remove', reason: 'typo' },
      ],
    })
    expect(recheck.ok).toBe(true)
    if (!recheck.ok) return

    const applied = applyRecheck(findings, recheck.value)
    expect(applied.kept).toEqual(['R1'])
    expect(applied.downgraded).toEqual([{ id: 'R2', reason: 'mitigated by caller lock' }])
    expect(applied.removed).toEqual([{ id: 'R3', reason: 'dead branch' }])
    expect(applied.findings.map(f => `${f.id}:${f.severity}`)).toEqual(['R1:red', 'R2:yellow', 'Y1:yellow'])
    expect(applied.warnings.some(w => w.includes('UNKNOWN'))).toBe(true)
  })

  test('validateStage1 and validateStage2 handle decisions: missing, empty, valid, too many, malformed', () => {
    const makeDecision = (n: number): ReviewDecision => ({
      id: `D${n}`,
      title: `Decision ${n}`,
      chosen: `Chose A${n}`,
      alternative: `Alternative B${n}`,
      affected: `Paid users ${n}`,
      whyHuman: `Product tradeoff ${n}`,
      citation: { file: 'src/route.ts', line: 10 + n },
      lean: `AI leans toward A${n}`,
    })

    const baseS1 = {
      prType: 'feature',
      dataFlow: ['step 1', 'step 2', 'step 3'],
      findings: [],
      mustRead: [{ citation: { file: 'src/route.ts', line: 10 }, reason: 'core' }],
    }
    const baseS2 = {
      evidenceCompleteness: 'complete',
      mismatches: [],
      missingEvidence: [],
      replyQuestions: [],
    }

    // Missing decisions field: [] in stage 1, undefined in stage 2.
    const s1Missing = validateStage1(baseS1)
    expect(s1Missing.ok).toBe(true)
    if (s1Missing.ok) expect(s1Missing.value.decisions).toEqual([])

    const s2Missing = validateStage2(baseS2)
    expect(s2Missing.ok).toBe(true)
    if (s2Missing.ok) expect(s2Missing.value.decisions).toBeUndefined()

    // Empty array is valid in both; stage 2 keeps [] (distinct from undefined).
    const s1Empty = validateStage1({ ...baseS1, decisions: [] })
    expect(s1Empty.ok).toBe(true)
    if (s1Empty.ok) expect(s1Empty.value.decisions).toEqual([])

    const s2Empty = validateStage2({ ...baseS2, decisions: [] })
    expect(s2Empty.ok).toBe(true)
    if (s2Empty.ok) expect(s2Empty.value.decisions).toEqual([])

    // Exact limits pass: 5 in stage 1, 3 in stage 2.
    const s1Max = validateStage1({ ...baseS1, decisions: [1, 2, 3, 4, 5].map(makeDecision) })
    expect(s1Max.ok).toBe(true)
    if (s1Max.ok) expect(s1Max.value.decisions).toHaveLength(STAGE1_MAX_DECISIONS)

    const s2Max = validateStage2({ ...baseS2, decisions: [1, 2, 3].map(makeDecision) })
    expect(s2Max.ok).toBe(true)
    if (s2Max.ok) expect(s2Max.value.decisions).toHaveLength(STAGE2_MAX_DECISIONS)

    // Exceeding limits fails with an error naming the limit.
    const s1TooMany = validateStage1({ ...baseS1, decisions: [1, 2, 3, 4, 5, 6].map(makeDecision) })
    expect(s1TooMany.ok).toBe(false)
    if (!s1TooMany.ok) expect(s1TooMany.errors.some(e => e.includes('decisions') && e.includes('5'))).toBe(true)

    const s2TooMany = validateStage2({ ...baseS2, decisions: [1, 2, 3, 4].map(makeDecision) })
    expect(s2TooMany.ok).toBe(false)
    if (!s2TooMany.ok) expect(s2TooMany.errors.some(e => e.includes('decisions') && e.includes('3'))).toBe(true)

    // Present but malformed: non-array, missing fields, duplicate id.
    const s1NonArray = validateStage1({ ...baseS1, decisions: 'nope' })
    expect(s1NonArray.ok).toBe(false)
    if (!s1NonArray.ok) expect(s1NonArray.errors.some(e => e.includes('decisions: must be an array'))).toBe(true)

    const s2Malformed = validateStage2({
      ...baseS2,
      decisions: [
        { id: '', title: '', chosen: '', alternative: '', affected: '', whyHuman: '', citation: { file: '', line: 0 }, lean: '' },
        makeDecision(1),
        { ...makeDecision(1), title: 'Duplicate ID' },
      ],
    })
    expect(s2Malformed.ok).toBe(false)
    if (!s2Malformed.ok) {
      expect(s2Malformed.errors.some(e => e.includes('decisions[0].id'))).toBe(true)
      expect(s2Malformed.errors.some(e => e.includes('decisions[0].title'))).toBe(true)
      expect(s2Malformed.errors.some(e => e.includes('decisions[0].chosen'))).toBe(true)
      expect(s2Malformed.errors.some(e => e.includes('decisions[0].alternative'))).toBe(true)
      expect(s2Malformed.errors.some(e => e.includes('decisions[0].affected'))).toBe(true)
      expect(s2Malformed.errors.some(e => e.includes('decisions[0].whyHuman'))).toBe(true)
      expect(s2Malformed.errors.some(e => e.includes('decisions[0].citation.file'))).toBe(true)
      expect(s2Malformed.errors.some(e => e.includes('decisions[0].lean'))).toBe(true)
      expect(s2Malformed.errors.some(e => e.includes('decisions[2].id') && e.includes('duplicate'))).toBe(true)
    }
  })
})

describe('line checks (async citation verification)', () => {
  const prFiles: DiffFile[] = [
    {
      path: 'src/auth.ts',
      status: 'modified',
      binary: false,
      deleted: false,
      additions: 10,
      deletions: 2,
      addedRanges: [{ start: 1, end: 10 }],
      deletedRanges: [{ start: 5, end: 6 }],
    },
    {
      path: 'src/deleted.ts',
      status: 'deleted',
      binary: false,
      deleted: true,
      additions: 0,
      deletions: 5,
      addedRanges: [],
      deletedRanges: [{ start: 1, end: 5 }],
    },
  ]

  const headFiles: Record<string, string | { lineCount: number }> = {
    'src/auth.ts': Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n') + '\n',
    'src/existing.ts': { lineCount: 15 },
  }
  const baseFiles: Record<string, string | { lineCount: number }> = {
    'src/auth.ts': { lineCount: 12 },
    'src/deleted.ts': 'a\nb\nc\nd\ne\n',
  }

  const reader: FileReader = async (path, version) =>
    (version === 'head' ? headFiles[path] : baseFiles[path]) ?? null

  test('blocks invented files, out-of-range lines, unmarked existing files, absolute paths and ..', async () => {
    const findings: ReviewFinding[] = [
      { id: 'OK-PR', severity: 'red', title: 'ok pr', detail: 'd', citation: { file: 'src/auth.ts', line: 5, endLine: 20 } },
      { id: 'OK-REL', severity: 'yellow', title: 'ok related', detail: 'd', citation: { file: 'src/existing.ts', line: 10, scope: 'related' } },
      { id: 'OK-DEL', severity: 'yellow', title: 'ok deleted', detail: 'd', citation: { file: 'src/deleted.ts', line: 3, scope: 'deleted' } },
      { id: 'BAD-INVENTED', severity: 'red', title: 'invented', detail: 'd', citation: { file: 'src/ghost.ts', line: 1, scope: 'related' } },
      { id: 'BAD-RANGE', severity: 'red', title: 'oob', detail: 'd', citation: { file: 'src/auth.ts', line: 21 } },
      { id: 'BAD-UNMARKED', severity: 'yellow', title: 'unmarked existing', detail: 'd', citation: { file: 'src/existing.ts', line: 5 } },
      { id: 'BAD-ABS', severity: 'red', title: 'abs', detail: 'd', citation: { file: '/etc/passwd', line: 1, scope: 'related' } },
      { id: 'BAD-TRAV', severity: 'red', title: 'trav', detail: 'd', citation: { file: 'src/../secret.ts', line: 1, scope: 'related' } },
      { id: 'BAD-DEL-AS-PR', severity: 'yellow', title: 'del as pr', detail: 'd', citation: { file: 'src/deleted.ts', line: 2 } },
    ]

    const { verified, rejected } = await verifyFindings(findings, prFiles, reader)
    expect(verified.map(f => `${f.id}:${f.verifiedVersion}`)).toEqual([
      'OK-PR:head',
      'OK-REL:head',
      'OK-DEL:base',
    ])
    expect(rejected.map(r => r.finding.id)).toEqual([
      'BAD-INVENTED',
      'BAD-RANGE',
      'BAD-UNMARKED',
      'BAD-ABS',
      'BAD-TRAV',
      'BAD-DEL-AS-PR',
    ])
    expect(rejected.find(r => r.finding.id === 'BAD-UNMARKED')?.reason).toContain('scope: "related"')
    expect(rejected.find(r => r.finding.id === 'BAD-DEL-AS-PR')?.reason).toContain('scope: "deleted"')
    expect(rejected.find(r => r.finding.id === 'BAD-ABS')?.reason).toContain('absolute')
    expect(rejected.find(r => r.finding.id === 'BAD-TRAV')?.reason).toContain('..')
  })

  test('verifyCitation and verifyReadingMap handle ranges', async () => {
    const ok = await verifyCitation({ file: 'src/auth.ts', line: 1, endLine: 20 }, prFiles, reader)
    expect(ok.ok).toBe(true)

    const mapRes = await verifyReadingMap(
      [
        { citation: { file: 'src/auth.ts', line: 1, endLine: 10 }, reason: 'core logic' },
        { citation: { file: 'src/auth.ts', line: 1, endLine: 99 }, reason: 'bad range' },
      ],
      prFiles,
      reader,
    )
    expect(mapRes.verified).toHaveLength(1)
    expect(mapRes.rejected).toHaveLength(1)
  })

  test('verifyDecisions verifies pr/related/deleted citations and rejects invalid ones', async () => {
    const makeDec = (id: string, citation: ReviewDecision['citation']): ReviewDecision => ({
      id,
      title: `Title ${id}`,
      chosen: 'A',
      alternative: 'B',
      affected: 'users',
      whyHuman: 'tradeoff',
      citation,
      lean: 'LEAN_SECRET',
    })
    const decisions: ReviewDecision[] = [
      makeDec('D-PR', { file: 'src/auth.ts', line: 2, endLine: 10 }),
      makeDec('D-REL', { file: 'src/existing.ts', line: 5, scope: 'related' }),
      makeDec('D-DEL', { file: 'src/deleted.ts', line: 2, scope: 'deleted' }),
      makeDec('D-OOB', { file: 'src/auth.ts', line: 99 }),
      makeDec('D-GHOST', { file: 'src/missing.ts', line: 1, scope: 'related' }),
      makeDec('D-TRAV', { file: '../secret.ts', line: 1, scope: 'related' }),
    ]
    const { verified, rejected } = await verifyDecisions(decisions, prFiles, reader)
    expect(verified.map(d => `${d.id}:${d.verifiedVersion}`)).toEqual([
      'D-PR:head',
      'D-REL:head',
      'D-DEL:base',
    ])
    expect(rejected.map(r => r.decision.id)).toEqual(['D-OOB', 'D-GHOST', 'D-TRAV'])
    expect(rejected.find(r => r.decision.id === 'D-OOB')?.reason).toContain('out of range')
    expect(rejected.find(r => r.decision.id === 'D-TRAV')?.reason).toContain('..')
  })
})

describe('recommended actions and brief rendering', () => {
  test('computes every recommended action branch with first-match priority', () => {
    // 1. Any verified red finding -> 先退回作者 (beats decisions and missing description).
    expect(
      computeRecommendedAction({
        verifiedRedCount: 1,
        decisionCount: 2,
        descriptionAvailable: false,
      }),
    ).toBe('先退回作者')

    // 2. Any decision (with no red) -> 需要你決定 (beats missing description / incomplete).
    expect(
      computeRecommendedAction({
        verifiedRedCount: 0,
        decisionCount: 1,
        descriptionAvailable: false,
        incomplete: true,
      }),
    ).toBe('需要你決定')

    // 3. Insufficient evidence conditions (with no red and no decisions) -> 資訊不足，先補證據.
    expect(
      computeRecommendedAction({
        verifiedRedCount: 0,
        decisionCount: 0,
        descriptionAvailable: true,
        evidenceCompleteness: 'partial',
        missingEvidenceCount: 1,
      }),
    ).toBe('資訊不足，先補證據')

    expect(
      computeRecommendedAction({
        verifiedRedCount: 0,
        decisionCount: 0,
        descriptionAvailable: false,
      }),
    ).toBe('資訊不足，先補證據')

    expect(
      computeRecommendedAction({
        verifiedRedCount: 0,
        decisionCount: 0,
        rejectedRedCount: 1,
        descriptionAvailable: true,
        evidenceCompleteness: 'complete',
      }),
    ).toBe('資訊不足，先補證據')

    expect(
      computeRecommendedAction({
        verifiedRedCount: 0,
        decisionCount: 0,
        incomplete: true,
        descriptionAvailable: true,
        evidenceCompleteness: 'complete',
      }),
    ).toBe('資訊不足，先補證據')

    // 4. Otherwise -> 沒有需要你決定的事.
    expect(
      computeRecommendedAction({
        verifiedRedCount: 0,
        decisionCount: 0,
        descriptionAvailable: true,
        evidenceCompleteness: 'complete',
        missingEvidenceCount: 0,
      }),
    ).toBe('沒有需要你決定的事')
  })

  test('exact snapshot of a full rendered brief from a realistic fixture', () => {
    const leanMarker = 'UNIQUE_LEAN_MARKER_9911'
    const fixture: BriefInput = {
      prType: 'feature',
      risk: 'high',
      descriptionAvailable: true,
      evidenceCompleteness: 'partial',
      reviewedScope: ['src/auth/session.ts', 'src/api/login.ts', 'src/auth/session.test.ts'],
      notReviewedScope: ['執行期 Redis 設定', '既有 middleware 呼叫端'],
      decisions: [
        {
          id: 'D1',
          title: 'Cookie SameSite 從 Strict 放寬為 Lax',
          chosen: '改用 Lax 以支援外部 SSO 跳轉登入',
          alternative: '維持 Strict 並在回調頁做二次導向',
          affected: '所有瀏覽器登入使用者與 CSRF 防護邊界',
          whyHuman: 'repo 內無產品安全政策可判斷是否接受放寬',
          citation: { file: 'src/api/login.ts', line: 44 },
          lean: `${leanMarker}_D1`,
        },
      ],
      dataFlow: [
        'POST /api/login 驗證帳密後呼叫 createSession(userId, ttl)',
        'createSession 將 session token 寫入 Redis 並回傳 Set-Cookie 標頭',
        '受保護端點透過 verifySession 讀取 cookie 並查表驗證權限',
      ],
      mismatches: [
        {
          summary: 'Cookie SameSite 從 Strict 放寬為 Lax，PR 描述未提及',
          citation: { file: 'src/api/login.ts', line: 44 },
        },
      ],
      missingEvidence: ['未附上既有 session 在新版部署後的相容性測試結果'],
      findings: [
        {
          id: 'R1',
          severity: 'red',
          title: 'Session token 缺少常數時間比對',
          detail: '直接以 === 比對簽章字串，可能暴露時序側通道。',
          citation: { file: 'src/auth/session.ts', line: 42, endLine: 48 },
        },
        {
          id: 'Y1',
          severity: 'yellow',
          title: 'TTL 上限未檢查外部設定',
          detail: '若環境變數 SESSION_TTL 為負數或 0，session 將永不過期。',
          citation: { file: 'src/auth/session.ts', line: 19 },
          needsAuthorEvidence: true,
        },
        {
          id: 'Y2',
          severity: 'yellow',
          title: '舊版撤銷邏輯已移除',
          detail: '原 revokeAllSessions 呼叫被刪除，確認是否改由背景排程清理。',
          citation: { file: 'src/auth/legacy.ts', line: 12, scope: 'deleted' },
          needsAuthorEvidence: true,
        },
      ],
      mustRead: [
        { citation: { file: 'src/auth/session.ts', line: 35, endLine: 60 }, reason: '新簽章驗證與 TTL 處理核心' },
        { citation: { file: 'src/api/login.ts', line: 38, endLine: 52 }, reason: 'Set-Cookie 屬性變更處' },
      ],
      skippable: [
        { file: 'src/auth/session.test.ts', reason: '僅更新既有測試的 fixture 欄位' },
      ],
      replyQuestions: [
        'src/api/login.ts:44 將 SameSite 改為 Lax 是否為預期變更？若否請維持 Strict。',
        '是否能補充既有 Redis session 在升級後的相容性驗證結果？',
      ],
    }

    const rendered = renderBrief(fixture)
    expect(rendered.action).toBe('先退回作者')
    expect(rendered.truncated).toBe(false)
    expect(rendered.brief).not.toContain(leanMarker)
    expect(rendered.homework).not.toContain(leanMarker)
    expect(rendered.fullFindings).not.toContain(leanMarker)

    const expectedHomework = `感謝提交這個 PR，以下幾點想請你協助確認或調整：
- [需修正] \`src/auth/session.ts:42-48\` **Session token 缺少常數時間比對**：直接以 === 比對簽章字串，可能暴露時序側通道。
- [建議確認] \`src/auth/session.ts:19\` **TTL 上限未檢查外部設定**：若環境變數 SESSION_TTL 為負數或 0，session 將永不過期。（請補充舉證）
- [建議確認] \`src/auth/legacy.ts:12\` (已刪除/base) **舊版撤銷邏輯已移除**：原 revokeAllSessions 呼叫被刪除，確認是否改由背景排程清理。（請補充舉證）
- [請補充舉證] 未附上既有 session 在新版部署後的相容性測試結果
- [想請教] src/api/login.ts:44 將 SameSite 改為 Lax 是否為預期變更？若否請維持 Strict。
- [想請教] 是否能補充既有 Redis session 在升級後的相容性驗證結果？`

    expect(rendered.homework).toBe(expectedHomework)

    const expected = `# PR 審查簡報

## 1. 需要你決定
**1. Cookie SameSite 從 Strict 放寬為 Lax**（\`src/api/login.ts:44\`）
- 選擇：改用 Lax 以支援外部 SSO 跳轉登入；另一條路：維持 Strict 並在回調頁做二次導向
- 影響：所有瀏覽器登入使用者與 CSRF 防護邊界
- 為何需人工判斷：repo 內無產品安全政策可判斷是否接受放寬

## 2. 給作者的功課
${expectedHomework}

## 3. 決策卡
| 欄位 | 內容 |
|---|---|
| 類型 | feature |
| 風險 | 高 (high) |
| 建議動作 | 先退回作者 |
| 需要你決定 | 1 項 |
| 舉證完整度 | 部分完整 |
| 已檢視範圍 | src/auth/session.ts、src/api/login.ts、src/auth/session.test.ts |
| 未檢視範圍 | 執行期 Redis 設定、既有 middleware 呼叫端 |

## 4. 實際資料流與語意落差
1. POST /api/login 驗證帳密後呼叫 createSession(userId, ttl)
2. createSession 將 session token 寫入 Redis 並回傳 Set-Cookie 標頭
3. 受保護端點透過 verifySession 讀取 cookie 並查表驗證權限
- 未提及的行為變更：Cookie SameSite 從 Strict 放寬為 Lax，PR 描述未提及 (\`src/api/login.ts:44\`)

## 5. 最小閱讀地圖
- 必讀：\`src/auth/session.ts:35-60\` — 新簽章驗證與 TTL 處理核心
- 必讀：\`src/api/login.ts:38-52\` — Set-Cookie 屬性變更處
- 可略過：\`src/auth/session.test.ts\` — 僅更新既有測試的 fixture 欄位`

    expect(rendered.brief).toBe(expected)
    expect(rendered.fullFindings).toContain('## 需要你決定')
    expect(rendered.fullFindings).toContain('Cookie SameSite 從 Strict 放寬為 Lax')
  })

  test('renders 0 and 3 decisions, decisionsNote, empty homework, rejected decisions, and keeps recheck status outside homework', () => {
    const leanMarker = 'NEVER_LEAK_THIS_LEAN_7742'
    // 0 decisions, no homework -> empty homework string, NO_DECISIONS_NOTICE.
    const zero = renderBrief({
      prType: 'chore',
      risk: 'low',
      descriptionAvailable: true,
      evidenceCompleteness: 'complete',
      reviewedScope: ['src/a.ts'],
      notReviewedScope: [],
      decisions: [],
      decisionsNote: '未對照 PR 描述',
      dataFlow: ['step 1', 'step 2', 'step 3'],
      findings: [],
      mustRead: [{ citation: { file: 'src/a.ts', line: 1 }, reason: 'main' }],
      skippable: [],
    })
    expect(zero.action).toBe('沒有需要你決定的事')
    expect(zero.homework).toBe('')
    expect(zero.brief).toContain(NO_DECISIONS_NOTICE)
    expect(zero.brief).toContain('註：未對照 PR 描述')
    expect(zero.brief).toContain('| 需要你決定 | 0 項 |')

    // 3 decisions + rejected decision + failed recheck on red finding.
    const threeDecisions: ReviewDecision[] = [1, 2, 3].map(n => ({
      id: `D${n}`,
      title: `決定項目 ${n}`,
      chosen: `選擇 ${n}`,
      alternative: `替代 ${n}`,
      affected: `影響範圍 ${n}`,
      whyHuman: `無法由 repo 判斷 ${n}`,
      citation: { file: `src/d${n}.ts`, line: n * 10 },
      lean: `${leanMarker}_${n}`,
    }))
    const withThree = renderBrief({
      prType: 'feature',
      risk: 'medium',
      descriptionAvailable: true,
      evidenceCompleteness: 'complete',
      reviewedScope: ['src/d1.ts', 'src/d2.ts', 'src/d3.ts'],
      notReviewedScope: [],
      decisions: threeDecisions,
      rejectedDecisions: [
        {
          decision: {
            id: 'D-BAD',
            title: '無效引用決定',
            chosen: 'c',
            alternative: 'a',
            affected: 'u',
            whyHuman: 'w',
            citation: { file: 'src/ghost.ts', line: 99 },
            lean: `${leanMarker}_REJECTED`,
          },
          reason: "file 'src/ghost.ts' is not in the PR diff",
        },
      ],
      dataFlow: ['step 1', 'step 2', 'step 3'],
      findings: [
        {
          id: 'R1',
          severity: 'red',
          title: 'Red issue',
          detail: 'Must fix',
          citation: { file: 'src/d1.ts', line: 5 },
        },
      ],
      recheck: { status: 'skipped', reason: 'no second reviewer available' },
      mustRead: [{ citation: { file: 'src/d1.ts', line: 1 }, reason: 'core' }],
      skippable: [],
    })

    expect(withThree.action).toBe('先退回作者')
    expect(withThree.brief).toContain('| 需要你決定 | 3 項 |')
    expect(withThree.brief).toContain('**1. 決定項目 1**')
    expect(withThree.brief).toContain('**2. 決定項目 2**')
    expect(withThree.brief).toContain('**3. 決定項目 3**')
    // Recheck status appears under the decision card, never inside the copyable homework section.
    expect(withThree.brief).toContain('紅燈未經複查（no second reviewer available）')
    expect(withThree.homework).not.toContain('複查')
    const homeworkSection = withThree.brief.split('## 2. 給作者的功課')[1]!.split('## 3. 決策卡')[0]!
    expect(homeworkSection).not.toContain('複查')
    // Rejected decision is counted in 未檢視範圍 and listed in fullFindings, without leaking lean.
    expect(withThree.brief).toContain('1 項引用無效未列入驗證結果')
    expect(withThree.fullFindings).toContain('[決定] 無效引用決定')
    expect(withThree.brief).not.toContain(leanMarker)
    expect(withThree.homework).not.toContain(leanMarker)
    expect(withThree.fullFindings).not.toContain(leanMarker)
  })

  test('missing PR description shows exact required notice and recommends gathering evidence', () => {
    const res = renderBrief({
      prType: 'bugfix',
      risk: 'low',
      descriptionAvailable: false,
      reviewedScope: ['src/fix.ts'],
      notReviewedScope: [],
      dataFlow: ['step 1', 'step 2', 'step 3'],
      findings: [],
      mustRead: [{ citation: { file: 'src/fix.ts', line: 1, endLine: 10 }, reason: 'main fix' }],
      skippable: [],
    })
    expect(res.action).toBe('資訊不足，先補證據')
    expect(res.brief).toContain(MISSING_DESCRIPTION_NOTICE)
  })

  test('renderRawFallback labels output as unverified, sanitizes hostile fence/ANSI/bidi, and enforces limits', () => {
    const hostileRaw = [
      '\x1b[31mFAKE RED\x1b[0m \u202Ereversed',
      '```',
      '## Forged Heading',
      '````',
      ...Array.from({ length: 120 }, (_, i) => `raw line ${i + 1} ${'x'.repeat(200)}`),
    ].join('\n')

    const res = renderRawFallback({
      stage: 'stage1',
      rawText: hostileRaw,
      errors: ['dataFlow: must have at least 3 items', 'mustRead: must have 1 to 3 items'],
      risk: 'high',
      reviewedScope: ['src/a.ts'],
    })

    expect(res.action).toBe('資訊不足，先補證據')
    expect(res.homework).toBe('')
    expect(res.brief).toContain('未驗證')
    expect(res.brief).toContain('`````') // fence longer than 4 backticks inside raw text
    expect(res.brief).not.toContain('\x1b[31m')
    expect(res.brief).not.toContain('\u202E')
    expect(res.brief.split('\n').length).toBeLessThanOrEqual(BRIEF_MAX_LINES)
    expect(res.brief.length).toBeLessThanOrEqual(BRIEF_MAX_CHARS)
    expect(res.truncated).toBe(true)
    expect(res.fullFindings).toContain('raw line 120')
  })

  test('hostile reviewer/PR text in decisions and findings cannot forge headings, tables, links, fences, HTML, control, bidi or ANSI', () => {
    const hostile =
      '\x1b[31mred\x1b[0m\u202E\x00\x07<script>alert(1)</script>[click](https://evil.example)\n## 99. Forged Section\n| a | b |\n```ts\nboom()\n```'
    const clean = sanitizeInline(hostile)
    expect(clean).not.toContain('\n')
    expect(clean).not.toContain('\x1b')
    expect(clean).not.toContain('\u202E')
    expect(clean).not.toContain('\x00')
    expect(clean).not.toContain('<script>')
    expect(clean).not.toContain('```')
    expect(clean).not.toContain('](')
    expect(clean).toContain('&lt;script&gt;')

    const res = renderBrief({
      prType: `feat\n| forged | row |`,
      risk: 'medium',
      descriptionAvailable: true,
      evidenceCompleteness: 'complete',
      reviewedScope: [hostile],
      notReviewedScope: [],
      decisions: [
        {
          id: 'D1',
          title: hostile,
          chosen: hostile,
          alternative: hostile,
          affected: hostile,
          whyHuman: hostile,
          citation: { file: 'src/a.ts', line: 1 },
          lean: 'LEAN_HOSTILE_SECRET',
        },
      ],
      decisionsNote: hostile,
      dataFlow: [hostile, 'step 2', 'step 3'],
      findings: [
        {
          id: 'Y1',
          severity: 'yellow',
          title: hostile,
          detail: 'a'.repeat(500),
          citation: { file: 'src/a.ts', line: 1 },
        },
      ],
      mustRead: [{ citation: { file: 'src/a.ts', line: 1 }, reason: hostile }],
      skippable: [],
      replyQuestions: [hostile],
    })
    const headings = res.brief.split('\n').filter(l => l.startsWith('## '))
    expect(headings).toEqual([
      '## 1. 需要你決定',
      '## 2. 給作者的功課',
      '## 3. 決策卡',
      '## 4. 實際資料流與語意落差',
      '## 5. 最小閱讀地圖',
    ])
    for (const out of [res.brief, res.homework, res.fullFindings]) {
      expect(out).not.toContain('<script>')
      expect(out).not.toContain('\x1b')
      expect(out).not.toContain('\u202E')
      expect(out).not.toContain('```')
      expect(out).not.toContain('](')
      expect(out).not.toContain('LEAN_HOSTILE_SECRET')
    }
  })

  test('decisions survive trimming with many findings and very long fields, keeping limits and full untrimmed homework', () => {
    const leanMarker = 'LEAN_OVERFLOW_SECRET_5512'
    const decisions: ReviewDecision[] = [1, 2, 3].map(n => ({
      id: `D${n}`,
      title: `核心決策 ${n} ${'長標題'.repeat(40)}`,
      chosen: `選了方案 A${n} ${'細節'.repeat(120)}`,
      alternative: `另一條路 B${n} ${'替代'.repeat(120)}`,
      affected: `受影響對象 ${n} ${'對象'.repeat(120)}`,
      whyHuman: `需要人判斷 ${n} ${'原因'.repeat(120)}`,
      citation: { file: `src/dec_${n}.ts`, line: n * 5 },
      lean: `${leanMarker}_${n}`,
    }))
    const reds: ReviewFinding[] = Array.from({ length: 35 }, (_, i) => ({
      id: `R${i + 1}`,
      severity: 'red',
      title: `Critical bug #${i + 1}`,
      detail: `Detailed explanation for critical issue number ${i + 1} with extra context to push size over one page.`,
      citation: { file: `src/module_${i + 1}.ts`, line: i + 10 },
    }))
    const yellows: ReviewFinding[] = Array.from({ length: 20 }, (_, i) => ({
      id: `Y${i + 1}`,
      severity: 'yellow',
      title: `Warning #${i + 1}`,
      detail: `Non-critical observation #${i + 1}.`,
      citation: { file: `src/warn_${i + 1}.ts`, line: 5 },
    }))
    const skippable = Array.from({ length: 30 }, (_, i) => ({
      file: `src/generated/file_${i + 1}.ts`,
      reason: 'auto-generated fixture',
    }))

    const res = renderBrief({
      prType: 'refactor',
      risk: 'high',
      descriptionAvailable: true,
      evidenceCompleteness: 'complete',
      reviewedScope: ['src/**'],
      notReviewedScope: ['scripts/**'],
      decisions,
      dataFlow: ['step 1', 'step 2', 'step 3', 'step 4'],
      missingEvidence: [`Missing benchmark result ${'for the hot path '.repeat(30)}`],
      findings: [...reds, ...yellows],
      mustRead: [{ citation: { file: 'src/module_1.ts', line: 10 }, reason: 'entry point' }],
      skippable,
      replyQuestions: ['Question 1?', 'Question 2?'],
    })

    expect(res.action).toBe('先退回作者')
    expect(res.truncated).toBe(true)
    expect(res.brief.split('\n').length).toBeLessThanOrEqual(BRIEF_MAX_LINES)
    expect(res.brief.length).toBeLessThanOrEqual(BRIEF_MAX_CHARS)
    // All 3 decisions survive trimming.
    expect(res.brief).toContain('**1. 核心決策 1')
    expect(res.brief).toContain('**2. 核心決策 2')
    expect(res.brief).toContain('**3. 核心決策 3')
    // Decision card survives intact.
    expect(res.brief).toContain('## 3. 決策卡')
    expect(res.brief).toContain('| 建議動作 | 先退回作者 |')
    expect(res.brief).toContain('| 需要你決定 | 3 項 |')
    // Overflow red findings are explicitly counted and never dropped silently.
    expect(res.omitted.red).toBeGreaterThan(0)
    expect(res.brief).toContain(`另有 ${res.omitted.red} 項紅燈超出單頁上限`)
    // Untrimmed homework contains all 35 reds, all 20 yellows, missing evidence, and questions in order.
    expect(res.homework).toContain('Critical bug #35')
    expect(Math.max(...res.homework.split('\n').map(l => l.length))).toBeGreaterThan(300) // not cut like the brief's copy
    expect(res.homework).toContain('Warning #20')
    expect(res.homework).toContain('Missing benchmark result')
    expect(res.homework).toContain('Question 2?')
    expect(res.homework.indexOf('Critical bug #1')).toBeLessThan(res.homework.indexOf('Warning #1'))
    expect(res.homework.indexOf('Warning #20')).toBeLessThan(res.homework.indexOf('Missing benchmark result'))
    expect(res.homework.indexOf('Missing benchmark result')).toBeLessThan(res.homework.indexOf('Question 1?'))
    // All 35 red findings and 20 yellow findings are present in fullFindings.
    expect(res.fullFindings).toContain('Critical bug #35')
    expect(res.fullFindings).toContain('Warning #20')
    expect(res.fullFindings).toContain('file_30.ts')
    // Lean never appears anywhere.
    expect(res.brief).not.toContain(leanMarker)
    expect(res.homework).not.toContain(leanMarker)
    expect(res.fullFindings).not.toContain(leanMarker)
  })
})

describe('hostile diffs and reviewer output', () => {
  test('hunk content that looks like a diff header cannot rename a file or flag it', () => {
    const diff = [
      'diff --git a/q.sql b/q.sql',
      '--- a/q.sql',
      '+++ b/q.sql',
      '@@ -1,2 +0,0 @@',
      '--- old comment',
      '--- /dev/null',
      '@@ -4,0 +3 @@ keep',
      '+++ b/evil.ts',
      '\\ No newline at end of file',
      'diff --git a/b.ts b/b.ts',
      '--- a/b.ts',
      '+++ b/b.ts',
      '@@ -1 +1 @@',
      '-x',
      '+y',
    ].join('\n')
    expect(parseGitUnifiedDiff(diff)).toEqual([
      { path: 'q.sql', binary: false, deleted: false, added: false, addedRanges: [{ start: 3, end: 3 }], deletedRanges: [{ start: 1, end: 2 }] },
      { path: 'b.ts', binary: false, deleted: false, added: false, addedRanges: [{ start: 1, end: 1 }], deletedRanges: [{ start: 1, end: 1 }] },
    ])
  })

  test('a move out of a high-risk folder stays high', () => {
    const { rules } = parseReviewRules('## Rules\n- `docs/**`: low\n- `prod/**`: high (security)')
    const res = classifyFiles([{ path: 'docs/a', oldPath: 'prod/a' }], rules)
    expect(res.risk).toBe('high')
    expect(res.files[0]!.checks).toEqual(['security'])
    expect(res.files[0]!.matchedPatterns).toEqual(['docs/**', 'prod/**'])
  })

  test('unbalanced braces near the size limit are rejected quickly', () => {
    const start = performance.now()
    expect(extractJson(`x${'{'.repeat(MAX_REVIEWER_JSON_CHARS - 1)}`).ok).toBe(false)
    expect(performance.now() - start).toBeLessThan(2000)
  })

  test('sanitizeInline leaves no live link or image and no Unicode line break', () => {
    expect(sanitizeInline('![x](https://evil.example/p.png)\u2028# forged')).toBe('![x]\\(https://evil.example/p.png) # forged')
  })
})
