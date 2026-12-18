/**
 * Activity feed, decisions and board deltas (run: npx tsx scratch/test-activity.ts).
 *
 * Pure logic on a fake clock: no board, no network, no real board file. The
 * rule that matters most is checked first — a countdown never runs unless the
 * agent said the choice is reversible and named a default, it stops when the
 * user holds it, and it pauses while the board cannot be seen.
 */
import { ActivityLog, LIMITS, clip, decisionWire } from "../src/lib/activity.ts";
import { BoardRevisions, pictureSubject, type BoardView } from "../src/lib/boardDelta.ts";
import { demoBoard } from "./fixtures/board.ts";

let failures = 0;
function check(name: string, cond: boolean, extra = "") {
  if (!cond) failures++;
  console.log(`${cond ? "✅" : "❌"} ${name}${extra ? " — " + extra : ""}`);
}
function throws(fn: () => unknown, re: RegExp): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    return re.test(String((e as Error).message));
  }
}

let t = 1_000_000;
const clock = () => t;

/* ── decisions: authority ── */
{
  const log = new ActivityLog(clock);
  const noRev = log.ask({ question: "Delete the old board?", options: ["yes", "no"], default: "yes", timeout_s: 10 });
  check("countdown refused without reversible", noRev.timeoutMs === null && noRev.deadline === null && /reversible/.test(noRev.note ?? ""));
  const noDef = log.ask({ question: "Timeline or pillars?", options: ["timeline", "pillars"], reversible: true, timeout_s: 10 });
  check("countdown refused without a default", noDef.timeoutMs === null && /default/.test(noDef.note ?? ""));
  t += 10 * 60_000;
  log.tick();
  check("an untimed decision never closes on its own", noRev.state === "open" && noDef.state === "open");
  check("a third open decision is allowed, a fourth is not", (() => {
    log.ask({ question: "c", options: ["a", "b"] });
    return throws(() => log.ask({ question: "d", options: ["a", "b"] }), /already waiting/);
  })());
}

/* ── decisions: countdown, hold, answer ── */
{
  t = 2_000_000;
  const log = new ActivityLog(clock);
  const d = log.ask({ question: "Timeline or pillars?", options: ["timeline", "pillars"], default: "timeline", reversible: true, timeout_s: 30 });
  check("reversible + default: countdown runs", d.timeoutMs === 30_000 && d.deadline === t + 30_000);
  t += 29_000;
  log.tick();
  check("still open 1 s before the end", d.state === "open" && log.left(d) === 1000);
  t += 1000;
  const closed = log.tick();
  check("runs out to the default, by the timer", closed.length === 1 && d.state === "timeout" && d.choice === "timeline" && d.by === "timer");
  check("late click changes nothing", log.answer(d.id, "pillars").choice === "timeline");
  const last = log.tail(1)[0];
  check("feed says it was a default", last.kind === "answer" && /default/.test(last.text) && last.ui?.key === "timeout");

  const h = log.ask({ question: "Six phases or four?", options: ["six", "four"], default: "four", reversible: true, timeout_s: 10 });
  log.hold(h.id);
  t += 60_000;
  log.tick();
  check("held: never runs out", h.state === "held" && h.deadline === null);
  log.answer(h.id, "six");
  check("held: user answers", h.state === "chosen" && h.choice === "six" && h.by === "user");
  check("answer must be an option", throws(() => log.answer(log.ask({ question: "x", options: ["a", "b"] }).id, "c"), /not one of the options/));
}

/* ── decisions: off screen ── */
{
  t = 3_000_000;
  const log = new ActivityLog(clock);
  const d = log.ask({ question: "q", options: ["a", "b"], default: "a", reversible: true, timeout_s: 20 });
  t += 5000;
  log.setVisible(false);
  t += 10 * 60_000;
  log.tick();
  check("paused while hidden", d.state === "open" && log.left(d) === 15_000);
  const asked = log.ask({ question: "asked while hidden", options: ["a", "b"], default: "b", reversible: true, timeout_s: 5 });
  check("asked while hidden: waits paused", asked.deadline === null && asked.remaining === 5000);
  log.setVisible(true);
  t += 14_999;
  log.tick();
  check("resumes with what was left", d.state === "open");
  t += 1;
  log.tick();
  check("then runs out", d.state === "timeout" && asked.state === "timeout");
}

