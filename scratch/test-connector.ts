/**
 * The MCP connector end to end, against a stand-in board API
 * (run: npx tsx scratch/test-connector.ts).
 *
 * mcp/server.mjs runs as Claude Code runs it, over stdio, with HOME pointed
 * at a temporary folder: it finds the stand-in through that folder's token
 * file, never the real one, so the user's board and token stay untouched.
 * The stand-in answers with the real feed and delta code (src/lib/activity,
 * src/lib/boardDelta) on a fictional board. Pictures are a stub that records
 * what it was asked to draw: nothing leaves this machine.
 *
 * `--measure` also prints sizes and round-trip times.
 */
import { spawn } from "node:child_process";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ActivityLog, feedCall } from "../src/lib/activity.ts";
import { BoardRevisions, pictureSubject } from "../src/lib/boardDelta.ts";
import { demoBoard } from "./fixtures/board.ts";

const here = dirname(fileURLToPath(import.meta.url));
const MEASURE = process.argv.includes("--measure");
let failures = 0;
function check(name: string, cond: boolean, extra = "") {
  if (!cond) failures++;
  console.log(`${cond ? "✅" : "❌"} ${name}${extra ? " — " + extra : ""}`);
}

/* ── the stand-in board API ── */

const TOKEN = "test-token-not-a-secret";
const log = new ActivityLog();
const revisions = new BoardRevisions();
let board = demoBoard();
const pictureRequests: string[] = [];
let calls = 0;
let unauthorized = 0;
/** add_nodes executions, to catch a mutation sent twice */
let mutations = 0;

async function dispatch(method: string, p: Record<string, unknown>): Promise<unknown> {
  if (method === "events" || method === "narrate" || method === "decide") return feedCall(log, method, p);
  const started = Date.now();
  if (method !== "get_board") log.push("call", method.replace(/_/g, " "), { method });
  const done = (text: string) => log.push(method === "get_board" ? "step" : "done", text, { method, ms: Date.now() - started });
  switch (method) {
    case "get_board": {
      const r = revisions.read(board, typeof p.since === "number" ? p.since : undefined);
      if (!("unchanged" in r)) done(`read the board (rev ${r.rev})`);
      return r;
    }
    case "render_masterplan": {
      // pictures land one by one, as in the app
      for (let i = 1; i <= 4; i++) {
        await new Promise((r) => setTimeout(r, 250));
        log.push("step", `picture ${i}/4: thing ${i}`, { method });
      }
      done("render masterplan: 40 elements, 4 pictures");
      return { count: 40, images: { placed: 4, failed: 0, errors: [] }, notes: [] };
    }
    case "add_nodes":
      mutations++;
      done("add nodes: 2 elements");
      return { count: 2 };
    case "add_image": {
      const label = pictureSubject(String(p.label ?? ""), typeof p.near === "string" ? p.near : undefined, board.nodes);
      pictureRequests.push(label); // the stub provider: records, sends nothing
      done("add image: 1 elements");
      return { count: 1 };
    }
    default:
      throw new Error(`stand-in has no "${method}"`);
  }
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const reply = (status: number, body: unknown) => {
    res.writeHead(status, { "Content-Type": "application/json" });
    res.end(JSON.stringify(body));
  };
  if (req.method === "GET" && req.url === "/health") return reply(200, { ok: true, app: "lucida" });
  if (req.headers.authorization !== `Bearer ${TOKEN}`) {
    unauthorized++;
    return reply(401, { ok: false, error: "missing or wrong token" });
  }
  let body = "";
  req.on("data", (d) => (body += d));
  req.on("end", async () => {
    calls++;
    const { method, params } = JSON.parse(body);
    try {
      const result = await dispatch(method, params ?? {});
      // The ambiguous endings: the board changed, the answer never arrived.
      if (params?.nodes?.[0]?.text === "drop") return req.socket.destroy();
      if (params?.nodes?.[0]?.text === "late") return reply(504, { ok: false, error: "the board did not answer in time — is a Lucida window open?" });
      reply(200, { ok: true, result });
    } catch (err) {
      reply(200, { ok: false, error: (err as Error).message });
    }
  });
});
await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
const port = (server.address() as { port: number }).port;

const home = mkdtempSync(join(tmpdir(), "lucida-mcp-"));
mkdirSync(join(home, "Library/Application Support/Lucida"), { recursive: true });
writeFileSync(join(home, "Library/Application Support/Lucida/board-api.json"), JSON.stringify({ port, token: TOKEN }), { mode: 0o600 });

/* ── the MCP server, over stdio ── */

