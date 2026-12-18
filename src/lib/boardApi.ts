/**
 * The webview half of the board API.
 *
 * The Rust side (src-tauri/src/board_api.rs) accepts an agent's HTTP request
 * and hands it over as a `board-api` event; this module runs it against the
 * live board and answers through `board_api_reply`. The MCP server in
 * `mcp/server.mjs` is one client of it — anything that can read the token file
 * and speak HTTP is another.
 *
 * Every method that adds something adds a *proposal*: the user keeps it with
 * ⌘↵ or drops it with Esc. An agent proposes to the board; it never changes it.
 *
 * Every call also lands in the activity feed (./activity) that the board shows
 * while the agent works, and that the agent reads back with `events`. A
 * decision asked with `decide` is an answer only: no method here keeps,
 * deletes or sends anything because of one.
 */
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { activity, feedCall } from "./activity";
import { BoardRevisions, pictureSubject, type BoardView } from "./boardDelta";
import type { ProjectContext } from "./project";
import type { AgentEdge, AgentNode, AgentResult, WhiteboardHandle } from "./types";

interface BoardCall {
  id: number;
  method: string;
  params?: Record<string, unknown>;
}

/** What a request can reach, read fresh for every call. */
export interface BoardContext {
  /** the launch folder is open; before that the board is about to be replaced */
  ready: boolean;
  handle: WhiteboardHandle | null;
  project: ProjectContext | null;
  intent: string;
  cloud: boolean;
  setIntent: (text: string) => void;
  openFolder: (path: string) => Promise<void>;
  /** tell the shell a proposal arrived, and what it is called */
  onProposal: (title: string) => void;
}

/** The methods, named as the MCP tools name them. */
export const BOARD_METHODS = [
  "get_board",
  "add_nodes",
  "render_masterplan",
  "add_image",
  "export_png",
  "discard_proposal",
  "set_intent",
  "open_folder",
  "company_map",
  "plan_board",
  "events",
  "narrate",
  "decide",
] as const;

const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};

/** The board as the agent last read it, for `get_board since=<rev>`. */
const revisions = new BoardRevisions();

/** The last board revision the feed mentioned: re-reading the same board is not news. */
let loggedRev = 0;

/** Calls that only read the feed: logging them would fill it with themselves. */
const QUIET = new Set(["events"]);

/** A line for the feed saying what a call came to. */
function summary(method: string, result: unknown): string {
  const r = (result ?? {}) as AgentResult & { removed?: number; intent?: string; folder?: string; width?: number; height?: number; rev?: number; unchanged?: boolean };
  switch (method) {
    case "get_board":
      // an unchanged re-read (an agent polling) is not news
      if (r.unchanged || r.rev === loggedRev) return "";
      loggedRev = r.rev ?? 0;
      return "read the board";
    case "discard_proposal":
      return `withdrew its proposal (${r.removed ?? 0} elements)`;
    case "set_intent":
      return `set the intent: ${r.intent ?? ""}`;
    case "open_folder":
      return `opened ${r.folder ?? "a folder"}`;
    case "export_png":
      return `looked at the result (${r.width ?? "?"}×${r.height ?? "?"} px)`;
    case "narrate":
    case "decide":
      return "";
    default: {
      const pics = r.images && (r.images.placed || r.images.failed) ? `, ${r.images.placed} pictures${r.images.failed ? `, ${r.images.failed} failed` : ""}` : "";
      return `${method.replace(/_/g, " ")}: ${r.count ?? 0} elements${pics}`;
    }
  }
}

/** A remount (a folder switch) leaves the handle empty for a moment. */
async function board(get: () => BoardContext): Promise<WhiteboardHandle> {
  for (let i = 0; i < 40; i++) {
    const h = get().handle;
    if (h) return h;
    await new Promise((r) => window.setTimeout(r, 75));
  }
  throw new Error("the board is not ready");
}

/**
 * Right after launch the folder is still being opened, and opening it mounts a
 * fresh board. A proposal drawn onto the board before that would be drawn onto
 * one about to be thrown away — so every call waits for the real one.
 */
async function launched(get: () => BoardContext): Promise<void> {
  for (let i = 0; i < 200 && !get().ready; i++) {
    await new Promise((r) => window.setTimeout(r, 50));
  }
  if (!get().ready) throw new Error("Lucida is still opening its folder — try again in a moment");
  // one more frame, so the board for that folder has mounted
  await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
}

/** Where a call sends board content off this Mac, if it does — shown on the board as it happens. */
function egressOf(call: BoardCall, get: () => BoardContext): string | undefined {
  const p = call.params ?? {};
  if (!get().cloud) return undefined;
  if (call.method === "add_image") return "OpenRouter";
  if (call.method === "render_masterplan" && p.images !== false) return "OpenRouter";
  return undefined;
}

