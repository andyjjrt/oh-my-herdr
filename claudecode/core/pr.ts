// GENERATED FILE - do not edit; source: /core/pr.ts
// Regenerate with: bun scripts/sync.ts
// Claude Code needs real files in the plugin; this header also keeps the generated copy
// distinct from the source in Git rename detection, so the source keeps its history.
// PR link parsing, git remote matching, git-based code fetch, and optional metadata lookup
// (gh for GitHub / GHE; curl + AZURE_DEVOPS_EXT_PAT via stdin for Azure DevOps).
// Host-neutral (Engine only, ES2023 only). Never clones, searches other folders, or touches local branches.

import type { Engine } from './host'

const GIT_LOCAL_TIMEOUT_MS = 15_000
const GIT_FETCH_TIMEOUT_MS = 120_000
const METADATA_TIMEOUT_MS = 20_000
const CURL_MAX_TIME_SEC = '15'

const CTRL_RE = /[\x00-\x1f\x7f]/
const PR_NUM_RE = /^[1-9][0-9]{0,9}$/
const SHA_RE = /^[0-9a-fA-F]{40}$/
const GITHUB_SEG_RE = /^[A-Za-z0-9._-]+$/
const HOSTNAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/
const GITHUB_SUFFIXES = new Set(['files', 'commits', 'checks', 'changes'])

export type PrPlatform = 'github' | 'ado'

export type GithubPrRef = {
  platform: 'github'
  /** Lowercase host with `:port` when a non-default HTTPS port was specified. */
  host: string
  hostname: string
  port: number | null
  owner: string
  repo: string
  number: number
  repoLabel: string
  url: string
}

export type AdoPrRef = {
  platform: 'ado'
  /** `cloud` for dev.azure.com and *.visualstudio.com; `server` for on-prem Azure DevOps Server. */
  service: 'cloud' | 'server'
  host: string
  hostname: string
  port: number | null
  /** Organization (cloud) or collection (server). */
  org: string
  /** Project name (equals `repo` when omitted in the URL). */
  project: string
  repo: string
  /** Path segments before `_git` (used to construct the REST API URL on Azure DevOps Server). */
  baseSegments: string[]
  number: number
  repoLabel: string
  url: string
}

export type PrRef = GithubPrRef | AdoPrRef

/** `port` is the web port: null is the HTTPS default, undefined is not known (SSH and HTTP remotes). */
export type RemoteIdentity =
  | { platform: 'github'; hostname: string; port: number | null | undefined; owner: string; repo: string; label: string }
  | { platform: 'ado'; service: 'cloud'; org: string; project: string; repo: string; label: string }
  | { platform: 'ado'; service: 'server'; hostname: string; port: number | null | undefined; baseSegments: string[]; repo: string; label: string }

export type PrMetadata = {
  /** Untrusted PR title, returned verbatim. */
  title: string
  /** Untrusted PR description, returned verbatim. */
  description: string
  author: string | null
  targetBranch: string | null
  sourceBranch: string | null
  state: string | null
  sourceRefName?: string | null
  mergeStatus?: string | null
  lastMergeSourceCommit?: string | null
  /** The target branch's commit the platform recorded for this PR; the only usable base once it is merged. */
  baseCommit?: string | null
}

export type PrFetchResult = {
  pr: PrRef
  remote: 'origin' | 'upstream'
  remoteUrl: string
  headCommit: string
  targetBranch: string
  /** True when targetBranch was inferred from the remote default branch because metadata was absent. */
  targetBranchInferred: boolean
  targetCommit: string
  mergeBase: string
  diffRange: string
  fetchedRef: string
  metadata: PrMetadata | null
  metadataReason: string | null
}

// ------------------------------------------------------------------ validation & encoding helpers

function isSafeHostname(hostname: string): boolean {
  if (!hostname || hostname.length > 253 || hostname.startsWith('-')) return false
  return HOSTNAME_RE.test(hostname)
}

function parseHostPort(authority: string, defaultPort: number): { host: string; hostname: string; port: number | null } | null {
  if (!authority || CTRL_RE.test(authority) || /\s/.test(authority) || authority.includes('@')) return null
  const lower = authority.toLowerCase()
  let hostname = lower
  let port: number | null = null
  const colon = lower.lastIndexOf(':')
  if (colon !== -1) {
    hostname = lower.slice(0, colon)
    const portStr = lower.slice(colon + 1)
    if (!/^[1-9][0-9]{0,4}$/.test(portStr)) return null
    const parsed = Number(portStr)
    if (parsed < 1 || parsed > 65535) return null
    port = parsed === defaultPort ? null : parsed
  }
  if (!isSafeHostname(hostname)) return null
  return { host: port === null ? hostname : `${hostname}:${port}`, hostname, port }
}

function decodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw)
  } catch {
    return null
  }
}

function isSafeSegment(seg: string): boolean {
  if (!seg || seg.length > 255) return false
  if (seg === '.' || seg === '..' || seg.includes('..')) return false
  if (seg.startsWith('-')) return false
  if (CTRL_RE.test(seg) || seg.includes('/') || seg.includes('\\')) return false
  return true
}

function isSafeGithubSegment(seg: string): boolean {
  return isSafeSegment(seg) && GITHUB_SEG_RE.test(seg)
}

/** Validate a full git ref name (`refs/heads/...`) before passing it to git argv. */
export function isSafeGitRef(ref: string): boolean {
  if (!ref.startsWith('refs/heads/') || ref.length > 256) return false
  const branch = ref.slice('refs/heads/'.length)
  if (!branch || branch.startsWith('-') || CTRL_RE.test(ref)) return false
  if (/[\s~^:?*[\]\\]/.test(ref)) return false
  if (ref.includes('..') || ref.includes('@{') || ref.includes('//')) return false
  if (ref.endsWith('/') || ref.endsWith('.') || ref.endsWith('.lock')) return false
  const parts = ref.split('/')
  for (const part of parts) {
    if (!part || part.startsWith('.') || part.endsWith('.lock')) return false
  }
  return true
}

function isSafeBranchName(branch: string): boolean {
  if (!branch || branch.startsWith('-') || branch.startsWith('/')) return false
  return isSafeGitRef(`refs/heads/${branch}`)
}

