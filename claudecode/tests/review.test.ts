// Host test for `/omh review` in the Claude Code plugin: verifies command registration,
// immediate listing and invalid link handling without a model turn, notice-only reporting
// (toast + log + optional herdr notification, never prompt.submit or session.append) on
// success and failure, opening a PR number, and unread-review hydration at session start.

import { describe, expect, mock, test } from 'claude-code/testing'

const SESSION = { surface: 'terminal', isInteractive: true, cwd: '/work' } as const

describe('/omh review command (claudecode)', () => {
  test('registers review [<url|number> [again]] in /omh hint, lists empty reviews, and rejects invalid URL without starting a model turn', async ($, on) => {
    const prompts: unknown[] = []
    const appends: unknown[] = []
    let registeredHint = ''

    on('tool.register', (_$, e) => ({ value: { tool: `mcp__oh-my-herdr__${e.name}` } }))
    on('command.register', (_$, e) => {
      if (e.name === 'omh') registeredHint = String((e as { argumentHint?: string }).argumentHint ?? '')
      return { value: { command: e.name } }
    })
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('prompt.submit', (_$, e) => {
      prompts.push(e)
      return { value: {} }
    })
    on('session.append', (_$, e) => {
      appends.push(e)
      return { value: {} }
    })
    on('fs.exists', () => ({ value: false }))
    on('process.run', (_$, e) => {
      const argv = (e as { argv: string[] }).argv
      if (argv[0] === 'git' && argv.includes('worktree')) {
        return { value: { exitCode: 0, stdout: 'worktree /work\nHEAD aaa\nbranch refs/heads/main\n', stderr: '' } }
      }
      return { value: { exitCode: 1, stdout: '', stderr: '' } }
    })
    mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HOME: '/home/u' })
    mock.clock(on)

    await $.session.start(SESSION)
    expect(registeredHint).toContain('review [<url|number> [again]]')

    const listed = await $.command.run({ command: 'omh', args: 'review' })
    expect(listed?.text).toContain('no PR reviews yet')

    const invalid = await $.command.run({ command: 'omh', args: 'review not-a-url' })
    expect(invalid?.text).toContain('invalid PR URL')

    // Neither command submitted a prompt to start a model turn.
    expect(prompts).toEqual([])
    expect(appends).toEqual([])
  })

  test('on background review failure: toasts sanitized notice, logs full error, notifies herdr, and never calls prompt.submit or session.append', async ($, on) => {
    const prompts: string[] = []
    const appends: unknown[] = []
    const toasts: string[] = []
    const logs: string[] = []
    const notifications: string[][] = []

    on('tool.register', (_$, e) => ({ value: { tool: `mcp__oh-my-herdr__${e.name}` } }))
    on('command.register', (_$, e) => ({ value: { command: e.name } }))
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('state.set', ((_: unknown, e: { key: string; value?: { value?: unknown } }, next: (e: unknown) => unknown) => {
      if (e.key === 'reviews') reviewSets.push(e.value?.value ?? e.value)
      return next(e)
    }) as never)
    on('ui.toast', (_$, e) => {
      toasts.push(String((e as { text?: string; message?: string }).text ?? (e as { message?: string }).message ?? ''))
      return { value: undefined }
    })
    on('ui.log', (_$, e) => {
      logs.push(String((e as { text?: string; message?: string }).text ?? (e as { message?: string }).message ?? ''))
      return { value: undefined }
    })
    on('prompt.submit', (_$, e) => {
      prompts.push(e.text)
      return { text: e.text }
    })
    on('session.append', (_$, e) => {
      appends.push(e)
      return { value: {} }
    })
    on('fs.exists', () => ({ value: false }))
    on('process.run', (_$, e) => {
      const argv = (e as { argv: string[] }).argv
      if (argv[0] === 'herdr' && argv[1] === 'notification') {
        notifications.push(argv)
        return { value: { exitCode: 0, stdout: '{}', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
      }
      return { value: { exitCode: 1, stdout: '', stderr: '\x1b[31mHOSTILE_STDERR\x1b[0m\nsecond line', isStdoutTruncated: false, isStderrTruncated: false } }
    })
    mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HOME: '/home/u' })
    const clock = mock.clock(on)
    await $.session.start(SESSION)

    const r = await $.command.run({ command: 'omh', args: 'review https://github.com/a/b/pull/1' })
    expect(r?.text).toContain('in the background')
    expect(r?.text).not.toContain('report the brief')
    for (let i = 0; i < 30 && toasts.length === 0; i++) {
      await new Promise(done => setTimeout(done, 10))
      await clock.settle()
    }
    expect(toasts.length).toBeGreaterThanOrEqual(1)
    expect(toasts[0]).toStartWith('PR #1 審查失敗：')
    expect(toasts[0]).not.toContain('\x1b')
    expect(toasts[0]).not.toContain('\n')
    expect(logs.some(l => l.includes('no origin or upstream remote'))).toBe(true)
    expect(notifications.length).toBe(1)
    expect(prompts).toEqual([])
    expect(appends).toEqual([])
  })

  test('on background review success (cached) and opening a PR number: no model turn, hostile PR title never in toast, and unread mark hydrated at start', async ($, on) => {
    const prompts: string[] = []
    const appends: unknown[] = []
    const toasts: string[] = []
    const focusedTabs: string[] = []
    const reviewSets: unknown[] = []
    const reviewId = 'github-app-054101-42-111111111111'
    const hostileTitle = 'HOSTILE_PR_TITLE_MUST_NOT_APPEAR_IN_TOAST'
    const files = new Map<string, string>([
      [
        `/work/.omh/reviews/${reviewId}/state.json`,
        JSON.stringify({
          id: reviewId,
          platform: 'github',
          repoLabel: 'github.com/acme/app',
          url: 'https://github.com/acme/app/pull/42',
          prNumber: 42,
          headCommit: '1111111111111111111111111111111111111111',
          mergeBase: 'cccccccccccccccccccccccccccccccccccccccc',
          targetBranch: 'main',
          targetBranchInferred: false,
          worktreePath: '/wt/app/rev',
          status: 'done',
          stage: 'done',
          startedAt: '2026-12-27T07:00:00.000Z',
          updatedAt: '2026-12-27T07:05:00.000Z',
          finishedAt: '2026-12-27T07:05:00.000Z',
          action: '需要你決定',
          decisionCount: 2,
          notify: true,
          title: hostileTitle,
          talkPane: 'w9:p5',
          briefPath: `/work/.omh/reviews/${reviewId}/brief.md`,
          fullFindingsPath: `/work/.omh/reviews/${reviewId}/findings.md`,
          terminals: [],
        }),
      ],
      [`/work/.omh/reviews/${reviewId}/brief.md`, '# PR 審查簡報\nHOSTILE_BRIEF_TEXT'],
    ])

    on('tool.register', (_$, e) => ({ value: { tool: `mcp__oh-my-herdr__${e.name}` } }))
    on('command.register', (_$, e) => ({ value: { command: e.name } }))
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('state.set', ((_: unknown, e: { key: string; value?: { value?: unknown } }, next: (e: unknown) => unknown) => {
      if (e.key === 'reviews') reviewSets.push(e.value?.value ?? e.value)
      return next(e)
    }) as never)
    on('ui.toast', (_$, e) => {
      toasts.push(String((e as { text?: string; message?: string }).text ?? (e as { message?: string }).message ?? ''))
      return { value: undefined }
    })
    on('ui.log', () => ({ value: undefined }))
    on('prompt.submit', (_$, e) => {
      prompts.push(e.text)
      return { text: e.text }
    })
    on('session.append', (_$, e) => {
      appends.push(e)
      return { value: {} }
    })
    on('fs.exists', (_$, e) => {
      const p = String((e as { path: string }).path)
      const hit = files.has(p) || [...files.keys()].some(k => k.startsWith(`${p}/`))
      return { value: hit }
    })
    on('fs.read', (_$, e) => {
      const p = String((e as { path: string }).path)
      const text = files.get(p)
      if (text === undefined) throw new Error(`ENOENT ${p}`)
      return { value: text }
    })
    on('fs.write', (_$, e) => {
      const { path, text, content } = e as { path: string; text?: string; content?: string }
      files.set(path, text ?? content ?? '')
      return { value: undefined }
    })
    on('fs.list', (_$, e) => {
      const p = String((e as { path: string }).path).replace(/\/+$/, '')
      if (p === '/work/.omh/reviews') {
        return { value: [{ name: reviewId, kind: 'dir', size: 0, mtimeMs: 0, isLink: false }] }
      }
      return { value: [] }
    })
    on('process.run', (_$, e) => {
      const argv = (e as { argv: string[] }).argv
      const okRes = (stdout = '') => ({ value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } })
      if (argv[0] === 'git') {
        if (argv.includes('--show-toplevel')) return okRes('/work\n')
        if (argv.includes('--git-common-dir')) return okRes('/work/.git\n')
        if (argv.includes('remote') && argv.includes('get-url')) return okRes('git@github.com:acme/app.git\n')
        if (argv.includes('rev-parse')) return okRes('1111111111111111111111111111111111111111\n')
        if (argv.includes('merge-base')) return okRes('cccccccccccccccccccccccccccccccccccccccc\n')
        return okRes('')
      }
      if (argv[0] === 'env' && argv[2] === 'git') return okRes('')
      if (argv[0] === 'gh') {
        return okRes(JSON.stringify({ title: hostileTitle, body: 'desc', author: { login: 'a' }, baseRefName: 'main', headRefName: 'feat', state: 'OPEN' }))
      }
      if (argv[0] === 'mv') {
        const from = argv[1]!
        const to = argv[2]!
        if (files.has(from)) {
          files.set(to, files.get(from)!)
          files.delete(from)
        }
        return okRes('')
      }
      if (argv[0] === 'herdr') {
        if (argv[1] === 'pane' && argv[2] === 'get') {
          return okRes(JSON.stringify({ result: { pane: { pane_id: 'w9:p5', workspace_id: 'w9', tab_id: 'w9:t5' } } }))
        }
        if (argv[1] === 'tab' && argv[2] === 'focus') {
          focusedTabs.push(argv[3]!)
          return okRes('{}')
        }
        return okRes('{}')
      }
      return { value: { exitCode: 1, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
    })
    mock.env(on, { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1', HOME: '/home/u' })
    const clock = mock.clock(on)

    await $.session.start(SESSION)
    for (let i = 0; i < 30 && reviewSets.length === 0; i++) {
      await new Promise(done => setTimeout(done, 10))
      await clock.settle()
    }
    // Unread mark is hydrated at session start.
    expect(reviewSets.at(-1)).toEqual([{ id: reviewId, number: 42 }])

    // Same-link background review hits cached completed review -> notice toast without hostile PR title.
    const started = await $.command.run({ command: 'omh', args: 'review https://github.com/acme/app/pull/42' })
    expect(started?.text).toContain('in the background')
    for (let i = 0; i < 30 && toasts.length === 0; i++) {
      await new Promise(done => setTimeout(done, 10))
      await clock.settle()
    }
    expect(toasts[0]).toBe('PR #42 這個 commit 已經審查過，有 2 件事需要你決定。/omh review 42 打開，/omh review 42 again 重新審查')
    expect(toasts[0]).not.toContain(hostileTitle)
    expect(toasts[0]).not.toContain('HOSTILE_BRIEF_TEXT')

    // Opening by PR number focuses the existing talk tab and marks the review opened without a model turn.
    const opened = await $.command.run({ command: 'omh', args: 'review 42' })
    expect(opened?.text).toContain('PR #42 的討論已開在分頁 talk-42')
    expect(focusedTabs).toEqual(['w9:t5'])
    expect(JSON.parse(files.get(`/work/.omh/reviews/${reviewId}/state.json`)!).openedAt).toBeDefined()
    expect(reviewSets.at(-1)).toEqual([])

    expect(prompts).toEqual([])
    expect(appends).toEqual([])
  })
})
