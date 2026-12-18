#!/usr/bin/env node
/**
 * Lucida MCP server — lets an agent (Claude Code, Claude Desktop, anything that
 * speaks MCP) read the live board and propose to it.
 *
 *   claude mcp add --scope user lucida -- node /path/to/lucida/mcp/server.mjs
 *
 * Dependency-free on purpose: stdio JSON-RPC, one file, Node 18+. It holds no
 * board state and no API keys — it forwards each tool call to the running app's
 * board API (127.0.0.1:8767, token in ~/Library/Application Support/Lucida/
 * board-api.json), and the app generates pictures with its own OpenRouter key.
 *
 * Everything an agent adds arrives as a proposal the user keeps with ⌘↵ or
 * drops with Esc.
 *
 * Built to be cheap to talk to: JSON answers are compact, `get_board since=<rev>`
 * returns only what changed, `events since=<seq>` only what is new, and long
 * calls report their steps as MCP progress notifications when the client asks
 * for them. The board shows the same feed while the agent works.
 */
import { readFileSync, mkdirSync, writeFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname, resolve } from "node:path";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";

const TOKEN_FILE = join(homedir(), "Library/Application Support/Lucida/board-api.json");
const APP = process.env.LUCIDA_APP ?? "/Applications/Lucida.app";
const SERVER = { name: "lucida", version: "0.3.0" };
/** How often a long call's progress is read from the board. */
const PROGRESS_MS = Number(process.env.LUCIDA_PROGRESS_MS) || 1000;

/* ───────────────────────────  Tools  ─────────────────────────── */

const KPI = {
  type: "object",
  properties: {
    value: { type: "string", description: 'The number as it should read: "< 50 ms", "99 %", "3", "€ 1,2 Mio"' },
    label: { type: "string", description: "What it measures, a few words" },
  },
  required: ["value", "label"],
};

/** A wiki folder to use when a call names none; otherwise the folder open in Lucida. */
const WIKI = process.env.LUCIDA_WIKI ?? "";

