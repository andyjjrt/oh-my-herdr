// Sample cases to check Jev's blocked-check answers against realistic agent screens.
//
// Accuracy mode (sends fixtures one at a time to the configured Jev URL):
//   bun scripts/jev-blocked-eval.ts [--case <id>] [--threshold 0.1] [--url <url>] [--list]
//
// Fake Jev (local server for offline accuracy runs):
//   bun scripts/jev-blocked-eval.ts --serve <probability> [--port 8787]
//
// Uses core/blocked-check's askBlocked and isFalseAlarm, the same path omh uses. The API key is
// never printed, and the fake server logs only metadata (never the screen or Authorization).

import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import {
  askBlocked,
  BLOCKED_CHECK_TIMEOUT_MS,
  BLOCKED_CHECK_URL,
  blockedCheckUrlProblem,
  isFalseAlarm,
} from "../core/blocked-check"
import type { BlockedCheckConfig } from "../core/config"
import type { Engine, EnvName, HttpInit, HttpResponse, Timer } from "../core/host"

const FIXTURES_PATH = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "blocked-screens.json")
const DEFAULT_THRESHOLD = 0.1
const DEFAULT_PORT = 8787
const DEFAULT_MODEL = "jev-latest"

type Expected = "needs-person" | "false-alarm"
type Fixture = { id: string; agent: string; expected: Expected; why: string; screen: string }

type AccuracyArgs = { mode: "accuracy"; caseId: string | null; threshold: number; url: string; list: boolean }
type ServeArgs = { mode: "serve"; probability: number; port: number }
type Args = AccuracyArgs | ServeArgs

const USAGE = [
  "usage:",
  "  bun scripts/jev-blocked-eval.ts [--case <id>] [--threshold 0.1] [--url <url>] [--list]",
  "  bun scripts/jev-blocked-eval.ts --serve <probability> [--port 8787]",
].join("\n")

function fail(message: string): never {
  console.error(`jev-blocked-eval: ${message}`)
  console.error(USAGE)
  process.exit(2)
}

function parseNumber(flag: string, raw: string): number {
  if (raw.trim() === "") fail(`${flag} needs a number`)
  const n = Number(raw)
  if (!Number.isFinite(n)) fail(`${flag} must be a finite number (got ${JSON.stringify(raw)})`)
  return n
}

function parseArgs(argv: string[]): Args {
  let caseId: string | null = null
  let threshold = DEFAULT_THRESHOLD
  let thresholdGiven = false
  let url = BLOCKED_CHECK_URL
  let urlGiven = false
  let list = false
  let serve: number | null = null
  let port: number | null = null

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!
    const next = (flag: string): string => {
      const value = argv[++i]
      if (value === undefined || value.startsWith("--")) fail(`${flag} requires a value`)
      return value
    }
    if (arg === "--help" || arg === "-h") {
      console.log(USAGE)
      process.exit(0)
    } else if (arg === "--list") {
      list = true
    } else if (arg === "--case") {
      caseId = next("--case")
      if (caseId.trim() === "") fail("--case requires a non-empty id")
    } else if (arg === "--threshold") {
      const raw = next("--threshold")
      threshold = parseNumber("--threshold", raw)
      if (threshold < 0 || threshold > 1) fail(`--threshold must be between 0 and 1 (got ${raw})`)
      thresholdGiven = true
    } else if (arg === "--url") {
      url = next("--url")
      const problem = blockedCheckUrlProblem(url)
      if (problem !== null) fail(`--url ${problem}`)
      urlGiven = true
    } else if (arg === "--serve") {
      const raw = next("--serve")
      serve = parseNumber("--serve", raw)
      if (serve < 0 || serve > 1) fail(`--serve probability must be between 0 and 1 (got ${raw})`)
    } else if (arg === "--port") {
      const raw = next("--port")
      if (!/^\d+$/.test(raw)) fail(`--port must be an integer between 1 and 65535 (got ${raw})`)
      port = Number(raw)
      if (!Number.isInteger(port) || port < 1 || port > 65535) fail(`--port must be an integer between 1 and 65535 (got ${raw})`)
    } else {
      fail(`unknown argument: ${arg}`)
    }
  }

  if (serve !== null) {
    const conflicts = [
      list ? "--list" : null,
      caseId !== null ? "--case" : null,
      thresholdGiven ? "--threshold" : null,
      urlGiven ? "--url" : null,
    ].filter((value): value is string => value !== null)
    if (conflicts.length > 0) fail(`--serve cannot be combined with ${conflicts.join(", ")}`)
    return { mode: "serve", probability: serve, port: port ?? DEFAULT_PORT }
  }
  if (port !== null) fail("--port is only valid with --serve")
  return { mode: "accuracy", caseId, threshold, url, list }
}