/** Run one call, and put it in the activity feed: started, then done or failed. */
export async function dispatch(call: BoardCall, get: () => BoardContext): Promise<unknown> {
  if (QUIET.has(call.method)) return run(call, get);
  const started = performance.now();
  const long = call.method !== "get_board" && call.method !== "narrate" && call.method !== "decide";
  if (long) activity.push("call", call.method.replace(/_/g, " "), { method: call.method, egress: egressOf(call, get) });
  try {
    const result = await run(call, get);
    const text = summary(call.method, result);
    if (long || text) {
      // A read is one line; it never opened a "call", so it closes none.
      activity.push(long ? "done" : "step", text || call.method, { method: call.method, ms: performance.now() - started });
    }
    return result;
  } catch (err) {
    if (long) {
      activity.push("fail", `${call.method.replace(/_/g, " ")}: ${err instanceof Error ? err.message : String(err)}`, {
        method: call.method,
        ms: performance.now() - started,
      });
    }
    throw err;
  }
}

async function run(call: BoardCall, get: () => BoardContext): Promise<unknown> {
  const p = call.params ?? {};
  // The feed is not the board: no need to wait for one to mount (two frames, ~33 ms).
  if (call.method === "events" || call.method === "narrate" || call.method === "decide") {
    return feedCall(activity, call.method, p);
  }
  await launched(get);
  switch (call.method) {
    case "get_board": {
      const ctx = get();
      const b = (await board(get)).agentBoard();
      const view: BoardView = {
        folder: ctx.project?.path ?? null,
        project: ctx.project?.name ?? null,
        intent: ctx.intent || null,
        pictures: ctx.cloud ? "available (OpenRouter key set)" : "unavailable — no OpenRouter key in Lucida",
        ...b,
      };
      return revisions.read(view, num(p.since));
    }
    case "add_nodes": {
      const nodes = (Array.isArray(p.nodes) ? p.nodes : []) as AgentNode[];
      const edges = (Array.isArray(p.edges) ? p.edges : []) as AgentEdge[];
      const r = (await board(get)).agentAddNodes(
        nodes.filter((n) => str(n?.text).trim()),
        edges.filter((e) => e && e.from !== undefined && e.to !== undefined),
      );
      if (r.count) get().onProposal(`${nodes.length} nodes`);
      return r;
    }
    case "render_masterplan": {
      const spec = p.spec ?? p;
      const r = await (await board(get)).agentRenderMasterplan(spec, { images: p.images !== false });
      get().onProposal(str((spec as { title?: unknown }).title) || "Masterplan");
      return r;
    }
    case "add_image": {
      // No label: draw what is written in the node named by `near`.
      const h = await board(get);
      const near = str(p.near).trim() || undefined;
      const label = pictureSubject(str(p.label), near, str(p.label).trim() ? [] : h.agentBoard().nodes);
      const r = await h.agentAddImage(label, near);
      get().onProposal(label);
      return r;
    }
    case "export_png": {
      const scope = p.scope === "board" || p.scope === "all" || p.scope === "map" || p.scope === "plan" ? p.scope : "proposal";
      const r = await (await board(get)).agentExport(scope);
      return { ...r, folder: get().project?.path ?? null };
    }
    case "discard_proposal":
      return { removed: (await board(get)).agentDiscard() };
    case "set_intent": {
      const text = str(p.text).trim();
      get().setIntent(text);
      return { intent: text };
    }
    case "open_folder": {
      const path = str(p.path).trim();
      if (!path) throw new Error("open_folder needs a path");
      await get().openFolder(path);
      await board(get);
      return { folder: get().project?.path ?? path };
    }
    case "company_map": {
      if (p.off === true) return (await board(get)).companyMap(null);
      const root = str(p.root).trim();
      if (!root) throw new Error("company_map needs the wiki folder");
      // The map of a wiki belongs on that folder's own board.
      if (get().project?.path !== root) {
        await get().openFolder(root);
      }
      const r = await (await board(get)).companyMap(root, p.restricted === true);
      return { ...r, folder: get().project?.path ?? root, live: true };
    }
    case "plan_board": {
      if (p.off === true) return (await board(get)).planBoard(null);
      const root = str(p.root).trim();
      if (!root) throw new Error("plan_board needs the folder holding wiki/plan");
      if (get().project?.path !== root) await get().openFolder(root);
      const look = p.look === "clean" || p.look === "heist" ? p.look : undefined;
      const r = await (await board(get)).planBoard(root, look);
      return { ...r, folder: get().project?.path ?? root, live: true };
    }
    default:
      throw new Error(`unknown method "${call.method}" — one of ${BOARD_METHODS.join(", ")}`);
  }
}

/** Start answering board API requests. Resolves to the unsubscribe function. */
export function connectBoardApi(get: () => BoardContext): Promise<() => void> {
  return listen<BoardCall>("board-api", async ({ payload }) => {
    let reply: { ok: boolean; result?: unknown; error?: string };
    try {
      reply = { ok: true, result: await dispatch(payload, get) };
    } catch (err) {
      reply = { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    try {
      await invoke("board_api_reply", { id: payload.id, reply });
    } catch {
      // the request timed out on the Rust side; nobody is waiting any more
    }
  });
}
