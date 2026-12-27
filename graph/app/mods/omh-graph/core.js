// GENERATED FILE - do not edit; bundled from /graph/core by bun scripts/sync.ts (sources 23e3cb43b18b8b6a)
// graph/core/layout.ts
var ICON = { pending: "○", working: "●", blocked: "?", alert: "!", reported: "◆", verified: "✓", abandoned: "✗" };
function directDeps(order, deps) {
  const above = new Map;
  const out = new Map;
  for (const id of order) {
    const own = [...new Set(deps.get(id) ?? [])].filter((d) => above.has(d));
    out.set(id, own.filter((d) => !own.some((o) => above.get(o).has(d))));
    above.set(id, new Set(own.flatMap((d) => [d, ...above.get(d)])));
  }
  return out;
}
var cell = (over = {}) => ({ up: false, down: false, left: false, right: false, crossing: false, node: false, ...over });
function graphRows(run, deps) {
  const order = run.waves.flatMap((w) => w.tasks.map((t) => t.id));
  const needs = directDeps(order, deps);
  const waiting = new Map(order.map((id) => [id, 0]));
  for (const list of needs.values())
    for (const d of list)
      waiting.set(d, waiting.get(d) + 1);
  const lanes = [];
  const passing = () => lanes.map((l) => cell({ up: l !== null, down: l !== null }));
  const rows = [];
  for (const wave of run.waves) {
    if (wave.tasks.length === 0)
      rows.push({ kind: "wave", wave, cells: passing() });
    for (const task of wave.tasks) {
      const own = needs.get(task.id);
      const from = own.map((d) => lanes.indexOf(d));
      for (const d of own)
        waiting.set(d, waiting.get(d) - 1);
      const ends = (c) => waiting.get(lanes[c]) === 0;
      let column = [...from].sort((a, b) => a - b).find(ends) ?? -1;
      if (column < 0)
        column = lanes.indexOf(null);
      if (column < 0)
        column = lanes.push(null) - 1;
      if (from.some((c) => c !== column)) {
        const joined = [...from, column];
        const lo = Math.min(...joined);
        const hi = Math.max(...joined);
        const cells = passing().map((lane, c) => {
          const across = { left: c > lo && c <= hi, right: c >= lo && c < hi };
          if (!joined.includes(c))
            return { ...lane, ...across, crossing: lane.up && across.left };
          const up = from.includes(c);
          return cell({ ...across, up, down: c === column || up && !ends(c) });
        });
        rows.push({ kind: "join", cells });
      }
      for (const c of from)
        if (ends(c))
          lanes[c] = null;
      if (task === wave.tasks[0]) {
        const cells = passing();
        cells[column] = cell({ up: from.length > 0, down: from.length > 0 });
        rows.push({ kind: "wave", wave, cells });
      }
      const goesOn = waiting.get(task.id) > 0;
      const cells = passing();
      cells[column] = cell({ node: true, up: from.length > 0, down: goesOn });
      rows.push({ kind: "task", task, wave, cells });
      lanes[column] = goesOn ? task.id : null;
    }
  }
  const width = Math.max(0, ...rows.map((r) => r.cells.length));
  for (const r of rows)
    while (r.cells.length < width)
      r.cells.push(cell());
  return rows;
}
var BOX = { 0: " ", 3: "│", 5: "╯", 6: "╮", 7: "┤", 9: "╰", 10: "╭", 11: "├", 12: "─", 13: "┴", 14: "┬", 15: "┼" };
function laneText(r) {
  return r.cells.map((c, i) => {
    const box = c.node && r.kind === "task" ? ICON[r.task.status] : c.crossing ? "│" : BOX[(c.up ? 1 : 0) + (c.down ? 2 : 0) + (c.left ? 4 : 0) + (c.right ? 8 : 0)];
    return i === r.cells.length - 1 ? box : box + (c.right ? "─" : " ");
  }).join("");
}
// core/route.ts
var INTENTS = ["explore", "research", "implement", "fix", "review", "plan", "write"];

