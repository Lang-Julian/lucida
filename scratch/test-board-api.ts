/**
 * The board API's dispatch, without a window (run: npx tsx scratch/test-board-api.ts).
 *
 * The real `dispatch` from src/lib/boardApi.ts against a fake board: the
 * feed answers while the folder is still opening, board calls wait for it,
 * the feed keeps calls in the order they happened, and a picture asked for
 * without a label draws the node's text — through a stub that records the
 * subject and sends nothing anywhere.
 */
(globalThis as any).window = globalThis;
(globalThis as any).requestAnimationFrame = (cb: () => void) => setTimeout(cb, 16);

const { dispatch } = await import("../src/lib/boardApi.ts");
const { activity } = await import("../src/lib/activity.ts");
const { demoBoard } = await import("./fixtures/board.ts");
type Ctx = import("../src/lib/boardApi.ts").BoardContext;

let failures = 0;
function check(name: string, cond: boolean, extra = "") {
  if (!cond) failures++;
  console.log(`${cond ? "✅" : "❌"} ${name}${extra ? " — " + extra : ""}`);
}

const fixture = demoBoard();
const pictures: string[] = [];
let added = 0;
const handle = {
  agentBoard: () => ({ nodes: fixture.nodes, edges: fixture.edges, images: fixture.images, proposed: 0, viewport: fixture.viewport }),
  agentAddNodes: (nodes: unknown[]) => {
    added++;
    return { count: nodes.length };
  },
  agentAddImage: async (label: string) => {
    pictures.push(label); // the stub provider
    return { count: 1 };
  },
  agentDiscard: () => 0,
};
const ctx: Ctx = {
  ready: false,
  handle: handle as unknown as Ctx["handle"],
  project: { path: "/tmp/lucida-fixture", name: "lucida-fixture" } as Ctx["project"],
  intent: "",
  cloud: false,
  setIntent: () => {},
  openFolder: async () => {},
  onProposal: () => {},
};
const get = () => ctx;
let n = 1;
const call = (method: string, params: Record<string, unknown> = {}) => dispatch({ id: n++, method, params }, get);

/* ── startup: the folder is still opening ── */
{
  const t0 = performance.now();
  const board = call("add_nodes", { nodes: [{ text: "Fixture A" }] });
  let boardDone = false;
  void board.then(() => (boardDone = true));
  const said = (await call("narrate", { text: "fixture: starting" })) as { seq: number };
  const feedMs = performance.now() - t0;
  const d = (await call("decide", { question: "Fixture?", options: ["a", "b"] })) as { id: string; state: string };
  const ev = (await call("events", { since: 0 })) as { events: Array<{ seq: number; kind: string; method?: string }> };
  check("before ready: narrate, decide, events answer at once", feedMs < 50 && d.state === "open" && ev.events.length >= 3, `${feedMs.toFixed(1)} ms`);
  check("before ready: a board call waits", !boardDone && added === 0);
  const kinds = ev.events.map((e) => `${e.kind}:${e.method ?? ""}`);
  check("feed order: the board call is logged when it arrives, before what came after it", kinds[0] === "call:add_nodes" && kinds[1] === "say:" && said.seq === ev.events[1].seq, kinds.join(" "));
  await new Promise((r) => setTimeout(r, 120));
  ctx.ready = true;
  await board;
  check("after ready: the board call runs, once", added === 1);
  const all = activity.since(0, 50).events;
  const doneAt = all.findIndex((e) => e.kind === "done" && e.method === "add_nodes");
  check("feed order: done comes after everything said meanwhile", doneAt > all.findIndex((e) => e.kind === "ask"));
  check("seq strictly increasing", all.every((e, i) => i === 0 || e.seq > all[i - 1].seq));
  call("decide", { withdraw: d.id });
}

/* ── the feed reports failures and egress ── */
{
  const before = activity.seq;
  const bad = await call("open_folder", {}).catch((e: Error) => e.message);
  const fail = activity.since(before, 10).events.find((e) => e.kind === "fail");
  check("a failed call: error back, `fail` in the feed", /needs a path/.test(String(bad)) && fail?.method === "open_folder");
  const quiet = activity.seq;
  await call("events", { since: quiet });
  check("events calls do not log themselves", activity.seq === quiet);
}

/* ── a picture of written text, stub provider ── */
{
  const node = fixture.nodes[4];
  const s0 = activity.seq;
  await call("add_image", { near: node.id });
  const callEv = activity.since(s0, 10).events.find((e) => e.kind === "call");
  check("add_image, no label: the node's text is the subject", pictures[0] === node.text, pictures[0]);
  check("no key in the app: no egress marker", callEv !== undefined && callEv.egress === undefined);
  ctx.cloud = true;
  const s1 = activity.seq;
  await call("add_image", { label: "a fictional lighthouse" });
  check("with a key: the call is marked as leaving the Mac", activity.since(s1, 10).events.find((e) => e.kind === "call")?.egress === "OpenRouter");
  check("a label still wins", pictures[1] === "a fictional lighthouse");
  const s2 = activity.seq;
  await call("render_masterplan", { spec: { title: "x", phases: [{ title: "y" }] }, images: false }).catch(() => {});
  check("masterplan without pictures: no egress marker", activity.since(s2, 10).events.find((e) => e.kind === "call")?.egress === undefined);
  ctx.cloud = false;
  const err = await call("add_image", {}).catch((e: Error) => e.message);
  check("neither label nor node: a clear error, nothing drawn", /needs a label/.test(String(err)) && pictures.length === 2);
}

/* ── get_board through dispatch ── */
{
  const a = (await call("get_board")) as { rev: number; nodes: unknown[] };
  const b = (await call("get_board", { since: a.rev })) as { unchanged?: boolean };
  check("get_board: rev, then unchanged", typeof a.rev === "number" && a.nodes.length === fixture.nodes.length && b.unchanged === true);
}

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