const TOOLS = [
  {
    name: "get_board",
    description:
      "Read the Lucida whiteboard that is open right now: its folder, the labelled nodes and arrows, pictures, " +
      "pending proposals and the visible area. Call this before adding anything, so you build on what is there. " +
      "The answer carries `rev`; pass it back as `since` to get only what changed (or `unchanged`).",
    inputSchema: {
      type: "object",
      properties: { since: { type: "integer", description: "The rev of your last read" } },
    },
  },
  {
    name: "render_masterplan",
    description:
      "Turn a plan the user has explained into one finished infographic poster on the Lucida board, in the " +
      "organisation's house style set in Lucida (name, accent colour and logo from its settings; neutral without), " +
      "with a generated picture per phase. Phases become a numbered timeline (flow 'sequence') or side-by-side " +
      "pillars ('parallel'). It arrives as a proposal; the user keeps it with ⌘↵. Pictures take ~20-40 s in total.\n\n" +
      "Writing the content: short headlines (≤ 8 words for phase titles, ≤ 13 for the title), concrete numbers " +
      "instead of adjectives, no buzzwords, points of ≤ 10 words. Use the user's language and set `lang` to match. " +
      "Only state numbers and facts the user gave you or " +
      "that you verified — never invent a KPI. 3-6 phases read best; 2-5 points each. An `image` is a concrete, " +
      "drawable object ('a server rack with a shield', 'a handshake over a contract'), never an abstraction.",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "The plan's headline" },
        subtitle: { type: "string", description: "One sentence: what the plan achieves" },
        eyebrow: { type: "string", description: 'Small line above the title; default "<ORGANISATION> · MASTERPLAN"' },
        flow: { type: "string", enum: ["sequence", "parallel"], description: "sequence = timeline, parallel = pillars" },
        lang: { type: "string", enum: ["de", "en"], description: "Language of the poster's own labels (Ziel/Goal)" },
        kpis: { type: "array", items: KPI, maxItems: 4, description: "Headline numbers across the top" },
        phases: {
          type: "array",
          minItems: 1,
          maxItems: 8,
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              period: { type: "string", description: '"Q1 2027", "Monat 1-3"' },
              summary: { type: "string", description: "One or two sentences" },
              points: { type: "array", items: { type: "string" }, maxItems: 5 },
              image: { type: "string", description: "A concrete object to draw for this phase" },
              kpi: KPI,
            },
            required: ["title"],
          },
        },
        goal: {
          type: "object",
          description: "Where it all leads — the dark band at the bottom",
          properties: { title: { type: "string" }, text: { type: "string" }, image: { type: "string" } },
          required: ["title"],
        },
        footer: { type: "string", description: "Bottom line, e.g. owner and date" },
        images: { type: "boolean", description: "Generate pictures (default true; needs the key in Lucida)" },
      },
      required: ["title", "phases"],
    },
  },
  {
    name: "add_nodes",
    description:
      "Propose plain diagram nodes and arrows, placed by Lucida's flow-aware layout next to what is already drawn. " +
      "Edges refer to nodes by their index in this call, or by the id of a node already on the board (see get_board).",
    inputSchema: {
      type: "object",
      properties: {
        nodes: {
          type: "array",
          items: {
            type: "object",
            properties: {
              text: { type: "string" },
              kind: { type: "string", enum: ["rectangle", "ellipse", "diamond", "text"] },
            },
            required: ["text"],
          },
        },
        edges: {
          type: "array",
          items: {
            type: "object",
            properties: {
              from: { type: ["integer", "string"] },
              to: { type: ["integer", "string"] },
              label: { type: "string" },
            },
            required: ["from", "to"],
          },
        },
      },
      required: ["nodes"],
    },
  },
  {
    name: "add_image",
    description:
      "Propose one generated picture in the style chosen in Lucida's panel — below an existing node (`near`: its id) " +
      "or beside the drawing. Without a label, the text written in the `near` node is what gets drawn. " +
      "The subject goes to the image service set in Lucida (OpenRouter); ~17 s.",
    inputSchema: {
      type: "object",
      properties: {
        label: { type: "string", description: "What to draw, as a concrete object; omit to draw the `near` node's text" },
        near: { type: "string", description: "Id of a node to place it under (see get_board)" },
      },
    },
  },
  {
    name: "export_png",
    description:
      "Render the pending proposal (default), the accepted board, or both to a PNG file at 2x, and show it to you so " +
      "you can check the result. Look at it: fix overflowing text or weak wording and render again before telling " +
      "the user it is done.",
    inputSchema: {
      type: "object",
      properties: {
        scope: { type: "string", enum: ["proposal", "board", "all", "map", "plan"], description: "map = the live company map, plan = the live masterplan" },
        path: { type: "string", description: "Where to write the PNG; default <board folder>/.lucida/exports/" },
      },
    },
  },
  {
    name: "company_map",
    description:
      "Put the live company map of a wiki folder (<folder>/wiki/entities/*.md) on its board: team, products, customers, " +
      "pipeline, partners, investors & advisors, technology, strategy, competition — every entity page, grouped by " +
      "its tags, with the index's one-liner on the most-cited ones and a dot on pages changed in the last 3 days. " +
      "It stays live: while Lucida is open it redraws itself within seconds of any wiki change, and it picks that up " +
      "again whenever the board is reopened. Only frontmatter and index.md are read; `access: leadership` pages are " +
      "left off unless `restricted` is true (never for a shared screen). `off: true` removes it.",
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "string", description: "The wiki folder (it holds wiki/); default: the folder open in Lucida" },
        restricted: { type: "boolean", description: "Include access: leadership pages" },
        off: { type: "boolean", description: "Take the live map off the board" },
      },
    },
  },
  {
    name: "plan_board",
    description:
      "Put the live masterplan of a folder on its board: the goal with a countdown, the crew, fronts × horizons " +
      "as a grid of cards (status, owner, due, what each waits on), open decisions, risks with the cards they threaten, " +
      "and the processes as lanes. The single source of truth is wiki/plan/*.md — one small file per item, structure in " +
      "the frontmatter (kind, front, horizon, status, owner, date, depends_on, affects, order). Edits on the board " +
      "(drag a card to another cell, drop a name on a card, draw an arrow, type a title, write a word into a cell) write " +
      "those files; editing a file redraws the board within ~2 s. To change the plan yourself, edit the files directly — " +
      "never duplicate the plan elsewhere. `off: true` removes it from the board (files stay).",
    inputSchema: {
      type: "object",
      properties: {
        root: { type: "string", description: "The folder holding wiki/plan/; default: the folder open in Lucida" },
        look: { type: "string", enum: ["heist", "clean"], description: "heist (default): cork wall, pinned cards, red string · clean: the plain grid" },
        off: { type: "boolean" },
      },
    },
  },
  {
    name: "discard_proposal",
    description: "Remove what you proposed and the user has not kept. Their own drawing is never touched.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "set_intent",
    description: "Set the board's stated intent — the one line every suggestion and picture on it is steered by.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
  {
    name: "narrate",
    description:
      "Show the user one short line about what you are doing or just decided (≤ 160 characters), in their language. " +
      "It appears on the board at once. Use it at real steps, not for every call — the board already lists those.",
    inputSchema: { type: "object", properties: { text: { type: "string" } }, required: ["text"] },
  },
  {
    name: "decide",
    description:
      "Ask the user a quick question on the board, with 2-5 short options, and keep working. Read the answer with " +
      "`events` (or wait here up to `wait_s`, ≤ 15). A countdown (`timeout_s`, 5-120) runs only when `reversible` is " +
      "true and a `default` is set; the user can hold it. When it runs out you get the default with by=timer: nobody " +
      "objected to a reversible choice — never approval. It cannot keep, delete, send or publish anything; what you " +
      "draw next is still a proposal only the user keeps. `withdraw: <id>` takes a question back, `check: <id>` reads one.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string" },
        options: { type: "array", items: { type: "string" }, minItems: 2, maxItems: 5 },
        default: { type: "string", description: "One of the options" },
        reversible: { type: "boolean", description: "True only if the choice is easy to undo inside your own proposal" },
        timeout_s: { type: "number", description: "Countdown to the default, 5-120 s" },
        wait_s: { type: "number", description: "Wait here up to this long for the answer, ≤ 15 s" },
        withdraw: { type: "string" },
        check: { type: "string" },
      },
    },
  },
  {
    name: "events",
    description:
      "What happened since your last look, as short lines: your calls with timings, pictures landing, the user " +
      "keeping or discarding your proposal, answers to `decide`. Pass the `seq` from the last answer as `since`; " +
      "without it you get only the current seq. `wait_s` (≤ 15) waits for something new.",
    inputSchema: {
      type: "object",
      properties: {
        since: { type: "integer" },
        wait_s: { type: "number" },
        limit: { type: "integer", description: "Most lines, default 20, at most 50" },
      },
    },
  },
  {
    name: "open_folder",
    description:
      "Switch the board to another folder. Each folder has its own board in <folder>/.lucida/, and Lucida reads that " +
      "folder's AGENTS.md / CLAUDE.md for vocabulary. Defaults to the directory this session runs in.",
    inputSchema: { type: "object", properties: { path: { type: "string" } } },
  },
];