/* ── decisions: input bounds ── */
{
  const log = new ActivityLog(clock);
  check("needs a question", throws(() => log.ask({ options: ["a", "b"] }), /question/));
  check("needs 2-5 different options", throws(() => log.ask({ question: "q", options: ["a", "a"] }), /2 to 5/));
  check("too many options", throws(() => log.ask({ question: "q", options: ["a", "b", "c", "d", "e", "f"] }), /2 to 5/));
  check("default must be an option", throws(() => log.ask({ question: "q", options: ["a", "b"], default: "z" }), /not one of the options/));
  const big = log.ask({ question: "q", options: ["a", "b"], default: "a", reversible: true, timeout_s: 9999 });
  check("countdown clamped to 120 s", big.timeoutMs === LIMITS.maxTimer * 1000);
  const small = log.ask({ question: "q", options: ["a", "b"], default: "a", reversible: true, timeout_s: 1 });
  check("countdown clamped to 5 s", small.timeoutMs === LIMITS.minTimer * 1000);
  const wire = decisionWire(log, small);
  check("wire: left_s, no clocks", wire.left_s === 5 && !("deadline" in wire) && !("opened" in wire));
  log.withdraw(big.id);
  check("withdraw closes, by agent", big.state === "withdrawn" && big.by === "agent");
}

/* ── feed: bounded, cursor ── */
{
  const log = new ActivityLog(clock, 0);
  for (let i = 0; i < 260; i++) log.push("say", `step ${i}`);
  check("feed keeps at most 200 events", log.tail(1000).length === LIMITS.events);
  const p = log.since(0, 20);
  check("far behind: newest 20, rest counted as skipped", p.events.length === 20 && p.events[19].text === "step 259" && p.skipped === 240, `skipped ${p.skipped}`);
  const q = log.since(p.seq, 20);
  check("up to date: nothing new", q.events.length === 0 && q.skipped === 0 && q.seq === 260);
  log.push("say", "x".repeat(500));
  check("text clipped to 160", log.tail(1)[0].text.length === LIMITS.text && log.tail(1)[0].text.endsWith("…"));
  check("clip collapses whitespace", clip("  a \n\t b  ", 10) === "a b");
  log.push("call", "render masterplan", { method: "render_masterplan" });
  check("inflight counts calls", log.inflight === 1);
  log.push("done", "render masterplan: 10 elements", { method: "render_masterplan", ms: 1234.4 });
  check("done ends it, ms rounded", log.inflight === 0 && log.tail(1)[0].ms === 1234);
}

/* ── feed: waiting ── */
{
  const log = new ActivityLog();
  const start = Date.now();
  const s0 = log.seq;
  const p = log.waitFor(() => log.seq > s0, 2000);
  setTimeout(() => log.push("say", "hello"), 50);
  await p;
  const waited = Date.now() - start;
  check("waitFor wakes on news", waited < 1000, `${waited} ms`);
  const s2 = Date.now();
  await log.waitFor(() => false, 120);
  check("waitFor gives up on time", Date.now() - s2 >= 110);
  const d = log.ask({ question: "q", options: ["a", "b"], default: "b", reversible: true, timeout_s: 5 });
  // a real 5 s timer is too slow for a test: wind its deadline in.
  d.deadline = Date.now() + 150;
  await log.waitFor(() => d.state === "timeout", 2000);
  check("waitFor closes a countdown with no window ticking it", d.state === "timeout" && d.choice === "b");
}

