// The oh-my-herdr task graph in the Herdr app: draws what core.js reads and lays out.
// core.js is generated from graph/core/ of the oh-my-herdr repository.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, checking, exec, focused, notify, panes, run, settings, spaces, theme, window } from "herdr";
import { Viewer, clean, detail, layoutDag, lineKind, openGate, statusText, summary, tasksOf } from "./core.js";

const POLL_MS = 2000;
/** The graph's measures in px (graph/core/layout.ts, Size). */
const SIZE = { minNode: 120, maxNode: 200, nodeHeight: 68, gap: 14, lane: 14, port: 18, before: 14, track: 10, after: 20 };
const GUTTER = 32, PAD = 12, LINE = 2, DOT = 8;

/** Where the shown space is now: its terminals' live folders, the shown tab's first. Its own folder comes
 *  last: that is only where new terminals start, often ~. Null while the app knows no space. */
function place() {
  const space = spaces().find(s => s.active);
  if (!space) return null;
  const tabs = [...space.tabs].sort((a, b) => Number(b.active) - Number(a.active)).map(x => x.id);
  const inSpace = panes().filter(p => tabs.includes(p.tab) && p.cwd);
  const cwds = tabs.flatMap(id => inSpace.filter(p => p.tab === id).map(p => p.cwd));
  const pane = focused()?.pane;
  return { on: space.machine, space: space.id, focused: inSpace.find(p => p.pane === pane)?.cwd ?? null, cwds: [...cwds, space.folder].filter(Boolean) };
}

const shellOn = on => async (script, args) => {
  const r = await exec("sh", ["-c", script, "sh", ...args], { on, timeout: 20000 });
  if (r.code !== 0) throw new Error(clean(r.stderr) || `reading .omh failed (${r.code})`);
  return r.stdout;
};

const colorOf = (status, t) => ({ pending: t.muted, working: t.working, blocked: t.blocked, alert: t.ansi1, reported: t.accent, verified: t.done, abandoned: t.dim })[status];

const box = (x, y, w, h) => div().absolute().left(x).top(y).w(w).h(h);

function line(l, color) {
  return l.y1 === l.y2
    ? box(l.x1 - LINE / 2, l.y1 - LINE / 2, l.x2 - l.x1 + LINE, LINE).bg(color)
    : box(l.x1 - LINE / 2, l.y1, LINE, l.y2 - l.y1).bg(color);
}

/** A small triangle ending at (x, y). */
const arrow = (x, y, color) => [5, 4, 3, 2, 1].map((half, i) => box(x - half, y - 6 + i, half * 2, 1).bg(color));

export default class OmhGraph extends View {
  init(_props, cx) {
    this.viewer = new Viewer();
    this.width = 420; // until the first layout says
    this.at = null;
    this.cwd = null; // of the terminal last focused in this space: clicking the graph takes the focus away
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(POLL_MS, cx => { if (window()?.visible !== false) this.refresh(cx); });
  }

  /** The current place; another space or machine starts over. */
  here() {
    const at = place();
    if (!at) return null;
    const key = JSON.stringify([at.on, at.space]);
    if (this.at !== key) { this.at = key; this.cwd = null; this.viewer.reset(); }
    this.cwd = at.focused ?? this.cwd;
    return { on: at.on, cwds: [...new Set([this.cwd, ...at.cwds].filter(Boolean))] };
  }

  refresh(cx) {
    const at = this.here();
    if (!at) return; // keep the last picture
    const { on, cwds } = at;
    cx.spawn(async cx => {
      const changed = await this.viewer.refresh(shellOn(on), cwds);
      const minute = Math.floor(Date.now() / 60000); // running times are shown in minutes
      if (!changed && minute === this.minute) return;
      this.minute = minute;
      cx.notify();
    });
  }

  step(by, cx) {
    const at = this.here();
    if (!at) return;
    const { on, cwds } = at;
    cx.spawn(async cx => { if (await this.viewer.step(shellOn(on), cwds, by)) cx.notify(); });
  }

  /** Go to the terminal of the worker that holds the task. */
  open(id) {
    const pane = this.viewer.run?.tasks.get(id)?.pane;
    if (!pane?.startsWith("hc:")) {
      notify({ title: `${id}: ${pane ? "its worker is not in an hc terminal" : "no worker is holding this task"}`, level: "info" });
      return;
    }
    const on = place()?.on;
    const terminal = on ? `${on}/${pane.slice(3)}` : pane.slice(3);
    // A worker without a pane here is shown in a peek over the tab.
    run(agents().some(a => a.address === terminal) ? "agent.focus" : "terminal.peek", { terminal });
  }