function stripGitSuffix(name: string): string {
  return name.toLowerCase().endsWith('.git') && name.length > 4 ? name.slice(0, -4) : name
}

function utf8Bytes(text: string): Uint8Array {
  const out: number[] = []
  for (let i = 0; i < text.length; i++) {
    let cp = text.charCodeAt(i)
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = ((cp - 0xd800) << 10) + (next - 0xdc00) + 0x10000
        i++
      }
    }
    if (cp < 0x80) {
      out.push(cp)
    } else if (cp < 0x800) {
      out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f))
    } else if (cp < 0x10000) {
      out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
    } else {
      out.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f))
    }
  }
  return new Uint8Array(out)
}

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

function base64Encode(text: string): string {
  const bytes = utf8Bytes(text)
  let out = ''
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i]!
    const has1 = i + 1 < bytes.length
    const has2 = i + 2 < bytes.length
    const b1 = has1 ? bytes[i + 1]! : 0
    const b2 = has2 ? bytes[i + 2]! : 0
    out += B64_CHARS[b0 >> 2]!
    out += B64_CHARS[((b0 & 0x03) << 4) | (b1 >> 4)]!
    out += has1 ? B64_CHARS[((b1 & 0x0f) << 2) | (b2 >> 6)]! : '='
    out += has2 ? B64_CHARS[b2 & 0x3f]! : '='
  }
  return out
}

function scrubSecret(text: string, secret: string): string {
  let out = text
  if (secret) {
    out = out.split(secret).join('[REDACTED]')
    const encoded = encodeURIComponent(secret)
    if (encoded && encoded !== secret) out = out.split(encoded).join('[REDACTED]')
  }
  out = out.replace(/Authorization:\s*(Basic|Bearer)\s+\S+/gi, 'Authorization: $1 [REDACTED]')
  return out
}

/** Strip embedded credentials from a remote URL before it reaches any error message or return value. */
export function sanitizeRemoteUrl(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed) return ''
  // Scheme URLs: https://user:pass@host/..., ssh://user:pass@host/...
  const schemeMatch = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/?#]*@)(.*)$/.exec(trimmed)
  if (schemeMatch) return `${schemeMatch[1]}${schemeMatch[3]}`
  // SCP-style SSH with password: user:pass@host:path -> user@host:path
  const scpPass = /^([^/:@\s]+):[^/@\s]+@([^:/\s]+:.+)$/.exec(trimmed)
  if (scpPass) return `${scpPass[1]}@${scpPass[2]}`
  return trimmed
}

// ------------------------------------------------------------------ URL parsing