const child = spawn(process.execPath, [join(here, "../mcp/server.mjs")], {
  env: { ...process.env, HOME: home, LUCIDA_APP: "/nonexistent/Lucida.app", LUCIDA_PROGRESS_MS: "200" },
  stdio: ["pipe", "pipe", "inherit"],
});
type Msg = { id?: number; method?: string; params?: any; result?: any; error?: any };
const waiting = new Map<number, (m: Msg) => void>();
const notes: Array<{ at: number; msg: Msg }> = [];
let buf = "";
child.stdout.on("data", (d) => {
  buf += d;
  let i;
  while ((i = buf.indexOf("\n")) >= 0) {
    const line = buf.slice(0, i);
    buf = buf.slice(i + 1);
    const msg = JSON.parse(line) as Msg;
    if (msg.id === undefined) notes.push({ at: Date.now(), msg });
    else waiting.get(msg.id)?.(msg);
  }
});
let next = 1;
const rpc = (method: string, params: unknown): Promise<Msg & { bytes: number; ms: number }> =>
  new Promise((resolve) => {
    const id = next++;
    const t0 = performance.now();
    waiting.set(id, (m) => resolve({ ...m, bytes: JSON.stringify(m).length, ms: performance.now() - t0 }));
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
const tool = (name: string, args: Record<string, unknown> = {}, meta?: Record<string, unknown>) =>
  rpc("tools/call", { name, arguments: args, ...(meta ? { _meta: meta } : {}) });
const textOf = (m: Msg): string => m.result?.content?.[0]?.text ?? "";

await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "0" } });
child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");

const list = await rpc("tools/list", {});
const tools = list.result.tools as Array<{ name: string; inputSchema: { required?: string[]; properties: Record<string, unknown> } }>;
for (const n of ["narrate", "decide", "events"]) check(`tools/list: ${n}`, tools.some((t) => t.name === n));
const addImage = tools.find((t) => t.name === "add_image")!;
check("add_image: label no longer required, near still there", !addImage.inputSchema.required?.length && "near" in addImage.inputSchema.properties);
check("get_board: takes since", "since" in tools.find((t) => t.name === "get_board")!.inputSchema.properties);

/* get_board: compact, rev, delta */
const full = await tool("get_board");
const fullText = textOf(full);
const fullJson = JSON.parse(fullText);
check("get_board: compact JSON", !fullText.includes("\n"));
const rev0 = fullJson.rev as number;
check("get_board: carries rev and the whole board", Number.isInteger(rev0) && fullJson.nodes.length === board.nodes.length);
const same = await tool("get_board", { since: rev0 });
check("get_board since: unchanged", JSON.parse(textOf(same)).unchanged === true);
board = demoBoard();
board.nodes[3] = { ...board.nodes[3], text: "Ask for two documents" };
const delta = await tool("get_board", { since: rev0 });
const deltaJson = JSON.parse(textOf(delta));
check("get_board since: only the change", deltaJson.rev === rev0 + 1 && deltaJson.nodes?.changed?.length === 1 && !("edges" in deltaJson));

/* narrate + events */
const cursor = Number(/seq (\d+)/.exec(textOf(await tool("events")))?.[1]);
check("events without since: the cursor only", Number.isInteger(cursor) && textOf(await tool("events")).split("\n").length === 1);
check("narrate: shown", /^shown$/.test(textOf(await tool("narrate", { text: "Drawing the onboarding flow as four lanes" }))));
const ev = textOf(await tool("events", { since: cursor }));
check("events: new lines only, as text", /say Drawing the onboarding flow/.test(ev) && !ev.includes("{"), ev.split("\n")[1]);
{
  const r = textOf(await tool("events", { since: 7 }));
  check("events with a cursor from an earlier run: says Lucida restarted", /restarted since your cursor/.test(r) && /say Drawing/.test(r));
}
check("narrate: empty refused", (await tool("narrate", { text: " " })).result.isError === true);