/* ───────────────────────────  Board API client  ─────────────────────────── */

function readToken() {
  try {
    return JSON.parse(readFileSync(TOKEN_FILE, "utf8"));
  } catch {
    return null;
  }
}

async function healthy(port) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(800) });
    return r.ok;
  } catch {
    return false;
  }
}

/** Find the running app, starting it on `folder` if nothing answers. */
async function connection(folder) {
  const t = readToken();
  if (t && (await healthy(t.port))) return t;
  if (!existsSync(APP)) {
    throw new Error(`Lucida is not running, and ${APP} does not exist. Build it with \`npm run tauri build\`.`);
  }
  spawn("open", ["-a", APP, "--args", folder ?? process.cwd()], { stdio: "ignore", detached: true }).unref();
  const started = Date.now();
  while (Date.now() - started < 30_000) {
    await new Promise((r) => setTimeout(r, 500));
    const t2 = readToken();
    if (t2 && (await healthy(t2.port))) {
      // the webview needs a moment after the server binds
      await new Promise((r) => setTimeout(r, 1500));
      return t2;
    }
  }
  throw new Error("Started Lucida, but its board API did not come up within 30 s.");
}

/**
 * One request, sent once. Nothing is retried: a call that timed out or lost
 * its connection may already have changed the board, and sending it again
 * could draw it twice. The error goes back to the agent, which can read the
 * board (or `events`) to see what happened.
 */