  render() {
    const t = theme(), v = this.viewer;
    const root = v_flex().id("root").on_size_change((size, cx) => {
      const width = Math.floor(size.width / (settings()?.zoom || 1));
      if (width === this.width) return;
      this.width = width;
      cx.notify();
    }).size_full().bg(t.surface).text_color(t.foreground).text_size(13);
    if (!v.run) {
      const text = v.error ?? (v.ready ? "No oh-my-herdr run with a plan in this space." : "Reading .omh…");
      return root.p(16).gap(10).child(div().text_color(t.muted).child(text)).when(v.runs.length > 1, e => e.child(this.switcher(t)));
    }
    const now = Date.now(), { view } = v.run, gate = openGate(v.run);
    return root
      .child(v_flex().flex_none().px(14).py(10).gap(4).border_b(1).border_color(t.border)
        .child(div().font_semibold().truncate().child(clean(view.goal)))
        .child(h_flex().items_center().gap(8)
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(`${view.id} · ${summary(v.run)}`))
          .when(v.runs.length > 1, e => e.child(this.switcher(t))))
        .when(gate !== null, e => e.child(div().text_size(12).text_color(t.blocked).child(gate)))
        .when(Boolean(v.error), e => e.child(div().truncate().text_size(12).text_color(t.blocked).child(clean(v.error)))))
      .child(div().id("graph").flex_1().min_h(0).overflow_scroll().child(this.graph(now, t)))
      .when(v.selected !== null, e => e.child(this.detail(now, t)));
  }

  switcher(t) {
    const v = this.viewer;
    const arrow = (id, text, by) => div().id(id).px(6).rounded(4).text_color(t.muted).hover(s => s.bg(t.hover)).on_click((_e, cx) => this.step(by, cx)).child(text);
    return h_flex().flex_none().items_center().gap(2).text_size(12)
      .child(arrow("previous-run", "‹", -1))
      .child(div().text_color(t.muted).child(`${v.runs.indexOf(v.id) + 1}/${v.runs.length}`))
      .child(arrow("next-run", "›", 1));
  }

  graph(now, t) {
    const { run, selected } = this.viewer, { view, tasks } = run;
    const dag = layoutDag(view, new Map([...tasks].map(([id, x]) => [id, x.deps])), { ...SIZE, width: this.width - GUTTER - 2 * PAD });
    const color = { plain: t.dim, running: t.working, selected: t.foreground };
    const kinds = Object.keys(color);
    // What stands out is drawn last, over the plain lines it shares pieces with.
    const lines = dag.lines.map(l => ({ ...l, kind: lineKind(run, l, selected) })).sort((a, b) => kinds.indexOf(a.kind) - kinds.indexOf(b.kind));
    const across = lines.filter(l => l.y1 === l.y2), down = lines.filter(l => l.y1 !== l.y2);
    const kindInto = a => down.filter(l => l.x1 === a.x && l.y2 === a.y).pop()?.kind ?? "plain";
    const byId = new Map(tasksOf(run).map(x => [x.id, x]));
    const canvas = div().absolute().left(PAD + GUTTER).top(PAD).w(dag.width).h(dag.height)
      .children(across.map(l => line(l, color[l.kind])))
      // A gap where a line only passes another, so that it does not read as a connection.
      .children(dag.crossings.map(c => box(c.x - 4, c.y - 2, 8, 4).bg(t.surface)))
      .children(down.map(l => line(l, color[l.kind])))
      .children(dag.arrows.flatMap(a => arrow(a.x, a.y, color[kindInto(a)])))
      .children(dag.nodes.map((n, i) => this.node(n, i, byId.get(n.id), now, t)));
    return div().relative().flex_none().w(dag.width + GUTTER + 2 * PAD).h(dag.height + 2 * PAD)
      .children(dag.waves.map(w => {
        const wave = view.waves.find(x => x.id === w.id);
        return box(PAD, PAD + w.y + 8, GUTTER, 34).text_size(12).text_color(w.id === view.current ? t.foreground : t.dim)
          .child(div().font_semibold().child(`W${w.id}`)).child(div().child(wave.gatePassed ? "✓" : ""));
      }))
      .child(canvas);
  }

  node(n, i, task, now, t) {
    const color = colorOf(task.status, t), picked = task.id === this.viewer.selected;
    const quiet = task.status === "pending" || task.status === "abandoned";
    const dot = div().flex_none().size(DOT).rounded(DOT / 2).border(1).border_color(color).bg(quiet ? t.raised : color);
    // One click selects, a second click on the same task goes to its worker.
    return v_flex().id(`task-${i}`).absolute().left(n.x).top(n.y).w(n.w).h(n.h).px(picked ? 9 : 10).py(picked ? 6 : 7).gap(3).overflow_hidden()
      .rounded(8).border(picked ? 2 : 1).border_color(picked ? t.foreground : quiet ? t.border : color).bg(picked ? t.selected : t.raised).hover(s => s.bg(t.hover))
      .on_click((_e, cx) => {
        if (picked) this.open(task.id);
        else { this.viewer.select(task.id); cx.notify(); }
      })
      .child(div().truncate().text_size(12).font_semibold().text_color(quiet ? t.muted : t.foreground).child(task.id))
      .child(div().truncate().text_size(11).text_color(t.muted).child(clean(task.title)))
      .child(h_flex().items_center().gap(5).text_size(11).text_color(color)
        .child(task.status === "working" ? dot.loop("opacity", { from: 0.4, to: 1, period: 1600 }) : dot)
        .child(div().flex_1().min_w(0).truncate().child(statusText(this.viewer.run, task, now))));
  }

  detail(now, t) {
    const v = this.viewer, id = v.selected;
    const [title, ...lines] = detail(v.run, id, now);
    return v_flex().flex_none().px(14).py(10).gap(4).border_t(1).border_color(t.border).text_size(12).text_color(t.muted)
      .child(h_flex().items_center().gap(8)
        .child(div().flex_1().min_w(0).truncate().text_size(13).font_semibold().text_color(t.foreground).child(title ?? ""))
        .when(Boolean(v.run.tasks.get(id)?.pane), e => e.child(div().id("go").flex_none().px(8).py(2).rounded(4).border(1).border_color(t.border)
          .hover(s => s.bg(t.hover)).on_click(() => this.open(id)).child("Go to worker"))))
      .children(lines.map(l => div().child(l)));
  }
}