function loadFixtures(): Fixture[] {
  let raw: unknown
  try {
    raw = JSON.parse(readFileSync(FIXTURES_PATH, "utf8"))
  } catch (err) {
    fail(`cannot read fixtures at ${FIXTURES_PATH}: ${err instanceof Error ? err.message : String(err)}`)
  }
  if (!Array.isArray(raw)) fail(`fixtures must be a JSON array: ${FIXTURES_PATH}`)

  const fixtures: Fixture[] = []
  const ids = new Set<string>()
  for (const [index, item] of raw.entries()) {
    if (item === null || typeof item !== "object" || Array.isArray(item)) fail(`fixture ${index} must be an object`)
    const record = item as Record<string, unknown>
    const id = record.id
    if (typeof id !== "string" || id.trim() === "") fail(`fixture ${index} has no id`)
    if (ids.has(id)) fail(`duplicate fixture id: ${id}`)
    const agent = record.agent
    if (typeof agent !== "string" || agent.trim() === "") fail(`fixture ${id} has no agent`)
    const expected = record.expected
    if (expected !== "needs-person" && expected !== "false-alarm") fail(`fixture ${id} has invalid expected: ${String(expected)}`)
    const why = record.why
    if (typeof why !== "string" || why.trim() === "") fail(`fixture ${id} has no why`)
    const screen = record.screen
    if (typeof screen !== "string" || screen.trim() === "") fail(`fixture ${id} has no screen`)
    ids.add(id)
    fixtures.push({ id, agent, expected, why, screen })
  }
  if (fixtures.length === 0) fail("fixtures array is empty")
  return fixtures
}

function lineCount(screen: string): number {
  return screen.split("\n").filter(line => line.trim() !== "").length
}

function printTable(header: string[], rows: string[][]): void {
  const widths = header.map((title, column) => Math.max(title.length, ...rows.map(row => (row[column] ?? "").length)))
  const render = (cells: string[]): string =>
    cells.map((cell, column) => (column === cells.length - 1 ? cell : cell.padEnd(widths[column]!))).join("  ")
  console.log(render(header))
  for (const row of rows) console.log(render(row))
}

function selectFixtures(fixtures: Fixture[], caseId: string | null): Fixture[] {
  if (caseId === null) return fixtures
  const found = fixtures.find(fixture => fixture.id === caseId)
  if (found === undefined) fail(`unknown case: ${caseId} (use --list to see ids)`)
  return [found]
}

function printList(fixtures: Fixture[]): void {
  printTable(
    ["ID", "AGENT", "EXPECTED", "LINES", "WHY"],
    fixtures.map(fixture => [fixture.id, fixture.agent, fixture.expected, String(lineCount(fixture.screen)), fixture.why]),
  )
  const needs = fixtures.filter(fixture => fixture.expected === "needs-person").length
  console.log("")
  console.log(
    `${fixtures.length} case${fixtures.length === 1 ? "" : "s"}: ${needs} needs-person, ${fixtures.length - needs} false-alarm`,
  )
}

function hasApiKey(): boolean {
  return (process.env.TYPESAFE_API_KEY ?? "").trim() !== ""
}

function bunHost(): Pick<Engine, "env" | "http" | "clock"> {
  return {
    env: {
      get: async (name: EnvName) => process.env[name],
    },
    http: {
      fetch: async (url: string, init?: HttpInit): Promise<HttpResponse> => {
        const controller = new AbortController()
        const abort = setTimeout(() => controller.abort(), BLOCKED_CHECK_TIMEOUT_MS + 250)
        try {
          const res = await fetch(url, {
            method: init?.method ?? "GET",
            headers: init?.headers,
            body: init?.body,
            signal: controller.signal,
          })
          return { status: res.status, ok: res.ok, text: await res.text() }
        } finally {
          clearTimeout(abort)
        }
      },
    },
    clock: {
      now: async () => Date.now(),
      after: (ms: number, fn: () => void): Timer => {
        const timer = setTimeout(fn, ms)
        return { cancel: () => clearTimeout(timer) }
      },
      every: (ms: number, fn: () => void): Timer => {
        const timer = setInterval(fn, ms)
        return { cancel: () => clearInterval(timer) }
      },
    },
  }
}

