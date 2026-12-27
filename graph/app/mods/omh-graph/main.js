// The oh-my-herdr task graph in the Herdr app: draws what core.js reads and lays out.
// core.js is generated from graph/core/ of the oh-my-herdr repository.
import { View, div } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { agents, checking, exec, focused, notify, panes, run, spaces, theme, window } from "herdr";
import { Viewer, clean, detail, graphRows, rowNote, summary } from "./core.js";

const POLL_MS = 2000;
const COLUMN = 18, LINE = 2, NODE = 12;
const HEIGHT = { wave: 28, join: 14, task: 26 };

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

const colorOf = (status, t) => ({ pending: t.dim, working: t.working, blocked: t.blocked, alert: t.ansi1, reported: t.accent, verified: t.ansi2, abandoned: t.dim })[status];

function lane(cell, height, t) {
  const x = (COLUMN - LINE) / 2, y = (height - LINE) / 2;
  const line = () => div().absolute().bg(t.dim);
  const box = div().relative().flex_none().w(COLUMN).h(height);
  if (cell.left) box.child(line().left(0).top(y).w(COLUMN / 2 + LINE / 2).h(LINE));
  if (cell.right) box.child(line().left(x).top(y).w(COLUMN - x).h(LINE));
  // A gap in the line passing behind, so a crossing does not read as a connection.
  if (cell.crossing) box.child(div().absolute().left(x - 3).top(0).w(LINE + 6).h(height).bg(t.surface));
  if (cell.up) box.child(line().left(x).top(0).w(LINE).h(y + LINE));
  if (cell.down) box.child(line().left(x).top(y).w(LINE).h(height - y));
  return box;
}

function node(status, height, t) {
  const color = colorOf(status, t);
  const dot = div().absolute().left((COLUMN - NODE) / 2).top((height - NODE) / 2).size(NODE).rounded(NODE / 2).border(2).border_color(color);
  // Hollow: nothing to check yet. Filled: under way or finished.
  dot.bg(status === "pending" || status === "abandoned" ? t.surface : color);
  return status === "working" ? dot.loop("opacity", { from: 0.4, to: 1, period: 1600 }) : dot;
}

export default class OmhGraph extends View {
  init(_props, cx) {
    this.viewer = new Viewer();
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
    const root = v_flex().size_full().bg(t.surface).text_color(t.foreground).text_size(13);
    if (!v.run) {
      const text = v.error ?? (v.ready ? "No oh-my-herdr run with a plan in this space." : "Reading .omh…");
      return root.p(16).gap(10).child(div().text_color(t.muted).child(text)).when(v.runs.length > 1, e => e.child(this.switcher(t)));
    }
    const now = Date.now(), { view, tasks } = v.run;
    const rows = graphRows(view, new Map([...tasks].map(([id, x]) => [id, x.deps])));
    return root
      .child(v_flex().flex_none().px(14).py(10).gap(4).border_b(1).border_color(t.border)
        .child(div().font_semibold().truncate().child(clean(view.goal)))
        .child(h_flex().items_center().gap(8)
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(`${view.id} · ${summary(v.run)}`))
          .when(v.runs.length > 1, e => e.child(this.switcher(t))))
        .when(Boolean(v.error), e => e.child(div().truncate().text_size(12).text_color(t.blocked).child(clean(v.error)))))
      .child(v_flex().id("graph").flex_1().min_h(0).py(6).overflow_y_scroll().children(rows.map((r, i) => this.row(r, i, now, t))))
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

  row(r, i, now, t) {
    const height = HEIGHT[r.kind];
    const status = r.kind === "task" ? r.task.status : null;
    const lanes = h_flex().flex_none().children(r.cells.map(c => {
      const box = lane(c, height, t);
      return c.node ? box.child(node(status, height, t)) : box;
    }));
    const line = h_flex().flex_none().w_full().h(height).px(10).gap(8).items_center().child(lanes);
    if (r.kind === "join") return line;
    if (r.kind === "wave") {
      const current = r.wave.id === this.viewer.run.view.current;
      return line.text_size(12).text_color(current ? t.foreground : t.dim)
        .child(div().flex_none().font_semibold().child(`Wave ${r.wave.id}${r.wave.gatePassed ? " ✓" : ""}`))
        .child(current ? div().flex_1().min_w(0).truncate().child(clean(r.wave.gate)) : div().flex_1().h(1).bg(t.border));
    }
    const task = r.task, color = colorOf(status, t), note = rowNote(this.viewer.run, task, now);
    const plain = status === "verified" || status === "pending"; // the dot says enough
    // One click selects, a second click on the same task goes to its worker.
    return line.id(`task-${i}`).hover(s => s.bg(t.hover)).when(task.id === this.viewer.selected, e => e.bg(t.selected))
      .on_click((_e, cx) => {
        if (this.viewer.selected === task.id) this.open(task.id);
        else { this.viewer.select(task.id); cx.notify(); }
      })
      .child(div().flex_none().text_color(t.muted).child(task.id))
      .child(div().flex_1().min_w(0).truncate().text_color(status === "pending" || status === "abandoned" ? t.muted : t.foreground).child(clean(task.title)))
      .when(!plain, e => e.child(div().flex_none().max_w(200).truncate().text_size(12).text_color(color).child(note ? `${status} · ${note}` : status)));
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