/* events: long-poll wakes on news */
{
  const c = log.seq;
  setTimeout(() => log.push("user", "kept the proposal “Onboarding”"), 300);
  const t0 = Date.now();
  const r = textOf(await tool("events", { since: c, wait_s: 5 }));
  check("events wait_s: wakes when something happens", /user kept the proposal/.test(r) && Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
}

/* decide: no countdown without reversible + default */
{
  const r = textOf(await tool("decide", { question: "Delete the old lane?", options: ["yes", "no"], default: "no", timeout_s: 10 }));
  check("decide: countdown refused when not reversible", /open: Delete the old lane\? — yes \| no\*/.test(r) && /only a reversible choice/.test(r), r);
  const id = r.split(" ")[0];
  check("decide withdraw", /withdrawn/.test(textOf(await tool("decide", { withdraw: id }))));
}

/* decide: the user answers while the agent waits */
{
  const pending = tool("decide", { question: "Lanes or one flow?", options: ["lanes", "one flow"], default: "lanes", reversible: true, timeout_s: 60, wait_s: 5 });
  await new Promise((r) => setTimeout(r, 300));
  const d = log.waiting().find((x) => x.question === "Lanes or one flow?")!;
  check("decide: countdown runs when reversible with a default", d.timeoutMs === 60_000 && d.deadline !== null);
  log.answer(d.id, "one flow");
  const r = textOf(await pending);
  check("decide wait_s: returns the user's answer", /→ one flow \(by user\)/.test(r), r);
}

/* decide: a countdown that runs out is labelled a default, not an approval */
{
  const r = textOf(await tool("decide", { question: "Blue or grey?", options: ["blue", "grey"], default: "grey", reversible: true, timeout_s: 5 }));
  const id = r.split(" ")[0];
  const d = log.get(id)!;
  d.deadline = Date.now() + 100; // wind the 5 s minimum in
  const out = textOf(await tool("decide", { check: id, wait_s: 3 }));
  check("decide: timer outcome says it is not an approval", /→ grey \(by timer: a default, not an approval\)/.test(out), out);
}

/* progress notifications on a long call */
{
  notes.length = 0;
  const r = await tool("render_masterplan", { title: "Onboarding", phases: [{ title: "Form" }] }, { progressToken: "p1" });
  const doneAt = Date.now();
  await new Promise((res) => setTimeout(res, 500));
  const progress = notes.filter((n) => n.msg.method === "notifications/progress");
  const nums = progress.map((n) => n.msg.params.progress);
  check("progress: picture steps arrive during the call", progress.length >= 2 && progress.some((n) => /picture 2\/4/.test(n.msg.params.message)), `${progress.length} notifications`);
  check("progress: increasing, with the client's token", nums.every((v, i) => i === 0 || v > nums[i - 1]) && progress.every((n) => n.msg.params.progressToken === "p1"));
  check("progress: nothing after the result", progress.every((n) => n.at <= doneAt));
  check("render_masterplan: result as before", /Proposed "Onboarding" on the board: 40 elements/.test(textOf(r)));
  notes.length = 0;
  await tool("get_board", { since: rev0 + 1 }, { progressToken: "p2" });
  check("progress: none for a quick read", notes.length === 0);
}

/* a picture of written text, with a stub provider */
{
  pictureRequests.length = 0;
  const node = board.nodes[0];
  const r = await tool("add_image", { near: node.id });
  check("add_image without label: draws the node's text", r.result.isError !== true && pictureRequests[0] === node.text, pictureRequests[0]);
  await tool("add_image", { label: "a red bicycle", near: node.id });
  check("add_image with label: label wins (unchanged behaviour)", pictureRequests[1] === "a red bicycle");
  const bad = await tool("add_image", {});
  check("add_image with neither: a clear error", bad.result.isError === true && /needs a label/.test(textOf(bad)));
}

/* a mutation is sent once, even when its answer is lost */
for (const how of ["drop", "late"]) {
  mutations = 0;
  const r = await tool("add_nodes", { nodes: [{ text: how }, { text: "b" }] });
  await new Promise((res) => setTimeout(res, 300));
  check(`add_nodes, answer lost (${how}): an error, executed once`, r.result.isError === true && mutations === 1, `${mutations} executions · ${textOf(r).slice(0, 70)}`);
  if (how === "drop") check("lost answer: the error says it may have run", /may have run/.test(textOf(r)));
}
{
  mutations = 0;
  const r = await tool("add_nodes", { nodes: [{ text: "drop" }] }, { progressToken: "p3" });
  await new Promise((res) => setTimeout(res, 300));
  check("add_nodes with a progress token, answer lost: executed once", r.result.isError === true && mutations === 1, `${mutations} executions`);
}

check("every call carried the token", unauthorized === 0, `${calls} calls`);

/* ── measurements ── */
if (MEASURE) {
  const t = (s: string) => Math.ceil(s.length / 4);
  const pretty = JSON.stringify(fullJson, null, 2);
  console.log("\n── sizes (text the agent reads; tokens ≈ chars/4, an estimate) ──");
  console.log(`get_board, old pretty JSON : ${pretty.length} B ≈ ${t(pretty)} tok`);
  console.log(`get_board, compact JSON    : ${fullText.length} B ≈ ${t(fullText)} tok`);
  console.log(`get_board since, 1 change  : ${textOf(delta).length} B ≈ ${t(textOf(delta))} tok`);
  console.log(`get_board since, unchanged : ${textOf(same).length} B ≈ ${t(textOf(same))} tok`);
  const evText = textOf(await tool("events", { since: 0, limit: 20 }));
  const evJson = JSON.stringify(await feedCall(log, "events", { since: 0, limit: 20 }));
  console.log(`events, 20 lines as text   : ${evText.length} B ≈ ${t(evText)} tok (same as JSON: ${evJson.length} B)`);
  const lat = async (label: string, f: () => Promise<unknown>, n = 50) => {
    const ms: number[] = [];
    for (let i = 0; i < n; i++) {
      const t0 = performance.now();
      await f();
      ms.push(performance.now() - t0);
    }
    ms.sort((a, b) => a - b);
    console.log(`${label.padEnd(27)}: p50 ${ms[Math.floor(n / 2)].toFixed(2)} ms, p95 ${ms[Math.floor(n * 0.95)].toFixed(2)} ms (n=${n})`);
  };
  console.log("\n── round trip MCP stdio → HTTP → stand-in (connector overhead only, no webview) ──");
  await lat("get_board full", () => tool("get_board"));
  await lat("get_board since (unchanged)", () => tool("get_board", { since: rev0 + 1 }));
  await lat("events since", () => tool("events", { since: log.seq }));
  await lat("narrate", () => tool("narrate", { text: "step" }));
}

child.kill();
server.close();
rmSync(home, { recursive: true, force: true });
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