// core/plan.ts
var TASK_ID = /^[A-Za-z0-9._-]{1,64}$/;
var isScout = (id) => /^scout-/i.test(id);
var rec = (v) => v !== null && typeof v === "object" && !Array.isArray(v) ? v : {};
var strings = (v) => Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
function parsePlan(raw, categories) {
  const errors = [];
  const r = rec(raw);
  const goal = typeof r.goal === "string" ? r.goal.trim() : "";
  if (!goal)
    errors.push('"goal" is required');
  if (!Array.isArray(r.waves) || r.waves.length === 0)
    errors.push('"waves" must be a non-empty array');
  const waves = [];
  const seen = new Map;
  for (const [i, wv] of (Array.isArray(r.waves) ? r.waves : []).entries()) {
    const w = rec(wv);
    const id = typeof w.id === "number" ? w.id : i + 1;
    if (waves.some((x) => x.id === id))
      errors.push(`wave id ${id} is used twice`);
    if (waves.length > 0 && id <= waves[waves.length - 1].id)
      errors.push(`wave ids must increase (wave ${id})`);
    const gate = typeof w.gate === "string" ? w.gate.trim() : "";
    if (!gate)
      errors.push(`wave ${id}: "gate" is required (how you will check this wave before the next starts)`);
    const tasks = [];
    if (!Array.isArray(w.tasks) || w.tasks.length === 0)
      errors.push(`wave ${id}: "tasks" must be a non-empty array`);
    for (const tv of Array.isArray(w.tasks) ? w.tasks : []) {
      const t = rec(tv);
      const tid = typeof t.id === "string" ? t.id : "";
      if (!TASK_ID.test(tid)) {
        errors.push(`wave ${id}: task id '${tid}' must match ${TASK_ID.source}`);
        continue;
      }
      if (isScout(tid))
        errors.push(`task id '${tid}': the scout- prefix is reserved for scouts (omh_dispatch before a plan); pick another id`);
      if (seen.has(tid))
        errors.push(`task id '${tid}' is used twice`);
      const intent = t.intent;
      if (!INTENTS.includes(intent))
        errors.push(`task ${tid}: "intent" must be one of ${INTENTS.join(", ")}`);
      const category = typeof t.category === "string" ? t.category : "";
      if (!categories.includes(category))
        errors.push(`task ${tid}: ${unknownCategory(category, categories)}`);
      tasks.push({
        id: tid,
        title: typeof t.title === "string" && t.title.trim() ? t.title.trim() : tid,
        intent,
        category,
        owns: strings(t.owns).map(normalizePath),
        deps: strings(t.deps)
      });
      seen.set(tid, id);
    }
    waves.push({ id, gate, tasks });
  }
  for (const w of waves) {
    const owner = new Map;
    for (const t of w.tasks) {
      for (const f of t.owns) {
        const other = [...owner.entries()].find(([g]) => overlaps(f, g));
        if (other)
          errors.push(`wave ${w.id}: '${f}' is owned by both ${other[1]} and ${t.id}; tasks in one wave must not share files`);
        owner.set(f, t.id);
      }
      for (const d of t.deps) {
        const dw = seen.get(d);
        if (dw === undefined)
          errors.push(`task ${t.id}: dependency '${d}' is not in the plan`);
        else if (dw >= w.id)
          errors.push(`task ${t.id}: dependency '${d}' must be in an earlier wave`);
      }
    }
  }
  return errors.length > 0 ? { errors } : { plan: { goal, waves } };
}
function normalizePath(p) {
  return p.trim().replace(/^\.\//, "").replace(/\/+$/, "");
}
function overlaps(a, b) {
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}
function taskStatus(f) {
  if (f.verified)
    return "verified";
  if (f.abandoned)
    return "abandoned";
  if (f.phase === "blocked")
    return "blocked";
  if (f.phase === "dispatched" || f.phase === "running" || f.phase === "checking")
    return "working";
  if (f.hasResult)
    return "reported";
  if (!f.dispatched)
    return "pending";
  switch (f.phase) {
    case "stalled":
    case "idle-no-result":
    case "gone":
      return "alert";
    case null:
      return "alert";
    default:
      return "working";
  }
}
var DONE = new Set(["verified", "abandoned"]);
function currentWave(waves) {
  return waves.find((w) => !w.gatePassed)?.id ?? null;
}
function runView(id, dir, plan, gates, facts) {
  const waves = plan.waves.map((w) => ({
    id: w.id,
    gate: w.gate,
    gatePassed: gates.has(w.id),
    tasks: w.tasks.map((t) => {
      const f = facts(t.id);
      return { id: t.id, title: t.title, category: t.category, status: taskStatus(f), worker: f.worker, profile: f.profile, note: f.note };
    })
  }));
  return { id, dir, goal: plan.goal, current: currentWave(waves), waves };
}
function editDistance(a, b) {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1;i <= a.length; i++) {
    const cur = [i];
    for (let j = 1;j <= b.length; j++)
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    prev = cur;
  }
  return prev[b.length];
}
function closestName(name, known) {
  const n = name.toLowerCase();
  let best = null;
  for (const k of known) {
    const kl = k.toLowerCase();
    const d = n.length >= 3 && (kl.startsWith(n) || n.startsWith(kl)) ? 0.5 : editDistance(n, kl);
    if (d <= 2 && (best === null || d < best.d))
      best = { name: k, d };
  }
  return best?.name ?? null;
}
function unknownCategory(category, known) {
  const near = closestName(category, known);
  const hint = near !== null ? ` — did you mean '${near}'?` : "";
  const intent = INTENTS.includes(category) ? ` '${category}' is an intent; the category is a routing name from the config.` : "";
  return `unknown category '${category}'${hint}${intent} (known: ${known.join(", ")})`;
}

