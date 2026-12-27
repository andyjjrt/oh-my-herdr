// GENERATED FILE - do not edit; bundled from /graph/core by bun scripts/sync.ts (sources e1287c0ce976d669)
// graph/core/layout.ts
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
function layoutDag(run, deps, size) {
  const order = run.waves.flatMap((w) => w.tasks.map((t) => t.id));
  const needs = directDeps(order, deps);
  const rows = arrange(run.waves.map((w) => w.tasks.map((t) => t.id)), needs);
  const width = place(rows, size);
  const out = { width, height: 0, waves: [], nodes: [], lines: [], arrows: [], crossings: [] };
  let y = 0;
  rows.forEach((row, r) => {
    out.waves.push({ id: run.waves[r].id, y });
    for (const i of row) {
      if (i.box)
        out.nodes.push({ id: i.task, x: i.x, y, w: i.w, h: size.nodeHeight });
      else
        out.lines.push({ x1: centre(i), y1: y, x2: centre(i), y2: y + size.nodeHeight, edges: i.ends.map((e) => [i.task, e]) });
    }
    y += size.nodeHeight;
    out.height = y;
    if (r < rows.length - 1)
      y = connect(row, y, size, out);
  });
  return out;
}
function arrange(waves, needs) {
  const waveOf = new Map(waves.flatMap((ids, r) => ids.map((id) => [id, r])));
  const item = (task, box, ends) => ({ task, box, ends, up: [], down: [], w: 0, x: 0 });
  const rows = waves.map((ids) => ids.map((id) => item(id, true, [id])));
  const boxes = new Map(rows.flat().map((i) => [i.task, i]));
  const link = (a, b) => (a.down.push(b), b.up.push(a));
  for (const [from, r] of waveOf) {
    let ends = [...needs].filter(([, list]) => list.includes(from)).map(([id]) => id);
    let at = boxes.get(from);
    for (let next = r + 1;ends.length > 0; next++) {
      for (const id of ends)
        if (waveOf.get(id) === next)
          link(at, boxes.get(id));
      ends = ends.filter((id) => waveOf.get(id) > next);
      if (ends.length === 0)
        break;
      const lane = item(from, false, ends);
      rows[next].push(lane);
      link(at, lane);
      at = lane;
    }
  }
  let best = rows.map((r) => [...r]);
  let fewest = crossings(best);
  let tryRows = best;
  for (let n = 0;n < 8 && fewest > 0; n++) {
    const down = n % 2 === 0;
    tryRows = tryRows.map((r) => [...r]);
    const at = new Map(tryRows.flatMap((r) => r.map((x, i) => [x, i])));
    for (const row of down ? tryRows : [...tryRows].reverse()) {
      const key = new Map(row.map((x, i) => [x, mean((down ? x.up : x.down).map((o) => at.get(o))) ?? i]));
      row.sort((a, b) => key.get(a) - key.get(b));
      row.forEach((x, i) => at.set(x, i));
    }
    const found = crossings(tryRows);
    if (found < fewest)
      [best, fewest] = [tryRows, found];
  }
  return best;
}
var mean = (n) => n.length === 0 ? null : n.reduce((a, b) => a + b, 0) / n.length;
function crossings(rows) {
  let n = 0;
  for (const row of rows) {
    const links = row.flatMap((a, i) => a.down.map((b) => [i, rows.find((r) => r.includes(b)).indexOf(b)]));
    links.forEach(([a, b], i) => links.slice(i + 1).forEach(([c, d]) => n += (a - c) * (b - d) < 0 ? 1 : 0));
  }
  return n;
}
var centre = (i) => Math.floor(i.x + i.w / 2);
function place(rows, size) {
  let node = size.maxNode;
  for (const row of rows) {
    const boxes = row.filter((i) => i.box).length;
    const rest = (row.length - boxes) * size.lane + (row.length - 1) * size.gap;
    if (boxes > 0)
      node = Math.min(node, Math.floor((size.width - rest) / boxes));
  }
  node = Math.max(size.minNode, node);
  const span = (row) => row.reduce((n, i) => n + i.w + size.gap, -size.gap);
  for (const i of rows.flat())
    i.w = i.box ? node : size.lane;
  const width = Math.max(size.width, ...rows.map(span));
  const put = (row, want) => {
    const free = Math.max(0, width - span(row));
    const blocks = [];
    let offset = 0;
    for (const i of row) {
      blocks.push({ sum: (want(i) ?? i.x + i.w / 2) - i.w / 2 - offset, n: 1 });
      while (blocks.length > 1 && blocks.at(-2).sum / blocks.at(-2).n >= blocks.at(-1).sum / blocks.at(-1).n) {
        const b = blocks.pop();
        blocks.at(-1).sum += b.sum;
        blocks.at(-1).n += b.n;
      }
      offset += i.w + size.gap;
    }
    const shift = blocks.flatMap((b) => Array(b.n).fill(Math.min(free, Math.max(0, b.sum / b.n))));
    offset = 0;
    row.forEach((i, k) => {
      i.x = shift[k] + offset;
      offset += i.w + size.gap;
    });
  };
  for (const row of rows)
    put(row, () => width / 2);
  const mid = (i) => i.x + i.w / 2;
  for (let n = 0;n < 60; n++)
    for (const row of n % 2 === 0 ? rows : [...rows].reverse())
      put(row, (i) => mean([...i.up, ...i.down].map(mid)));
  for (const i of rows.flat())
    i.x = Math.round(i.x);
  return width;
}
function connect(row, top, size, out) {
  const groups = [];
  for (const i of row) {
    if (i.down.length === 0)
      continue;
    const same = groups.find((g) => g.to.length === i.down.length && g.to.every((t) => i.down.includes(t.item)));
    if (same)
      same.from.push(i);
    else
      groups.push({ from: [i], to: i.down.map((item) => ({ item, x: centre(item) })), level: 0 });
  }
  const from = (g) => g.from.map(centre);
  for (const item of new Set(groups.flatMap((g) => g.to.map((t) => t.item)))) {
    const into = groups.filter((g) => g.to.some((t) => t.item === item)).sort((a, b) => mean(from(a)) - mean(from(b)));
    const straight = into.findIndex((g) => g.from.length === 1 && centre(g.from[0]) === centre(item));
    const middle = straight >= 0 ? straight : (into.length - 1) / 2;
    const step = Math.min(size.port, Math.floor((item.w - 2) / (into.length + 1)));
    into.forEach((g, i) => g.to.find((t) => t.item === item).x += Math.round((i - middle) * step));
  }
  const xs = (g) => [...from(g), ...g.to.map((t) => t.x)];
  const isStraight = (g) => new Set(xs(g)).size === 1;
  const overlap = (a, b) => Math.min(...xs(a)) <= Math.max(...xs(b)) && Math.min(...xs(b)) <= Math.max(...xs(a));
  const above = (a, b) => a !== b && from(a).some((x) => b.to.some((t) => t.x === x));
  const bent = groups.filter((g) => !isStraight(g)).sort((a, b) => Math.min(...xs(a)) - Math.min(...xs(b)));
  const placed = [];
  while (placed.length < bent.length) {
    const left = bent.filter((g) => !placed.includes(g));
    const g = left.find((x) => !left.some((o) => above(o, x))) ?? left[0];
    for (const o of left)
      if (above(o, g)) {
        for (const t of g.to)
          if (from(o).includes(t.x))
            t.x += Math.max(1, Math.round(size.port / 2));
      }
    g.level = placed.filter((p) => above(p, g)).reduce((n, p) => Math.max(n, p.level + 1), 0);
    while (placed.some((p) => p.level === g.level && overlap(p, g)))
      g.level++;
    placed.push(g);
  }
  const end = top + size.before + Math.max(0, ...bent.map((g) => g.level)) * size.track + size.after;
  const lines = [];
  for (const g of groups) {
    const y = isStraight(g) ? end : top + size.before + g.level * size.track;
    const edges = (sources, targets) => sources.flatMap((s) => targets.flatMap((t) => t.item.ends.filter((e) => s.ends.includes(e) || s.box).map((e) => [s.task, e])));
    const add = (x1, y1, x2, y2, e) => lines.push({ x1, y1, x2, y2, edges: e, group: g });
    for (const s of g.from)
      add(centre(s), top, centre(s), y, edges([s], g.to));
    if (!isStraight(g)) {
      for (const t of g.to)
        add(t.x, y, t.x, end, edges(g.from, [t]));
      const stops = [...new Set(xs(g))].sort((a, b) => a - b);
      stops.slice(1).forEach((x, i) => {
        const x0 = stops[i];
        const over = (a, b) => Math.min(a, b) <= x0 && Math.max(a, b) >= x;
        add(x0, y, x, y, g.from.flatMap((s) => edges([s], g.to.filter((t) => over(centre(s), t.x)))));
      });
    }
    for (const t of g.to)
      if (t.item.box)
        out.arrows.push({ x: t.x, y: end, to: t.item.task });
  }
  for (const h of lines) {
    if (h.y1 !== h.y2)
      continue;
    for (const v of lines)
      if (v.x1 === v.x2 && v.group !== h.group && v.x1 > h.x1 && v.x1 < h.x2 && v.y1 < h.y1 && v.y2 > h.y1)
        out.crossings.push({ x: v.x1, y: h.y1 });
  }
  out.lines.push(...lines.map(({ group: _, ...l }) => l));
  return end;
}
function nextNode(dag, id, to) {
  const at = dag.nodes.find((n) => n.id === id);
  if (!at)
    return dag.nodes[0]?.id ?? null;
  const side = to === "left" || to === "right";
  const sign = to === "left" || to === "up" ? -1 : 1;
  const dx = (n) => n.x + n.w / 2 - at.x - at.w / 2;
  const there = dag.nodes.filter((n) => side ? n.y === at.y && dx(n) * sign > 0 : (n.y - at.y) * sign > 0);
  there.sort((a, b) => Math.abs(a.y - at.y) - Math.abs(b.y - at.y) || Math.abs(dx(a)) - Math.abs(dx(b)));
  return there[0]?.id ?? at.id;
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
for d in runs/*; do
  if [ -e "$d/finished.json" ] || [ -e "$d/closed.json" ]; then continue; fi
  for f in "$d/plan.json" "$d/gates.json"; do [ -s "$f" ] && set -- "$@" "$f"; done
done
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
  const passed = (id) => {
    const waves = json(parts, `runs/${id}/plan.json`)?.waves;
    const gates = json(parts, `runs/${id}/gates.json`)?.passed;
    return Array.isArray(waves) && Array.isArray(gates) && waves.length > 0 && waves.every((w) => gates.includes(w?.id));
  };
  const rank = (ended, id) => ended || passed(id) ? 2 : json(parts, `runs/${id}/lead.json`)?.root === root ? 0 : 1;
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
var LABEL = { pending: "idle", working: "running", blocked: "blocked", alert: "alert", reported: "reported", verified: "done", abandoned: "abandoned" };
var tasksOf = (run) => run.view.waves.flatMap((w) => w.tasks);
function summary(run) {
  const all = tasksOf(run);
  const closed = all.filter((t) => t.status === "verified" || t.status === "abandoned").length;
  return `${closed}/${all.length} closed`;
}
function openGate(run) {
  const wave = run.view.waves.find((w) => w.id === run.view.current);
  const done = wave?.tasks.every((t) => t.status === "verified" || t.status === "abandoned");
  return wave && done ? `waiting for gate ${wave.id}: ${clean(wave.gate)}` : null;
}
function lineKind(run, line, selected) {
  if (line.edges.some((e) => selected !== null && e.includes(selected)))
    return "selected";
  const running = new Set(tasksOf(run).filter((t) => t.status === "working").map((t) => t.id));
  return line.edges.some(([, to]) => running.has(to)) ? "running" : "plain";
}
function statusText(run, t, now) {
  const note = rowNote(run, t, now);
  return note ? `${LABEL[t.status]} · ${note}` : LABEL[t.status];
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
    [LABEL[t.status], t.profile, info.retries > 0 ? `${info.retries} retries` : null, time].filter(Boolean).join(" · "),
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
  LABEL,
  SCRIPT,
  Viewer,
  clean,
  detail,
  directDeps,
  duration,
  layoutDag,
  lineKind,
  nextNode,
  openGate,
  parseParts,
  parseRun,
  readParts,
  runIds,
  statusText,
  summary,
  tasksOf
};