async function call(method, params = {}, folder) {
  const t = await connection(folder);
  let res;
  try {
    res = await fetch(`http://127.0.0.1:${t.port}/rpc`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${t.token}` },
      body: JSON.stringify({ method, params }),
      signal: AbortSignal.timeout(320_000),
    });
  } catch (err) {
    throw new Error(
      `the connection to Lucida broke before ${method} answered (${err?.cause?.code ?? err?.name ?? "error"}) — ` +
        "it may have run: read the board or events before sending it again",
    );
  }
  const body = await res.json().catch(() => ({ ok: false, error: `HTTP ${res.status}` }));
  if (!body.ok) throw new Error(body.error ?? `HTTP ${res.status}`);
  return body.result;
}

/* ───────────────────────────  Tool handlers  ─────────────────────────── */

// Compact JSON: indentation is whitespace the agent pays for and never reads.
const text = (value) => ({ type: "text", text: typeof value === "string" ? value : JSON.stringify(value) });

const secs = (ms) => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);

/** One line per decision: `d2 open: Question — a* | b · 23 s left`. */
function decisionLine(d) {
  const opts = d.options.map((o) => (o === d.default ? `${o}*` : o)).join(" | ");
  return [
    `${d.id} ${d.state}: ${d.question} — ${opts}`,
    d.left_s !== undefined ? ` · ${d.left_s} s left` : "",
    d.choice !== undefined && d.choice !== null ? ` → ${d.choice} (by ${d.by}${d.by === "timer" ? ": a default, not an approval" : ""})` : "",
    d.note ? ` · ${d.note}` : "",
  ].join("");
}

/** The feed as lines: cheap to read, and nothing an agent has to parse. */
function eventsText(r) {
  const head = [
    `seq ${r.seq}`,
    r.reset ? "Lucida restarted since your cursor — read the board again" : "",
    r.busy ? `${r.busy} running` : "",
    r.skipped ? `${r.skipped} older skipped` : "",
  ]
    .filter(Boolean)
    .join(" · ");
  const lines = [head];
  for (const e of r.events ?? []) {
    lines.push(
      `${e.kind} ${e.text}` +
        (e.ms !== undefined ? ` (${secs(e.ms)})` : "") +
        (e.egress ? ` ↗${e.egress}` : "") +
        (e.decision && e.kind !== "ask" && e.kind !== "answer" ? ` [${e.decision}]` : ""),
    );
  }
  for (const d of r.decisions ?? []) lines.push(decisionLine(d));
  return lines.join("\n");
}

const LONG = new Set(["render_masterplan", "add_image", "export_png", "company_map", "plan_board", "open_folder"]);

/**
 * Run a long tool and, while it runs, forward the board's feed as MCP
 * progress notifications — the client can show "picture 3/6" instead of a
 * spinner. One cheap `events` read a second; nothing is sent after the end.
 */
async function withProgress(token, work) {
  let since;
  try {
    since = (await call("events")).seq;
  } catch {
    return work();
  }
  let done = false;
  let n = 0;
  void (async () => {
    while (!done) {
      await new Promise((r) => setTimeout(r, PROGRESS_MS));
      if (done) return;
      try {
        const r = await call("events", { since, limit: 10 });
        since = r.seq;
        for (const e of r.events) {
          if (done) return;
          if (e.kind === "call") continue;
          send({ jsonrpc: "2.0", method: "notifications/progress", params: { progressToken: token, progress: ++n, message: e.text } });
        }
      } catch {
        // the call itself reports what went wrong
      }
    }
  })();
  try {
    return await work();
  } finally {
    done = true;
  }
}

function slug(s) {
  return (
    String(s || "board")
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "board"
  );
}

function stamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`;
}

let lastTitle = "";

/** The folder to work on: the one named, LUCIDA_WIKI, else the one open in Lucida. */
async function wikiRoot(named) {
  if (named) return resolve(named);
  if (WIKI) return resolve(WIKI);
  const b = await call("get_board");
  if (!b.folder) throw new Error("Lucida has no folder open — pass `root`, or open one in Lucida first.");
  return b.folder;
}

async function runTool(name, args = {}) {
  switch (name) {
    case "get_board":
      return [text(await call("get_board", Number.isInteger(args.since) ? { since: args.since } : {}))];

    case "render_masterplan": {
      const { images, ...spec } = args;
      lastTitle = spec.title ?? "";
      const r = await call("render_masterplan", { spec, images });
      const lines = [
        `Proposed "${spec.title}" on the board: ${r.count} elements.`,
        r.images && (r.images.placed || r.images.failed)
          ? `Pictures: ${r.images.placed} drawn, ${r.images.failed} failed${r.images.errors?.length ? ` (${r.images.errors.join("; ")})` : ""}.`
          : null,
        r.notes?.length ? `Notes: ${r.notes.join("; ")}.` : null,
        "The user keeps it with ⌘↵ or drops it with Esc. Call export_png to look at it before calling it done.",
      ].filter(Boolean);
      return [text(lines.join("\n"))];
    }

    case "add_nodes":
      return [text(await call("add_nodes", { nodes: args.nodes ?? [], edges: args.edges ?? [] }))];

    case "add_image":
      return [text(await call("add_image", { label: args.label ?? "", near: args.near }))];

    case "narrate":
      await call("narrate", { text: args.text ?? "" });
      return [text("shown")];

    case "decide":
      return [text(decisionLine(await call("decide", args)))];

    case "events": {
      if (!Number.isInteger(args.since)) {
        const r = await call("events");
        return [text(eventsText({ ...r, events: [] }))];
      }
      return [text(eventsText(await call("events", { since: args.since, wait_s: args.wait_s, limit: args.limit })))];
    }

    case "export_png": {
      const r = await call("export_png", { scope: args.scope ?? "proposal" });
      const base = r.folder ? join(r.folder, ".lucida", "exports") : join(homedir(), "Downloads");
      const out = args.path ? resolve(args.path) : join(base, `${slug(r.title || lastTitle || "board")}-${stamp()}.png`);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, Buffer.from(r.png, "base64"));
      return [
        text(`Wrote ${out} (${r.width}×${r.height} px).`),
        { type: "image", data: r.preview, mimeType: "image/png" },
      ];
    }

    case "company_map": {
      const root = await wikiRoot(args.root);
      const r = await call("company_map", { root, restricted: args.restricted === true, off: args.off === true }, root);
      if (args.off) return [text(`Removed the company map (${r.count} elements).`)];
      return [
        text(
          `Company map is live on the board of ${r.folder}: ${r.count} elements. It redraws itself when the wiki changes. ` +
            "Call export_png with scope \"map\" to look at it or share it.",
        ),
      ];
    }

    case "plan_board": {
      const root = await wikiRoot(args.root);
      const r = await call("plan_board", { root, look: args.look, off: args.off === true }, root);
      if (args.off) return [text(`Removed the masterplan board (${r.count} elements); wiki/plan/ is untouched.`)];
      return [
        text(
          `Masterplan is live on the board of ${r.folder}: ${r.count} elements from ${root}/wiki/plan/. ` +
            "Board edits write those files and file edits redraw the board. Call export_png with scope \"plan\" to see it.",
        ),
      ];
    }

    case "discard_proposal":
      return [text(await call("discard_proposal"))];

    case "set_intent":
      return [text(await call("set_intent", { text: args.text ?? "" }))];

    case "open_folder": {
      const path = resolve(args.path || process.cwd());
      return [text(await call("open_folder", { path }, path))];
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/* ───────────────────────────  MCP over stdio  ─────────────────────────── */

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n");
}

async function onMessage(msg) {
  const { id, method, params } = msg;
  const isRequest = id !== undefined && id !== null;
  try {
    switch (method) {
      case "initialize":
        return send({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: params?.protocolVersion ?? "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: SERVER,
            instructions:
              "Lucida is the user's local whiteboard. To turn an explained plan into a visual, call render_masterplan, " +
              "then export_png and look at the result. Everything you add is a proposal the user keeps with ⌘↵. " +
              "The board shows your steps; narrate a real decision, ask with decide, and read events since your last seq.",
          },
        });
      case "ping":
        return send({ jsonrpc: "2.0", id, result: {} });
      case "tools/list":
        return send({ jsonrpc: "2.0", id, result: { tools: TOOLS } });
      case "tools/call": {
        try {
          const token = params?._meta?.progressToken;
          const work = () => runTool(params?.name, params?.arguments ?? {});
          const content = token !== undefined && LONG.has(params?.name) ? await withProgress(token, work) : await work();
          return send({ jsonrpc: "2.0", id, result: { content } });
        } catch (err) {
          return send({
            jsonrpc: "2.0",
            id,
            result: { content: [text(String(err?.message ?? err))], isError: true },
          });
        }
      }
      default:
        if (isRequest) send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } });
    }
  } catch (err) {
    if (isRequest) send({ jsonrpc: "2.0", id, error: { code: -32603, message: String(err?.message ?? err) } });
  }
}

const rl = createInterface({ input: process.stdin });
rl.on("line", (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return send({ jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
  }
  void onMessage(msg);
});