async function runAccuracy(args: AccuracyArgs, fixtures: Fixture[]): Promise<number> {
  const selected = selectFixtures(fixtures, args.caseId)
  if (args.list) {
    printList(selected)
    return 0
  }
  if (args.url === BLOCKED_CHECK_URL && !hasApiKey()) {
    console.error(
      "jev-blocked-eval: TYPESAFE_API_KEY is not set for the default Jev URL; set it, or test against a local fake with --serve and --url.",
    )
    return 2
  }

  const cfg: BlockedCheckConfig = {
    enabled: true,
    url: args.url,
    model: DEFAULT_MODEL,
    falseAlarmBelow: args.threshold,
  }
  const host = bunHost()
  const rows: string[][] = []
  let realBlocksHeld = 0
  let falseAlarmsWoken = 0
  let requestFailures = 0

  for (const fixture of selected) {
    const answer = await askBlocked(host, cfg, { agent: fixture.agent, screen: fixture.screen })
    const action = isFalseAlarm(answer, cfg) ? "hold" : "wake"
    let result: string
    if (!answer.ok) {
      requestFailures++
      result = "not judged"
    } else if (fixture.expected === "needs-person") {
      if (action === "hold") {
        realBlocksHeld++
        result = "MISS"
      } else {
        result = "ok"
      }
    } else {
      if (action === "wake") {
        falseAlarmsWoken++
        result = "MISS"
      } else {
        result = "ok"
      }
    }
    rows.push([fixture.id, fixture.expected, answer.ok ? String(answer.probability) : answer.reason, action, result])
  }

  printTable(["ID", "EXPECTED", "PROB/REASON", "OMH", "RESULT"], rows)
  console.log("")
  console.log(
    `Summary: ${selected.length} case${selected.length === 1 ? "" : "s"} | ` +
      `real blocks held (dangerous): ${realBlocksHeld} | ` +
      `false alarms woken (harmless): ${falseAlarmsWoken} | ` +
      `request failures (not judged): ${requestFailures}`,
  )
  return realBlocksHeld > 0 || requestFailures > 0 ? 1 : 0
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function parseRecord(text: string): Record<string, unknown> {
  try {
    return asRecord(JSON.parse(text))
  } catch {
    return {}
  }
}

function runServe(args: ServeArgs): boolean {
  let server: ReturnType<typeof Bun.serve> | null = null
  try {
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: args.port,
      fetch: async request => {
        const url = new URL(request.url)
        if (request.method !== "POST" || url.pathname !== "/v1/systemone") {
          return new Response("not found", { status: 404 })
        }
        const body = parseRecord(await request.text())
        const state = asRecord(body.state)
        const model = typeof body.model === "string" && body.model.trim() !== "" ? body.model : DEFAULT_MODEL
        const agent = typeof state.agent === "string" && state.agent.trim() !== "" ? state.agent : "unknown"
        const screen = typeof state.screen === "string" ? state.screen : ""
        const lines = screen === "" ? 0 : screen.split("\n").length
        console.log(`${new Date().toISOString()}  agent=${agent}  lines=${lines}  probability=${args.probability}`)
        const payload = {
          model,
          answers: { needs_attention: { type: "noul", noul: args.probability } },
          usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 },
        }
        return new Response(JSON.stringify(payload), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      },
    })
  } catch (err) {
    console.error(`jev-blocked-eval: cannot listen on 127.0.0.1:${args.port}: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(1)
  }

  const running = server
  if (running === null) return false
  const url = `http://127.0.0.1:${running.port}/v1/systemone`
  console.log(`fake Jev listening on ${url} (probability ${args.probability})`)
  console.log("")
  console.log("Paste into config.json:")
  console.log('  "blocked_check": {')
  console.log('    "enabled": true,')
  console.log(`    "url": "${url}",`)
  console.log(`    "model": "${DEFAULT_MODEL}",`)
  console.log('    "false_alarm_below": 0.1')
  console.log("  }")

  const stop = () => {
    running.stop(true)
    process.exit(0)
  }
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)
  return true
}

async function main(): Promise<number> {
  const args = parseArgs(process.argv.slice(2))
  if (args.mode === "serve") return runServe(args) ? 0 : 1
  return runAccuracy(args, loadFixtures())
}

main().then(
  code => {
    process.exitCode = code
  },
  err => {
    console.error(`jev-blocked-eval: ${err instanceof Error ? err.message : String(err)}`)
    process.exitCode = 1
  },
)
