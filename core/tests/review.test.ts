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
  parseGitNameStatus,
  parseGitNumstat,
  parseGitUnifiedDiff,
  parseReviewRules,
  renderBrief,
  renderRawFallback,
  sanitizeInline,
  unquoteGitPath,
  validateRecheck,
  validateStage1,
  validateStage2,
  verifyCitation,
  verifyFindings,
  verifyReadingMap,
  type BriefInput,
  type DiffFile,
  type FileReader,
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
})

describe('recommended actions and brief rendering', () => {
  test('computes each of the three recommended actions', () => {
    expect(
      computeRecommendedAction({
        verifiedRedCount: 0,
        descriptionAvailable: true,
        evidenceCompleteness: 'complete',
        missingEvidenceCount: 0,
      }),
    ).toBe('未發現紅燈')

    expect(
      computeRecommendedAction({
        verifiedRedCount: 0,
        descriptionAvailable: true,
        evidenceCompleteness: 'partial',
        missingEvidenceCount: 1,
      }),
    ).toBe('資訊不足，先補證據')

    expect(
      computeRecommendedAction({
        verifiedRedCount: 0,
        descriptionAvailable: false,
      }),
    ).toBe('資訊不足，先補證據')

    expect(
      computeRecommendedAction({
        verifiedRedCount: 1,
        descriptionAvailable: true,
        evidenceCompleteness: 'complete',
      }),
    ).toBe('需人工確認紅燈')
  })

  test('exact snapshot of a full rendered brief from a realistic fixture', () => {
    const fixture: BriefInput = {
      prType: 'feature',
      risk: 'high',
      descriptionAvailable: true,
      evidenceCompleteness: 'partial',
      reviewedScope: ['src/auth/session.ts', 'src/api/login.ts', 'src/auth/session.test.ts'],
      notReviewedScope: ['執行期 Redis 設定', '既有 middleware 呼叫端'],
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
    expect(rendered.action).toBe('需人工確認紅燈')
    expect(rendered.truncated).toBe(false)

    const expected = `# PR 審查簡報

## 1. 決策卡
| 欄位 | 內容 |
|---|---|
| 類型 | feature |
| 風險 | 高 (high) |
| 建議動作 | 需人工確認紅燈 |
| 舉證完整度 | 部分完整 |
| 已檢視範圍 | src/auth/session.ts、src/api/login.ts、src/auth/session.test.ts |
| 未檢視範圍 | 執行期 Redis 設定、既有 middleware 呼叫端 |

## 2. 實際資料流與語意落差
1. POST /api/login 驗證帳密後呼叫 createSession(userId, ttl)
2. createSession 將 session token 寫入 Redis 並回傳 Set-Cookie 標頭
3. 受保護端點透過 verifySession 讀取 cookie 並查表驗證權限
- 未提及的行為變更：Cookie SameSite 從 Strict 放寬為 Lax，PR 描述未提及 (\`src/api/login.ts:44\`)
- 缺少舉證：[需作者舉證] 未附上既有 session 在新版部署後的相容性測試結果

## 3. 紅黃燈
- 🔴 \`src/auth/session.ts:42-48\` **Session token 缺少常數時間比對**：直接以 === 比對簽章字串，可能暴露時序側通道。
- 🟡 \`src/auth/session.ts:19\` **TTL 上限未檢查外部設定**：若環境變數 SESSION_TTL 為負數或 0，session 將永不過期。 [需作者舉證]
- 🟡 \`src/auth/legacy.ts:12\` (已刪除/base) **舊版撤銷邏輯已移除**：原 revokeAllSessions 呼叫被刪除，確認是否改由背景排程清理。 [需作者舉證]

## 4. 最小閱讀地圖
- 必讀：\`src/auth/session.ts:35-60\` — 新簽章驗證與 TTL 處理核心
- 必讀：\`src/api/login.ts:38-52\` — Set-Cookie 屬性變更處
- 可略過：\`src/auth/session.test.ts\` — 僅更新既有測試的 fixture 欄位

## 5. 回覆草稿
1. src/api/login.ts:44 將 SameSite 改為 Lax 是否為預期變更？若否請維持 Strict。
2. 是否能補充既有 Redis session 在升級後的相容性驗證結果？`

    expect(rendered.brief).toBe(expected)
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

    expect(res.brief).toContain('未驗證')
    expect(res.brief).toContain('`````') // fence longer than 4 backticks inside raw text
    expect(res.brief).not.toContain('\x1b[31m')
    expect(res.brief).not.toContain('\u202E')
    expect(res.brief.split('\n').length).toBeLessThanOrEqual(BRIEF_MAX_LINES)
    expect(res.brief.length).toBeLessThanOrEqual(BRIEF_MAX_CHARS)
    expect(res.truncated).toBe(true)
    expect(res.fullFindings).toContain('raw line 120')
  })

  test('hostile reviewer/PR text cannot forge headings, tables, fences, HTML, control, bidi or ANSI escapes', () => {
    const hostile = '\x1b[31mred\x1b[0m\u202E\x00\x07<script>alert(1)</script>\n## 99. Forged Section\n| a | b |\n```ts\nboom()\n```'
    const clean = sanitizeInline(hostile)
    expect(clean).not.toContain('\n')
    expect(clean).not.toContain('\x1b')
    expect(clean).not.toContain('\u202E')
    expect(clean).not.toContain('\x00')
    expect(clean).not.toContain('<script>')
    expect(clean).not.toContain('```')
    expect(clean).toContain('&lt;script&gt;')

    const res = renderBrief({
      prType: `feat\n| forged | row |`,
      risk: 'medium',
      descriptionAvailable: true,
      evidenceCompleteness: 'complete',
      reviewedScope: [hostile],
      notReviewedScope: [],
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
      '## 1. 決策卡',
      '## 2. 實際資料流與語意落差',
      '## 3. 紅黃燈',
      '## 4. 最小閱讀地圖',
      '## 5. 回覆草稿',
    ])
    expect(res.brief).not.toContain('<script>')
    expect(res.brief).not.toContain('\x1b')
    expect(res.brief).not.toContain('\u202E')
  })

  test('hard length limit holds on oversized input, preserves decision card, and never drops red findings silently', () => {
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
      dataFlow: ['step 1', 'step 2', 'step 3', 'step 4'],
      findings: [...reds, ...yellows],
      mustRead: [{ citation: { file: 'src/module_1.ts', line: 10 }, reason: 'entry point' }],
      skippable,
      replyQuestions: ['Question 1?', 'Question 2?'],
    })

    expect(res.action).toBe('需人工確認紅燈')
    expect(res.truncated).toBe(true)
    expect(res.brief.split('\n').length).toBeLessThanOrEqual(BRIEF_MAX_LINES)
    expect(res.brief.length).toBeLessThanOrEqual(BRIEF_MAX_CHARS)
    // Decision card survives intact.
    expect(res.brief).toContain('## 1. 決策卡')
    expect(res.brief).toContain('| 建議動作 | 需人工確認紅燈 |')
    // Overflow red findings are explicitly counted and never dropped silently.
    expect(res.omitted.red).toBeGreaterThan(0)
    expect(res.brief).toContain(`另有 ${res.omitted.red} 項紅燈超出單頁上限`)
    // All 35 red findings and 20 yellow findings are present in fullFindings.
    expect(res.fullFindings).toContain('Critical bug #35')
    expect(res.fullFindings).toContain('Warning #20')
    expect(res.fullFindings).toContain('file_30.ts')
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