// graph/core/read.ts
var SCRIPT = String.raw`
cd "$1" 2>/dev/null || exit 0
top=$(git rev-parse --show-toplevel 2>/dev/null) || top=$PWD
omh=$OMH_DIR
if [ -z "$omh" ]; then
  common=$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null) && omh=$(dirname "$common")/.omh || omh=$PWD/.omh
fi
printf '\036root\n%s\n' "$top"
cd "$omh" 2>/dev/null || exit 0
printf '\036runs\n'
ls -t runs/*/plan.json 2>/dev/null | while IFS= read -r p; do
  d=$(dirname "$p"); ended=0
  if [ -e "$d/finished.json" ] || [ -e "$d/closed.json" ]; then ended=1; fi
  printf '%s %s\n' "$ended" "$(basename "$d")"
done
run=$2
set --
for f in runs/*/lead.json; do [ -s "$f" ] && set -- "$@" "$f"; done
if [ -n "$run" ]; then
  printf '\036results\n'
  for f in "runs/$run"/*/result.md; do [ -s "$f" ] && basename "$(dirname "$f")"; done
  for f in status.json agents/*.json "runs/$run/plan.json" "runs/$run/status.json" "runs/$run/gates.json" \
    "runs/$run"/*/dispatch.json "runs/$run"/*/verified.json "runs/$run"/*/abandoned.json; do
    [ -s "$f" ] && set -- "$@" "$f"
  done
fi
[ $# -gt 0 ] && LC_ALL=C awk 'FNR == 1 { printf "\036%s\n", FILENAME } { print }' "$@"
exit 0
`;
function parseParts(out) {
  const parts = new Map;
  for (const part of out.split("\x1E").slice(1)) {
    const nl = part.indexOf(`
`);
    parts.set(nl < 0 ? part : part.slice(0, nl), nl < 0 ? "" : part.slice(nl + 1).trimEnd());
  }
  return parts;
}
function json(parts, name) {
  try {
    const v = JSON.parse(parts.get(name) ?? "");
    return v !== null && typeof v === "object" ? v : null;
  } catch {
    return null;
  }
}
function runIds(parts) {
  const root = parts.get("root");
  const rank = (ended, id) => ended ? 2 : json(parts, `runs/${id}/lead.json`)?.root === root ? 0 : 1;
  return (parts.get("runs") ?? "").split(`
`).filter(Boolean).map((l) => ({ id: l.slice(2), rank: rank(l[0] === "1", l.slice(2)) })).sort((a, b) => a.rank - b.rank).map((r) => r.id);
}
function parseRun(parts, id) {
  const dir = `runs/${id}`;
  const raw = json(parts, `${dir}/plan.json`);
  if (raw === null)
    return { error: `cannot read ${dir}/plan.json` };
  const waves = Array.isArray(raw.waves) ? raw.waves : [];
  const parsed = parsePlan(raw, waves.flatMap((w) => Array.isArray(w?.tasks) ? w.tasks.map((t) => t?.category ?? "") : []));
  if ("errors" in parsed)
    return { error: `plan.json: ${parsed.errors.join("; ")}` };
  const agents = [];
  for (const name of parts.keys()) {
    const w = name.startsWith("agents/") ? json(parts, name) : null;
    if (w?.run === id && w.task)
      agents.push(w);
  }
  const live = [json(parts, `${dir}/status.json`), json(parts, "status.json")].find((s) => s?.run === id && Array.isArray(s.tasks))?.tasks ?? [];
  const passed = json(parts, `${dir}/gates.json`)?.passed;
  const results = new Set((parts.get("results") ?? "").split(`
`));
  const plan = new Map(parsed.plan.waves.flatMap((w) => w.tasks).map((t) => [t.id, t]));
  const tasks = new Map;
  const view = runView(id, dir, parsed.plan, new Set(Array.isArray(passed) ? passed : []), (tid) => {
    const dispatch = json(parts, `${dir}/${tid}/dispatch.json`);
    const verified = json(parts, `${dir}/${tid}/verified.json`);
    const abandoned = json(parts, `${dir}/${tid}/abandoned.json`);
    const closing = verified ?? abandoned;
    const holder = agents.find((w) => w.task === tid);
    const hasResult = results.has(tid);
    tasks.set(tid, {
      ...plan.get(tid),
      pane: closing ? null : holder?.pane ?? null,
      dispatchedAt: dispatch?.dispatchedAt ?? null,
      closedAt: closing?.at ?? null,
      retries: dispatch?.retries ?? 0,
      quality: closing?.quality ?? null
    });
    return {
      dispatched: dispatch !== null,
      hasResult,
      verified: verified !== null,
      abandoned: abandoned !== null,
      worker: holder?.name ?? dispatch?.worker ?? null,
      profile: dispatch?.profile ?? null,
      phase: holder && !hasResult && !dispatch?.outcome ? "running" : null,
      note: null
    };
  });
  for (const t of view.waves.flatMap((w) => w.tasks)) {
    const l = live.find((x) => x.id === t.id);
    if (l === undefined || DONE.has(t.status))
      continue;
    t.status = l.status;
    t.note = l.note;
  }
  return { view, tasks };
}
async function readParts(shell, cwd, run) {
  return parseParts(await shell(SCRIPT, [cwd, run !== null && TASK_ID.test(run) ? run : ""]));
}
// graph/core/text.ts
var clean = (s) => s.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
function duration(ms) {
  const min = Math.max(0, Math.floor(ms / 60000));
  if (min < 60)
    return `${min}m`;
  if (min < 1440)
    return `${Math.floor(min / 60)}h${String(min % 60).padStart(2, "0")}m`;
  return `${Math.floor(min / 1440)}d${Math.floor(min % 1440 / 60)}h`;
}
var tasksOf = (run) => run.view.waves.flatMap((w) => w.tasks);
function summary(run) {
  const all = tasksOf(run);
  const closed = all.filter((t) => t.status === "verified" || t.status === "abandoned").length;
  return `${closed}/${all.length} closed`;
}
function rowNote(run, t, now) {
  if (t.status === "blocked" || t.status === "alert")
    return clean(t.note ?? "");
  const sent = run.tasks.get(t.id)?.dispatchedAt ?? null;
  return t.status === "working" && sent !== null ? duration(now - sent) : "";
}
function detail(run, id, now) {
  const info = run.tasks.get(id);
  const all = tasksOf(run);
  const t = all.find((x) => x.id === id);
  if (!info || !t)
    return [];
  const waits = info.deps.filter((d) => !all.some((x) => x.id === d && (x.status === "verified" || x.status === "abandoned")));
  const time = info.dispatchedAt === null ? null : info.closedAt !== null ? `took ${duration(info.closedAt - info.dispatchedAt)}` : `sent ${duration(now - info.dispatchedAt)} ago`;
  return [
    `${t.id} ${t.title}`,
    [t.status, t.profile, info.retries > 0 ? `${info.retries} retries` : null, time].filter(Boolean).join(" · "),
    t.status === "pending" && waits.length > 0 ? `waiting for ${waits.join(", ")}` : t.status === "blocked" || t.status === "alert" ? t.note : null
  ].filter((l) => Boolean(l)).map(clean);
}
// graph/core/viewer.ts
class Viewer {
  runs = [];
  id = null;
  run = null;
  error = null;
  selected = null;
  ready = false;
  picked = false;
  turn = 0;
  busy = false;
  last = "";
  async refresh(shell, cwds) {
    return this.busy ? false : this.read(shell, cwds);
  }
  async step(shell, cwds, by) {
    if (this.runs.length < 2)
      return false;
    this.id = this.runs[(this.runs.indexOf(this.id) + by + this.runs.length) % this.runs.length];
    this.picked = true;
    return this.read(shell, cwds);
  }
  select(id) {
    this.selected = id;
  }
  move(by) {
    const tasks = this.run === null ? [] : tasksOf(this.run);
    const at = tasks.findIndex((t) => t.id === this.selected);
    this.selected = tasks[Math.max(0, Math.min(tasks.length - 1, at + by))]?.id ?? null;
  }
  reset() {
    this.turn++;
    this.busy = false;
    Object.assign(this, { runs: [], id: null, run: null, error: null, selected: null, ready: false, picked: false, last: "" });
  }
  async read(shell, cwds) {
    const turn = ++this.turn;
    this.busy = true;
    try {
      for (const cwd of cwds) {
        let parts = await readParts(shell, cwd, this.id);
        if (turn !== this.turn)
          return false;
        const runs = runIds(parts);
        if (runs.length === 0)
          continue;
        const id = this.picked && this.id !== null && runs.includes(this.id) ? this.id : runs[0];
        if (id !== this.id || !parts.has(`runs/${id}/plan.json`)) {
          parts = await readParts(shell, cwd, id);
          if (turn !== this.turn)
            return false;
        }
        return this.show(runs, id, parts);
      }
      return this.show([], null, new Map);
    } catch (err) {
      if (turn !== this.turn)
        return false;
      const error = err instanceof Error ? err.message : String(err);
      const changed = !this.ready || error !== this.error;
      this.error = error;
      this.ready = true;
      this.last = "";
      return changed;
    } finally {
      if (turn === this.turn)
        this.busy = false;
    }
  }
  show(runs, id, parts) {
    const now = JSON.stringify([runs, id, ...parts]);
    if (this.ready && now === this.last)
      return false;
    const loaded = id === null ? null : parseRun(parts, id);
    const other = this.run?.view.id !== id;
    this.last = now;
    this.ready = true;
    this.runs = runs;
    this.id = id;
    this.error = loaded !== null && "error" in loaded ? loaded.error : null;
    this.run = loaded === null || "error" in loaded ? null : loaded;
    const tasks = this.run === null ? [] : tasksOf(this.run);
    if (other || !tasks.some((t) => t.id === this.selected)) {
      const first = (...s) => tasks.find((t) => s.includes(t.status));
      this.selected = (first("blocked", "alert") ?? first("working") ?? first("reported") ?? first("pending") ?? tasks[0])?.id ?? null;
    }
    return true;
  }
}
export {
  ICON,
  SCRIPT,
  Viewer,
  clean,
  detail,
  directDeps,
  duration,
  graphRows,
  laneText,
  parseParts,
  parseRun,
  readParts,
  rowNote,
  runIds,
  summary,
  tasksOf
};