/* ── board delta ── */
{
  const revs = new BoardRevisions(3, 0);
  const b0 = demoBoard();
  const full = revs.read(b0) as BoardView & { rev: number };
  check("first read: whole board with rev", full.rev === 1 && full.nodes.length === b0.nodes.length);
  const same = revs.read(demoBoard(), 1);
  check("same board: unchanged, same rev", "unchanged" in same && same.unchanged === true && same.rev === 1);
  const scrolled = demoBoard();
  scrolled.viewport = { x: 999, y: 999, width: 100, height: 100 };
  const sc = revs.read(scrolled, 1);
  check("scrolling is not a change", "unchanged" in sc && sc.rev === 1 && sc.viewport.x === 999);

  const b1 = demoBoard();
  b1.nodes[0] = { ...b1.nodes[0], text: "Renamed" };
  b1.nodes.pop();
  b1.nodes.push({ id: "new-1", type: "rectangle", text: "Fresh", x: 10, y: 20, w: 100, h: 60 });
  b1.edges.push({ from: "new-1", to: b1.nodes[0].id, label: "feeds" });
  b1.intent = "A new intent";
  b1.proposed = 4;
  const d1 = revs.read(b1, 1);
  check(
    "delta: added / changed / removed",
    "nodes" in d1 && d1.nodes?.added?.[0].id === "new-1" && d1.nodes?.changed?.[0].text === "Renamed" && d1.nodes?.removed?.length === 1,
  );
  check("delta: edges and meta", "edges" in d1 && d1.edges?.added?.length === 1 && (d1 as { set?: Record<string, unknown> }).set?.intent === "A new intent");
  const removedEdgeLabel = (() => {
    const b2 = demoBoard();
    const e = b2.edges.find((x) => x.label);
    b2.edges = b2.edges.filter((x) => x !== e);
    const r = new BoardRevisions(8, 0);
    r.read(demoBoard());
    const d = r.read(b2, 1);
    return "edges" in d && d.edges?.removed?.[0].label === e?.label;
  })();
  check("delta: a removed arrow keeps its label", removedEdgeLabel);
  check("delta is much smaller", JSON.stringify(d1).length * 4 < JSON.stringify(full).length, `${JSON.stringify(d1).length} vs ${JSON.stringify(full).length} bytes`);

  // revisions 2,3,4 push rev 1 out (keep = 3)
  for (let i = 0; i < 3; i++) {
    const b = demoBoard();
    b.intent = `intent ${i}`;
    revs.read(b);
  }
  const stale = revs.read(demoBoard(), 1) as BoardView & { rev: number };
  check("a forgotten rev gets the whole board", Array.isArray(stale.nodes) && stale.nodes.length === b0.nodes.length && !("since" in stale));
  const other = demoBoard();
  other.folder = "/elsewhere";
  const latest = revs.read(demoBoard());
  const moved = revs.read(other, latest.rev);
  check("another folder gets the whole board", !("since" in moved) && (moved as BoardView).folder === "/elsewhere");
}

/* ── after a reload or restart ── */
{
  // the old run: an agent holds a cursor, a revision and a decision id
  const old = new ActivityLog(clock, 1_000);
  for (let i = 0; i < 40; i++) old.push("say", `old ${i}`);
  const oldCursor = old.seq;
  const oldDecision = old.ask({ question: "q", options: ["a", "b"] }).id;
  const oldRevs = new BoardRevisions(8, 1_000);
  const oldRev = (oldRevs.read(demoBoard()) as { rev: number }).rev;

  // the new run starts later and has seen a few events and reads already
  const fresh = new ActivityLog(clock, 50_000);
  for (let i = 0; i < 5; i++) fresh.push("say", `new ${i}`);
  const page = fresh.since(oldCursor, 20);
  check("restart: an old cursor gets every new event, flagged reset", page.reset === true && page.events.length === 5 && page.events[0].text === "new 0", `${page.events.length} events`);
  const ahead = fresh.since(fresh.seq + 1000, 20);
  check("a cursor ahead of the feed: reset, everything", ahead.reset === true && ahead.events.length === 5);
  check("a current cursor: no reset", fresh.since(fresh.seq, 20).reset === undefined);
  check("since 0: everything, no reset", fresh.since(0, 20).events.length === 5 && fresh.since(0, 20).reset === undefined);
  const newDecision = fresh.ask({ question: "q", options: ["a", "b"] }).id;
  check("restart: decision ids differ between runs", newDecision !== oldDecision && fresh.get(oldDecision) === undefined, `${oldDecision} vs ${newDecision}`);

  const newRevs = new BoardRevisions(8, 50_000);
  const changed = demoBoard();
  changed.nodes[0] = { ...changed.nodes[0], text: "changed after restart" };
  newRevs.read(demoBoard());
  newRevs.read(changed);
  const r = newRevs.read(changed, oldRev) as { nodes: unknown[]; since?: number };
  check("restart: an old rev gets the whole board, never a wrong delta", !("since" in r) && r.nodes.length === changed.nodes.length);
}

/* ── picture from written text ── */
{
  const nodes = demoBoard().nodes;
  check("label wins", pictureSubject("  a red  bicycle ", nodes[0].id, nodes) === "a red bicycle");
  check("no label: the node's text", pictureSubject("", nodes[1].id, nodes) === nodes[1].text);
  check("no label, no node: says what to pass", throws(() => pictureSubject("", undefined, nodes), /needs a label/));
  check("unknown node", throws(() => pictureSubject("", "nope", nodes), /no node "nope"/));
  check("empty node text", throws(() => pictureSubject("", "x", [{ id: "x", type: "rectangle", text: "  ", x: 0, y: 0, w: 1, h: 1 }]), /no text/));
  const long = pictureSubject("", "l", [{ id: "l", type: "text", text: "word ".repeat(100), x: 0, y: 0, w: 1, h: 1 }]);
  check("long text clipped to 200", long.length === 200 && long.endsWith("…"));
}

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