function splitSchemeUrl(raw: string): { scheme: string; userinfo: string | null; authority: string; path: string } | null {
  const trimmed = raw.trim()
  if (!trimmed || CTRL_RE.test(trimmed)) return null
  const m = /^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/([^/?#]*)(\/[^?#]*)?(?:\?[^#]*)?(?:#.*)?$/.exec(trimmed)
  if (!m) return null
  const scheme = m[1]!.toLowerCase()
  const rawAuth = m[2]!
  const path = m[3] ?? '/'
  const at = rawAuth.lastIndexOf('@')
  const userinfo = at === -1 ? null : rawAuth.slice(0, at)
  const authority = at === -1 ? rawAuth : rawAuth.slice(at + 1)
  return { scheme, userinfo, authority, path }
}

function pathSegments(path: string): string[] | null {
  const stripped = path.replace(/^\/+/, '').replace(/\/+$/, '')
  if (!stripped) return []
  const raw = stripped.split('/')
  const out: string[] = []
  for (const part of raw) {
    if (!part) return null
    const decoded = decodeSegment(part)
    if (decoded === null || !isSafeSegment(decoded)) return null
    out.push(decoded)
  }
  return out
}

function visualStudioOrg(hostname: string): string | null {
  if (!hostname.endsWith('.visualstudio.com')) return null
  const org = hostname.slice(0, -'.visualstudio.com'.length)
  // Reject multi-label subdomains and SSH/service endpoints like vs-ssh.visualstudio.com.
  if (!org || org.includes('.') || org === 'vs-ssh' || org === 'ssh') return null
  return org
}

function normalizeServerBase(baseSegments: string[], repo: string): string[] {
  const lower = baseSegments.map(s => s.toLowerCase())
  const repoLower = repo.toLowerCase()
  // Strip a trailing project segment when it equals the repo name so omitted-project URLs match explicit ones.
  if (lower.length >= 2 && lower[lower.length - 1] === repoLower) return lower.slice(0, -1)
  return lower
}

/**
 * Parse and validate a GitHub, GitHub Enterprise, Azure DevOps, or Azure DevOps Server PR URL.
 * Rejects non-HTTPS URLs, embedded credentials, malformed segments, and invalid PR numbers.
 */
export function parsePrUrl(input: string): PrRef | { error: string } {
  const trimmed = input.trim()
  if (!trimmed) return { error: 'PR URL is empty' }
  if (CTRL_RE.test(trimmed)) return { error: 'PR URL contains control characters' }

  const parts = splitSchemeUrl(trimmed)
  if (!parts) return { error: 'invalid PR URL: expected an https:// GitHub or Azure DevOps pull request link' }
  if (parts.scheme !== 'https') {
    return { error: `unsupported PR URL scheme '${parts.scheme}:' (only https:// links are accepted)` }
  }
  if (parts.userinfo !== null) {
    return { error: 'PR URL must not contain embedded credentials' }
  }

  const hostInfo = parseHostPort(parts.authority, 443)
  if (!hostInfo) return { error: 'invalid host in PR URL' }

  const segs = pathSegments(parts.path)
  if (!segs || segs.length < 3) return { error: 'unrecognized PR URL path' }

  // Check Azure DevOps first: path contains `/_git/<repo>/pullrequest/<n>`.
  const gitIdx = segs.findIndex(s => s.toLowerCase() === '_git')
  if (gitIdx !== -1) {
    const after = segs.slice(gitIdx + 1)
    if (after.length !== 3 || after[1]!.toLowerCase() !== 'pullrequest') {
      return { error: 'invalid Azure DevOps PR URL: expected .../_git/<repo>/pullrequest/<number>' }
    }
    const repo = after[0]!
    const numStr = after[2]!
    if (!PR_NUM_RE.test(numStr)) return { error: `invalid PR number '${numStr}'` }
    const number = Number(numStr)
    const before = segs.slice(0, gitIdx)

    if (hostInfo.hostname === 'dev.azure.com' && hostInfo.port === null) {
      if (before.length !== 1 && before.length !== 2) {
        return { error: 'invalid dev.azure.com PR URL: expected /<org>/[<project>/]_git/<repo>/pullrequest/<number>' }
      }
      const org = before[0]!
      const project = before.length === 2 ? before[1]! : repo
      return {
        platform: 'ado',
        service: 'cloud',
        host: hostInfo.host,
        hostname: hostInfo.hostname,
        port: null,
        org,
        project,
        repo,
        baseSegments: [org, project],
        number,
        repoLabel: `dev.azure.com/${org}/${project}/${repo}`,
        url: `https://dev.azure.com/${encodeURIComponent(org)}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${number}`,
      }
    }

    const vsOrg = hostInfo.port === null ? visualStudioOrg(hostInfo.hostname) : null
    if (vsOrg !== null) {
      const rest = before[0]?.toLowerCase() === 'defaultcollection' ? before.slice(1) : before
      if (rest.length > 1) {
        return { error: 'invalid visualstudio.com PR URL: expected /[DefaultCollection/][<project>/]_git/<repo>/pullrequest/<number>' }
      }
      const project = rest.length === 1 ? rest[0]! : repo
      return {
        platform: 'ado',
        service: 'cloud',
        host: hostInfo.host,
        hostname: hostInfo.hostname,
        port: null,
        org: vsOrg,
        project,
        repo,
        baseSegments: [project],
        number,
        repoLabel: `dev.azure.com/${vsOrg}/${project}/${repo}`,
        url: `https://${hostInfo.host}/${encodeURIComponent(project)}/_git/${encodeURIComponent(repo)}/pullrequest/${number}`,
      }
    }

    // Azure DevOps Server (on-prem): https://<host>/[.../]<collection>/[<project>/]_git/<repo>/pullrequest/<n>
    if (before.length < 1) {
      return { error: 'invalid Azure DevOps Server PR URL: missing collection before _git' }
    }
    const project = before.length === 1 ? repo : before[before.length - 1]!
    const org = before.length === 1 ? before[0]! : before[before.length - 2]!
    const apiBase = before.length === 1 ? [before[0]!, repo] : before
    return {
      platform: 'ado',
      service: 'server',
      host: hostInfo.host,
      hostname: hostInfo.hostname,
      port: hostInfo.port,
      org,
      project,
      repo,
      baseSegments: apiBase,
      number,
      repoLabel: `${hostInfo.host}/${before.join('/')}/${repo}`,
      url: `https://${hostInfo.host}/${before.map(encodeURIComponent).join('/')}/_git/${encodeURIComponent(repo)}/pullrequest/${number}`,
    }
  }

  // GitHub / GitHub Enterprise: https://<host>/<owner>/<repo>/pull/<n>[/files|/commits[/<sha>]|/checks|/changes]
  if (segs.length >= 4 && segs[2]!.toLowerCase() === 'pull') {
    const owner = segs[0]!
    const repo = segs[1]!
    const numStr = segs[3]!
    if (!isSafeGithubSegment(owner) || !isSafeGithubSegment(repo)) {
      return { error: 'invalid owner or repository name in GitHub PR URL' }
    }
    if (!PR_NUM_RE.test(numStr)) return { error: `invalid PR number '${numStr}'` }
    const suffix = segs.slice(4)
    if (suffix.length === 1) {
      if (!GITHUB_SUFFIXES.has(suffix[0]!.toLowerCase())) {
        return { error: `unsupported GitHub PR URL suffix '/${suffix[0]}'` }
      }
    } else if (suffix.length === 2) {
      if (suffix[0]!.toLowerCase() !== 'commits' || !/^[0-9a-fA-F]{7,40}$/.test(suffix[1]!)) {
        return { error: 'unsupported GitHub PR URL suffix' }
      }
    } else if (suffix.length > 2) {
      return { error: 'unsupported GitHub PR URL suffix' }
    }
    const number = Number(numStr)
    return {
      platform: 'github',
      host: hostInfo.host,
      hostname: hostInfo.hostname,
      port: hostInfo.port,
      owner,
      repo,
      number,
      repoLabel: `${hostInfo.host}/${owner}/${repo}`,
      url: `https://${hostInfo.host}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/pull/${number}`,
    }
  }

  return { error: 'unrecognized PR URL: expected a GitHub (/pull/<n>) or Azure DevOps (/_git/<repo>/pullrequest/<n>) link' }
}

// ------------------------------------------------------------------ remote URL parsing & matching

/** Parse a git remote URL (HTTPS, HTTP, SSH, or SCP-style) into a canonical repo identity. */
export function parseRemoteUrl(raw: string): RemoteIdentity | null {
  const trimmed = raw.trim()
  if (!trimmed || CTRL_RE.test(trimmed)) return null

  const schemeParts = splitSchemeUrl(trimmed)
  if (schemeParts) {
    const { scheme, userinfo, authority, path } = schemeParts
    if (scheme !== 'https' && scheme !== 'http' && scheme !== 'ssh') return null
    const defaultPort = scheme === 'ssh' ? 22 : scheme === 'http' ? 80 : 443
    const hostInfo = parseHostPort(authority, defaultPort)
    if (!hostInfo) return null
    const segs = pathSegments(path)
    if (!segs || segs.length === 0) return null
    const user = userinfo ? userinfo.split(':')[0] ?? null : null
    return classifyRemote(hostInfo, segs, scheme === 'https', user)
  }

  // SCP-style SSH: [user[:pass]@]host:path
  const scp = /^(?:([^/:@\s]+)(?::[^/@\s]+)?@)?([^:/\s]+):(.+)$/.exec(trimmed)
  if (!scp) return null
  const user = scp[1] ?? null
  const hostname = scp[2]!.toLowerCase()
  if (!isSafeHostname(hostname)) return null
  let scpPath = scp[3]!
  // Old Azure DevOps SSH form sometimes puts `:22/...` after the host without `ssh://`.
  if (scpPath.startsWith('22/')) scpPath = scpPath.slice(3)
  const segs = pathSegments(scpPath)
  if (!segs || segs.length === 0) return null
  return classifyRemote({ host: hostname, hostname, port: null }, segs, false, user)
}

function classifyRemote(
  hostInfo: { host: string; hostname: string; port: number | null },
  segs: string[],
  webPortKnown: boolean,
  user: string | null,
): RemoteIdentity | null {
  const { hostname, port } = hostInfo

  // Azure DevOps SSH v3: ssh.dev.azure.com:v3/<org>/<project>/<repo> or vs-ssh.visualstudio.com:v3/<org>/<project>/<repo>
  if (hostname === 'ssh.dev.azure.com' || hostname === 'vs-ssh.visualstudio.com') {
    if (segs.length === 4 && segs[0]!.toLowerCase() === 'v3') {
      const org = segs[1]!
      const project = segs[2]!
      const repo = segs[3]!
      return {
        platform: 'ado',
        service: 'cloud',
        org: org.toLowerCase(),
        project: project.toLowerCase(),
        repo: repo.toLowerCase(),
        label: `dev.azure.com/${org}/${project}/${repo}`,
      }
    }
    // Legacy vs-ssh.visualstudio.com without v3: [DefaultCollection/][<project>/]_git/<repo> or <org>/<project>/<repo>
    if (hostname === 'vs-ssh.visualstudio.com') {
      const gitIdx = segs.findIndex(s => s.toLowerCase() === '_git')
      if (gitIdx !== -1 && gitIdx + 2 === segs.length && user && user.toLowerCase() !== 'git') {
        const before = segs.slice(0, gitIdx)
        const rest = before[0]?.toLowerCase() === 'defaultcollection' ? before.slice(1) : before
        if (rest.length <= 1) {
          const repo = segs[gitIdx + 1]!
          const project = rest.length === 1 ? rest[0]! : repo
          return {
            platform: 'ado',
            service: 'cloud',
            org: user.toLowerCase(),
            project: project.toLowerCase(),
            repo: repo.toLowerCase(),
            label: `dev.azure.com/${user}/${project}/${repo}`,
          }
        }
      }
      if (segs.length === 3) {
        const [org, project, repo] = segs as [string, string, string]
        return {
          platform: 'ado',
          service: 'cloud',
          org: org.toLowerCase(),
          project: project.toLowerCase(),
          repo: repo.toLowerCase(),
          label: `dev.azure.com/${org}/${project}/${repo}`,
        }
      }
    }
    return null
  }

  // Azure DevOps HTTPS or Server SSH containing `_git/<repo>`
  const gitIdx = segs.findIndex(s => s.toLowerCase() === '_git')
  if (gitIdx !== -1) {
    if (gitIdx + 2 !== segs.length) return null
    const repo = segs[gitIdx + 1]!
    const before = segs.slice(0, gitIdx)

    if (hostname === 'dev.azure.com' && port === null) {
      if (before.length !== 1 && before.length !== 2) return null
      const org = before[0]!
      const project = before.length === 2 ? before[1]! : repo
      return {
        platform: 'ado',
        service: 'cloud',
        org: org.toLowerCase(),
        project: project.toLowerCase(),
        repo: repo.toLowerCase(),
        label: `dev.azure.com/${org}/${project}/${repo}`,
      }
    }

    const vsOrg = port === null ? visualStudioOrg(hostname) : null
    if (vsOrg !== null) {
      const rest = before[0]?.toLowerCase() === 'defaultcollection' ? before.slice(1) : before
      if (rest.length > 1) return null
      const project = rest.length === 1 ? rest[0]! : repo
      return {
        platform: 'ado',
        service: 'cloud',
        org: vsOrg.toLowerCase(),
        project: project.toLowerCase(),
        repo: repo.toLowerCase(),
        label: `dev.azure.com/${vsOrg}/${project}/${repo}`,
      }
    }

    if (before.length < 1) return null
    return {
      platform: 'ado',
      service: 'server',
      hostname,
      port: webPortKnown ? port : undefined,
      baseSegments: normalizeServerBase(before, repo),
      repo: repo.toLowerCase(),
      label: `${hostInfo.host}/${before.join('/')}/${repo}`,
    }
  }

  // GitHub / GHE: <owner>/<repo>[.git]
  if (segs.length === 2) {
    const owner = segs[0]!
    const repo = stripGitSuffix(segs[1]!)
    if (!isSafeGithubSegment(owner) || !isSafeGithubSegment(repo)) return null
    return {
      platform: 'github',
      hostname,
      port: webPortKnown ? port : undefined,
      owner: owner.toLowerCase(),
      repo: repo.toLowerCase(),
      label: `${hostInfo.host}/${owner}/${repo}`,
    }
  }

  return null
}

/** Whether a parsed git remote points to the same repository as a parsed PR URL. */
export function remoteMatchesPr(remote: RemoteIdentity, pr: PrRef): boolean {
  if (remote.platform !== pr.platform) return false

  if (remote.platform === 'github' && pr.platform === 'github') {
    if (remote.hostname !== pr.hostname) return false
    if (remote.port !== undefined && remote.port !== pr.port) return false
    return remote.owner === pr.owner.toLowerCase() && remote.repo === pr.repo.toLowerCase()
  }

  if (remote.platform === 'ado' && pr.platform === 'ado') {
    if (remote.service !== pr.service) return false
    if (remote.service === 'cloud' && pr.service === 'cloud') {
      return (
        remote.org === pr.org.toLowerCase() &&
        remote.project === pr.project.toLowerCase() &&
        remote.repo === pr.repo.toLowerCase()
      )
    }
    if (remote.service === 'server' && pr.service === 'server') {
      if (remote.hostname !== pr.hostname) return false
      if (remote.port !== undefined && remote.port !== pr.port) return false
      if (remote.repo !== pr.repo.toLowerCase()) return false
      const prNorm = normalizeServerBase(pr.baseSegments, pr.repo)
      return remote.baseSegments.length === prNorm.length && remote.baseSegments.every((s, i) => s === prNorm[i])
    }
  }

  return false
}

/**
 * Check `origin` (and `upstream` if configured) against `pr`.
 * Returns the matched remote and its credential-stripped URL, or an error naming both repos.
 */
export async function matchPrRemote(
  $: Engine,
  root: string,
  pr: PrRef,
): Promise<{ remote: 'origin' | 'upstream'; remoteUrl: string } | { error: string }> {
  const candidates: Array<'origin' | 'upstream'> = ['origin', 'upstream']
  const seenLabels: string[] = []

  for (const name of candidates) {
    const res = await $.process
      .run(['git', '-C', root, 'remote', 'get-url', name], { timeoutMs: GIT_LOCAL_TIMEOUT_MS })
      .catch(() => null)
    if (!res || res.exitCode !== 0) continue
    const rawUrl = res.stdout.trim()
    if (!rawUrl) continue
    const cleanUrl = sanitizeRemoteUrl(rawUrl)
    const identity = parseRemoteUrl(rawUrl)
    if (identity && remoteMatchesPr(identity, pr)) {
      return { remote: name, remoteUrl: cleanUrl }
    }
    seenLabels.push(`${name}: ${identity ? identity.label : cleanUrl}`)
  }

  if (seenLabels.length === 0) {
    return {
      error: `PR belongs to ${pr.repoLabel}, but this repository has no origin or upstream remote configured`,
    }
  }
  return {
    error: `PR belongs to ${pr.repoLabel}, which does not match this repository (${seenLabels.join(', ')})`,
  }
}

// ------------------------------------------------------------------ metadata fetching

function firstLine(text: string, maxLen = 200): string {
  const line = text.trim().split(/\r?\n/)[0]?.trim() ?? ''
  return line.length > maxLen ? `${line.slice(0, maxLen)}...` : line
}

function adoApiUrl(pr: AdoPrRef): string {
  const repoEnc = encodeURIComponent(pr.repo)
  if (pr.service === 'cloud') {
    if (pr.hostname === 'dev.azure.com') {
      return `https://dev.azure.com/${encodeURIComponent(pr.org)}/${encodeURIComponent(pr.project)}/_apis/git/repositories/${repoEnc}/pullrequests/${pr.number}?api-version=7.1`
    }
    return `https://${pr.host}/${encodeURIComponent(pr.project)}/_apis/git/repositories/${repoEnc}/pullrequests/${pr.number}?api-version=7.1`
  }
  const basePath = pr.baseSegments.map(encodeURIComponent).join('/')
  return `https://${pr.host}/${basePath}/_apis/git/repositories/${repoEnc}/pullrequests/${pr.number}?api-version=7.1`
}

function stripHeadsPrefix(ref: string | null): string | null {
  if (!ref) return null
  return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref
}

async function fetchGithubMetadata(
  $: Engine,
  pr: GithubPrRef,
): Promise<{ metadata: PrMetadata; reason: null } | { metadata: null; reason: string }> {
  const repoSpec = `${pr.host}/${pr.owner}/${pr.repo}`
  const res = await $.process
    .run(
      [
        'gh',
        'pr',
        'view',
        String(pr.number),
        '--repo',
        repoSpec,
        '--json',
        'title,body,author,baseRefName,headRefName,baseRefOid,state',
      ],
      { timeoutMs: METADATA_TIMEOUT_MS },
    )
    .catch(err => ({ exitCode: 127, stdout: '', stderr: (err as Error).message }))

  if (res.exitCode !== 0) {
    if (res.exitCode === 124) return { metadata: null, reason: 'gh timed out' }
    const msg = firstLine(res.stderr) || firstLine(res.stdout)
    if (res.exitCode === 127 || /not found|ENOENT/i.test(msg)) {
      return { metadata: null, reason: 'gh CLI is not installed' }
    }
    if (/auth login|not logged|authentication/i.test(msg)) {
      return { metadata: null, reason: `gh is not authenticated for ${pr.host}` }
    }
    return { metadata: null, reason: msg ? `gh failed: ${msg}` : `gh exited with code ${res.exitCode}` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(res.stdout)
  } catch {
    return { metadata: null, reason: 'gh returned invalid JSON' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { metadata: null, reason: 'gh returned unexpected JSON payload' }
  }
  const obj = parsed as Record<string, unknown>
  const authorObj = obj.author && typeof obj.author === 'object' ? (obj.author as Record<string, unknown>) : null
  const author =
    typeof authorObj?.login === 'string' && authorObj.login
      ? authorObj.login
      : typeof authorObj?.name === 'string' && authorObj.name
        ? authorObj.name
        : null

  return {
    metadata: {
      title: typeof obj.title === 'string' ? obj.title : '',
      description: typeof obj.body === 'string' ? obj.body : '',
      author,
      targetBranch: typeof obj.baseRefName === 'string' && obj.baseRefName ? obj.baseRefName : null,
      sourceBranch: typeof obj.headRefName === 'string' && obj.headRefName ? obj.headRefName : null,
      state: typeof obj.state === 'string' && obj.state ? obj.state : null,
      baseCommit: typeof obj.baseRefOid === 'string' && SHA_RE.test(obj.baseRefOid) ? obj.baseRefOid : null,
    },
    reason: null,
  }
}

type AdoCredential = {
  /** Where it came from, for an error message. */
  source: string
  /** The Authorization header's value. */
  auth: string
  /** Every form of the secret to scrub from curl's output. */
  secrets: string[]
}

/** The Azure DevOps resource id `az` issues tokens for (the same for every organization). */
const ADO_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798'
const JWT_RE = /^eyJ[\w-]+\.[\w-]+\.[\w-]+$/

/** An Entra access token goes as Bearer; a PAT as the password of Basic. */
function adoCredential(source: string, secret: string, username = ''): AdoCredential {
  if (JWT_RE.test(secret)) return { source, auth: `Bearer ${secret}`, secrets: [secret] }
  const b64 = base64Encode(`${username}:${secret}`)
  return { source, auth: `Basic ${b64}`, secrets: [secret, b64] }
}

/** The credential git itself uses for the PR's host, from its credential helper. Never prompts. */
async function gitCredential($: Engine, pr: AdoPrRef, root: string | undefined): Promise<AdoCredential | null> {
  const path = pr.url.slice(`https://${pr.host}/`.length).replace(/\/pullrequest\/.*$/i, '')
  const res = await $.process
    .run(
      [
        'env',
        'GIT_TERMINAL_PROMPT=0',
        'GCM_INTERACTIVE=never',
        'GIT_ASKPASS=',
        'git',
        ...(root !== undefined ? ['-C', root] : []),
        '-c',
        'credential.interactive=never',
        'credential',
        'fill',
      ],
      { stdin: `protocol=https\nhost=${pr.host}\npath=${path}\n\n`, timeoutMs: METADATA_TIMEOUT_MS },
    )
    .catch(() => null)
  if (!res || res.exitCode !== 0) return null
  const field = (name: string) => res.stdout.split(/\r?\n/).find(l => l.startsWith(`${name}=`))?.slice(name.length + 1) ?? ''
  const password = field('password')
  // A helper may answer for another host; its secret must not go to this one.
  if (password === '' || field('host').toLowerCase() !== pr.host.toLowerCase()) return null
  return adoCredential('the git credential helper', password, field('username'))
}

/** An access token from an `az login` session (Azure DevOps cloud only). */
async function azCredential($: Engine, pr: AdoPrRef): Promise<AdoCredential | null> {
  if (pr.service !== 'cloud') return null
  const res = await $.process
    .run(['az', 'account', 'get-access-token', '--resource', ADO_RESOURCE, '--query', 'accessToken', '--output', 'tsv'], { timeoutMs: METADATA_TIMEOUT_MS })
    .catch(() => null)
  const token = res?.exitCode === 0 ? res.stdout.trim() : ''
  return JWT_RE.test(token) ? adoCredential('az login', token) : null
}

type AdoFetched = { metadata: PrMetadata; reason: null } | { metadata: null; reason: string; denied?: boolean }

/** AZURE_DEVOPS_EXT_PAT, then git's own credential, then `az login`: the next one is tried when one is refused. */
async function fetchAdoMetadata(
  $: Engine,
  pr: AdoPrRef,
  root: string | undefined,
): Promise<{ metadata: PrMetadata; reason: null } | { metadata: null; reason: string }> {
  const sources: Array<() => Promise<AdoCredential | null>> = [
    async () => {
      const pat = await $.env.get('AZURE_DEVOPS_EXT_PAT')
      return pat ? adoCredential('AZURE_DEVOPS_EXT_PAT', pat) : null
    },
    () => gitCredential($, pr, root),
    () => azCredential($, pr),
  ]
  const refused: string[] = []
  for (const source of sources) {
    const cred = await source()
    if (cred === null) continue
    const res = await requestAdoMetadata($, pr, cred)
    if (res.metadata !== null) return res
    if (!res.denied) return { metadata: null, reason: res.reason }
    refused.push(res.reason)
  }
  return {
    metadata: null,
    reason:
      refused.length > 0
        ? refused.join('; ')
        : 'no Azure DevOps credential: AZURE_DEVOPS_EXT_PAT is not set, and neither the git credential helper nor `az login` has one',
  }
}

async function requestAdoMetadata($: Engine, pr: AdoPrRef, cred: AdoCredential): Promise<AdoFetched> {
  const url = adoApiUrl(pr)
  // Defense in depth: only ever transmit the credential over HTTPS to the matched host.
  if (!url.startsWith(`https://${pr.host}/`)) {
    return { metadata: null, reason: 'refused to send Azure DevOps token to mismatched URL' }
  }

  // Pass Authorization only via curl's stdin config so the token never appears in argv or on disk.
  const stdin = `header = "Authorization: ${cred.auth}"\nheader = "Accept: application/json"\n`
  const res = await $.process
    .run(
      [
        'curl',
        '--silent',
        '--show-error',
        '--max-time',
        CURL_MAX_TIME_SEC,
        '--proto',
        '=https',
        '--max-redirs',
        '0',
        '--write-out',
        '\n%{http_code}',
        '--config',
        '-',
        '--',
        url,
      ],
      { stdin, timeoutMs: METADATA_TIMEOUT_MS },
    )
    .catch(err => ({ exitCode: 127, stdout: '', stderr: (err as Error).message }))

  const safeStderr = cred.secrets.reduce((text, secret) => scrubSecret(text, secret), res.stderr)

  if (res.exitCode !== 0) {
    if (res.exitCode === 124 || res.exitCode === 28) {
      return { metadata: null, reason: 'Azure DevOps API request timed out' }
    }
    const msg = firstLine(safeStderr)
    return {
      metadata: null,
      reason: msg ? `Azure DevOps API request failed: ${msg}` : `curl exited with code ${res.exitCode}`,
    }
  }

  const lastNl = res.stdout.lastIndexOf('\n')
  const body = lastNl === -1 ? res.stdout : res.stdout.slice(0, lastNl)
  const statusStr = lastNl === -1 ? '' : res.stdout.slice(lastNl + 1).trim()
  const httpCode = /^\d{3}$/.test(statusStr) ? Number(statusStr) : null

  if (httpCode === 401 || httpCode === 403) {
    return { metadata: null, denied: true, reason: `Azure DevOps API returned HTTP ${httpCode} (check ${cred.source})` }
  }
  if (httpCode === 203 || (httpCode !== null && httpCode >= 300 && httpCode < 400)) {
    return {
      metadata: null,
      denied: true,
      reason: `Azure DevOps API returned HTTP ${httpCode} (sign-in redirect or invalid token from ${cred.source})`,
    }
  }
  if (httpCode !== null && httpCode !== 200) {
    return { metadata: null, reason: `Azure DevOps API returned HTTP ${httpCode}` }
  }

  const trimmedBody = body.trim()
  if (!trimmedBody || trimmedBody.startsWith('<')) {
    return { metadata: null, denied: true, reason: `Azure DevOps API returned HTML instead of JSON (sign-in page? check ${cred.source})` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(trimmedBody)
  } catch {
    return { metadata: null, reason: 'Azure DevOps API returned invalid JSON' }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { metadata: null, reason: 'Azure DevOps API returned unexpected JSON payload' }
  }

  const obj = parsed as Record<string, unknown>
  const createdBy = obj.createdBy && typeof obj.createdBy === 'object' ? (obj.createdBy as Record<string, unknown>) : null
  const author =
    typeof createdBy?.displayName === 'string' && createdBy.displayName
      ? createdBy.displayName
      : typeof createdBy?.uniqueName === 'string' && createdBy.uniqueName
        ? createdBy.uniqueName
        : null
  const targetRefName = typeof obj.targetRefName === 'string' && obj.targetRefName ? obj.targetRefName : null
  const sourceRefName = typeof obj.sourceRefName === 'string' && obj.sourceRefName ? obj.sourceRefName : null
  const commitId = (v: unknown): string | null => {
    const id = v && typeof v === 'object' ? (v as Record<string, unknown>).commitId : null
    return typeof id === 'string' && SHA_RE.test(id) ? id : null
  }

  return {
    metadata: {
      title: typeof obj.title === 'string' ? obj.title : '',
      description: typeof obj.description === 'string' ? obj.description : '',
      author,
      targetBranch: stripHeadsPrefix(targetRefName),
      sourceBranch: stripHeadsPrefix(sourceRefName),
      state: typeof obj.status === 'string' && obj.status ? obj.status : null,
      sourceRefName,
      mergeStatus: typeof obj.mergeStatus === 'string' && obj.mergeStatus ? obj.mergeStatus : null,
      lastMergeSourceCommit: commitId(obj.lastMergeSourceCommit),
      baseCommit: commitId(obj.lastMergeTargetCommit),
    },
    reason: null,
  }
}

/**
 * Fetch PR metadata via `gh` (GitHub/GHE) or `curl` (Azure DevOps: `AZURE_DEVOPS_EXT_PAT`, else the
 * credential git or `az` already has). `root` is the checkout whose git config names the credential helper.
 * Callers must match `pr` against the local repo's remote before calling this.
 */
export async function fetchPrMetadata(
  $: Engine,
  pr: PrRef,
  root?: string,
): Promise<{ metadata: PrMetadata; reason: null } | { metadata: null; reason: string }> {
  return pr.platform === 'github' ? fetchGithubMetadata($, pr) : fetchAdoMetadata($, pr, root)
}

// ------------------------------------------------------------------ git fetch & commit resolution

async function gitFetch(
  $: Engine,
  root: string,
  remote: 'origin' | 'upstream',
  refspec: string,
  timeoutMs: number,
): Promise<{ ok: true } | { ok: false; error: string }> {
  // Use `env GIT_TERMINAL_PROMPT=0` instead of `init.env` so hosts that replace env cannot drop PATH/SSH_AUTH_SOCK.
  const res = await $.process
    .run(
      [
        'env',
        'GIT_TERMINAL_PROMPT=0',
        'git',
        '-C',
        root,
        '-c',
        'credential.interactive=never',
        'fetch',
        '--no-tags',
        '--no-recurse-submodules',
        '--',
        remote,
        refspec,
      ],
      { timeoutMs },
    )
    .catch(err => ({ exitCode: 127, stdout: '', stderr: (err as Error).message }))

  if (res.exitCode === 0) return { ok: true }
  if (res.exitCode === 124) return { ok: false, error: `git fetch timed out after ${timeoutMs}ms` }
  const msg = firstLine(res.stderr) || firstLine(res.stdout) || `exit ${res.exitCode}`
  // git names the remote URL in some errors, and that URL may carry credentials.
  return { ok: false, error: msg.replace(/:\/\/[^/\s]*@/g, '://') }
}

async function mergeBaseOf($: Engine, root: string, a: string, b: string): Promise<{ sha: string } | { error: string }> {
  const res = await $.process.run(['git', '-C', root, 'merge-base', a, b], { timeoutMs: GIT_LOCAL_TIMEOUT_MS }).catch(() => null)
  const sha = res?.stdout.trim() ?? ''
  if (res && res.exitCode === 0 && SHA_RE.test(sha)) return { sha }
  return { error: res ? firstLine(res.stderr) || `exit ${res.exitCode}` : 'git merge-base failed' }
}

async function revParse($: Engine, root: string, rev: string): Promise<string | null> {
  const res = await $.process
    .run(['git', '-C', root, 'rev-parse', '--verify', rev], { timeoutMs: GIT_LOCAL_TIMEOUT_MS })
    .catch(() => null)
  if (!res || res.exitCode !== 0) return null
  const sha = res.stdout.trim()
  return SHA_RE.test(sha) ? sha : null
}

async function inferDefaultBranch($: Engine, root: string, remote: 'origin' | 'upstream'): Promise<string> {
  const sym = await $.process
    .run(['git', '-C', root, 'symbolic-ref', '--quiet', '--short', `refs/remotes/${remote}/HEAD`], {
      timeoutMs: GIT_LOCAL_TIMEOUT_MS,
    })
    .catch(() => null)
  if (sym && sym.exitCode === 0) {
    const raw = sym.stdout.trim()
    const prefix = `${remote}/`
    const branch = raw.startsWith(prefix) ? raw.slice(prefix.length) : raw
    if (isSafeBranchName(branch)) return branch
  }

  for (const candidate of ['main', 'master']) {
    const check = await $.process
      .run(['git', '-C', root, 'show-ref', '--verify', '--quiet', `refs/remotes/${remote}/${candidate}`], {
        timeoutMs: GIT_LOCAL_TIMEOUT_MS,
      })
      .catch(() => null)
    if (check && check.exitCode === 0) return candidate
  }

  const head = await $.process
    .run(['git', '-C', root, 'symbolic-ref', '--quiet', '--short', 'HEAD'], { timeoutMs: GIT_LOCAL_TIMEOUT_MS })
    .catch(() => null)
  if (head && head.exitCode === 0) {
    const branch = head.stdout.trim()
    if (isSafeBranchName(branch)) return branch
  }

  return 'main'
}

/**
 * Parse a PR link, verify it matches this repository's `origin` or `upstream` remote,
 * fetch optional metadata, fetch the PR commits into an omh-owned ref, and compute merge-base.
 */
export async function fetchPr(
  $: Engine,
  opts: { root: string; url: string; timeoutMs?: number },
): Promise<PrFetchResult | { error: string }> {
  const pr = parsePrUrl(opts.url)
  if ('error' in pr) return pr

  const matched = await matchPrRemote($, opts.root, pr)
  if ('error' in matched) return matched

  const fetchTimeoutMs = opts.timeoutMs ?? GIT_FETCH_TIMEOUT_MS
  const metaRes = await fetchPrMetadata($, pr, opts.root)
  const metadata = metaRes.metadata
  const metadataReason = metaRes.reason

  const refPrefix = `refs/omh/pr/${pr.platform}/${pr.number}`
  let headCommit: string | null = null
  let fetchedRef = `${refPrefix}/head`
  let mergeParent1: string | null = null

  if (pr.platform === 'github') {
    const fetched = await gitFetch($, opts.root, matched.remote, `+refs/pull/${pr.number}/head:${fetchedRef}`, fetchTimeoutMs)
    if (!fetched.ok) {
      return { error: `could not fetch GitHub PR #${pr.number} from ${matched.remote}: ${fetched.error}` }
    }
    headCommit = await revParse($, opts.root, `${fetchedRef}^{commit}`)
    if (!headCommit) {
      return { error: `fetched ${fetchedRef}, but could not resolve its commit SHA` }
    }
  } else {
    // Azure DevOps exposes `refs/pull/<n>/merge` (server-computed merge of target + source), not `/head`.
    // When conflicts exist or `/merge` is unavailable, fall back to `sourceRefName` from REST metadata.
    const mergeRef = `${refPrefix}/merge`
    const headRef = `${refPrefix}/head`
    const safeSourceRef =
      metadata?.sourceRefName && isSafeGitRef(metadata.sourceRefName) ? metadata.sourceRefName : null
    const skipMerge = metadata?.mergeStatus?.toLowerCase() === 'conflicts' && safeSourceRef !== null

    let mergeError: string | null = null
    if (!skipMerge) {
      const merged = await gitFetch($, opts.root, matched.remote, `+refs/pull/${pr.number}/merge:${mergeRef}`, fetchTimeoutMs)
      if (merged.ok) {
        fetchedRef = mergeRef
        // For a PR merge commit, parent 1 is the target and parent 2 is the PR source head.
        const p2 = await revParse($, opts.root, `${mergeRef}^2^{commit}`)
        if (p2) {
          headCommit = p2
          mergeParent1 = await revParse($, opts.root, `${mergeRef}^1^{commit}`)
        } else {
          headCommit = await revParse($, opts.root, `${mergeRef}^{commit}`)
        }
      } else {
        mergeError = merged.error
      }
    }

    if (!headCommit && safeSourceRef !== null) {
      const src = await gitFetch($, opts.root, matched.remote, `+${safeSourceRef}:${headRef}`, fetchTimeoutMs)
      if (src.ok) {
        fetchedRef = headRef
        headCommit = await revParse($, opts.root, `${headRef}^{commit}`)
      } else if (!mergeError) {
        mergeError = src.error
      }
    }

    if (!headCommit && metadata?.lastMergeSourceCommit && SHA_RE.test(metadata.lastMergeSourceCommit)) {
      const bySha = await gitFetch(
        $,
        opts.root,
        matched.remote,
        `+${metadata.lastMergeSourceCommit}:${headRef}`,
        fetchTimeoutMs,
      )
      if (bySha.ok) {
        fetchedRef = headRef
        headCommit = await revParse($, opts.root, `${headRef}^{commit}`)
      }
    }

    if (!headCommit) {
      const hint =
        metadata === null
          ? ' (if the PR has merge conflicts or is closed, set AZURE_DEVOPS_EXT_PAT or run `az login` so omh can fall back to the source branch)'
          : ''
      return {
        error: `could not fetch Azure DevOps PR #${pr.number} from ${matched.remote}: ${mergeError ?? 'unable to resolve PR head commit'}${hint}`,
      }
    }
  }

  // Resolve target branch and its commit.
  let targetBranch: string
  let targetBranchInferred: boolean
  if (metadata?.targetBranch && isSafeBranchName(metadata.targetBranch)) {
    targetBranch = metadata.targetBranch
    targetBranchInferred = false
  } else {
    targetBranch = await inferDefaultBranch($, opts.root, matched.remote)
    targetBranchInferred = true
  }

  const baseRef = `${refPrefix}/base`
  let targetCommit: string | null = null
  const baseFetch = await gitFetch(
    $,
    opts.root,
    matched.remote,
    `+refs/heads/${targetBranch}:${baseRef}`,
    fetchTimeoutMs,
  )
  if (baseFetch.ok) {
    targetCommit = await revParse($, opts.root, `${baseRef}^{commit}`)
  }
  if (!targetCommit && mergeParent1) {
    targetCommit = mergeParent1
  }
  if (!targetCommit) {
    targetCommit = await revParse($, opts.root, `refs/remotes/${matched.remote}/${targetBranch}^{commit}`)
  }
  if (!targetCommit) {
    return {
      error: `could not resolve target branch '${targetBranch}' from ${matched.remote}: ${baseFetch.ok ? 'commit not found' : baseFetch.error}`,
    }
  }

  const first = await mergeBaseOf($, opts.root, targetCommit, headCommit)
  if ('error' in first) {
    return { error: `could not compute merge-base between ${targetBranch} and PR #${pr.number}: ${first.error}` }
  }
  let mergeBase = first.sha
  // Once merged, the target contains the PR head and the range is empty: use the target as it was before.
  for (const before of [metadata?.baseCommit, mergeParent1]) {
    if (mergeBase !== headCommit) break
    if (!before) continue
    const mb = await mergeBaseOf($, opts.root, before, headCommit)
    if ('error' in mb || mb.sha === headCommit) continue
    mergeBase = mb.sha
    targetCommit = before
  }
  if (mergeBase === headCommit) {
    return {
      error: `PR #${pr.number} has no changes left to compare with ${targetBranch}: it is probably merged, and its earlier base is not known`,
    }
  }

  return {
    pr,
    remote: matched.remote,
    remoteUrl: matched.remoteUrl,
    headCommit,
    targetBranch,
    targetBranchInferred,
    targetCommit,
    mergeBase,
    diffRange: `${mergeBase}..${headCommit}`,
    fetchedRef,
    metadata,
    metadataReason,
  }
}
