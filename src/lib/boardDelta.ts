/**
 * The board, read again: only what changed since the agent's last look.
 *
 * Every `get_board` answer carries a `rev`. An agent that passes it back as
 * `since` gets the nodes, arrows and pictures added, changed or removed in
 * between — usually a few hundred bytes instead of the whole board. A `since`
 * that is too old, or from another folder, gets the whole board again, so a
 * delta is never wrong, only sometimes not smaller.
 *
 * Pure and dependency-free, so it is tested without a board.
 */

export interface DeltaNode {
  id: string;
  type: string;
  text: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DeltaEdge {
  from: string;
  to: string;
  label?: string;
}

export interface DeltaImage {
  id: string;
  subject: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** The board as `get_board` reports it. */
export interface BoardView {
  folder: string | null;
  project: string | null;
  intent: string | null;
  pictures: string;
  nodes: DeltaNode[];
  edges: DeltaEdge[];
  images: DeltaImage[];
  proposed: number;
  viewport: { x: number; y: number; width: number; height: number };
}

/** What `get_board` remembers of one read: signatures, not the elements. */
interface Snapshot {
  folder: string | null;
  nodes: Map<string, string>;
  edges: Map<string, DeltaEdge>;
  images: Map<string, string>;
  meta: Record<string, unknown>;
  sig: string;
}

export interface BoardDelta {
  rev: number;
  since: number;
  /** nothing changed, apart perhaps from the view */
  unchanged?: true;
  nodes?: { added?: DeltaNode[]; changed?: DeltaNode[]; removed?: string[] };
  edges?: { added?: DeltaEdge[]; removed?: DeltaEdge[] };
  images?: { added?: DeltaImage[]; changed?: DeltaImage[]; removed?: string[] };
  /** top-level fields that changed: intent, pictures, proposed, project */
  set?: Record<string, unknown>;
  viewport: BoardView["viewport"];
}

const r = (n: number) => Math.round(n);
const nodeSig = (n: DeltaNode) => `${n.type}|${n.text}|${r(n.x)}|${r(n.y)}|${r(n.w)}|${r(n.h)}`;
const imageSig = (i: DeltaImage) => `${i.subject}|${r(i.x)}|${r(i.y)}|${r(i.w)}|${r(i.h)}`;
const edgeKey = (e: DeltaEdge) => `${e.from}>${e.to}|${e.label ?? ""}`;
const META = ["project", "intent", "pictures", "proposed"] as const;

function snapshot(b: BoardView): Snapshot {
  const nodes = new Map(b.nodes.map((n) => [n.id, nodeSig(n)]));
  const edges = new Map(b.edges.map((e) => [edgeKey(e), e]));
  const images = new Map(b.images.map((i) => [i.id, imageSig(i)]));
  const meta: Record<string, unknown> = {};
  for (const k of META) meta[k] = b[k];
  // The view is left out on purpose: scrolling is not a change to the board.
  const sig = JSON.stringify([b.folder, [...nodes], [...edges.keys()].sort(), [...images], meta]);
  return { folder: b.folder, nodes, edges, images, meta, sig };
}

function diffMap<T extends { id: string }>(
  prev: Map<string, string>,
  items: T[],
  sig: (t: T) => string,
): { added?: T[]; changed?: T[]; removed?: string[] } | undefined {
  const added: T[] = [];
  const changed: T[] = [];
  const seen = new Set<string>();
  for (const it of items) {
    seen.add(it.id);
    const before = prev.get(it.id);
    if (before === undefined) added.push(it);
    else if (before !== sig(it)) changed.push(it);
  }
  const removed = [...prev.keys()].filter((id) => !seen.has(id));
  if (!added.length && !changed.length && !removed.length) return undefined;
  return {
    ...(added.length ? { added } : {}),
    ...(changed.length ? { changed } : {}),
    ...(removed.length ? { removed } : {}),
  };
}

/** What changed from `prev` to `next`. */
export function diffBoard(prev: Snapshot, next: BoardView): Omit<BoardDelta, "rev" | "since"> {
  const nodes = diffMap(prev.nodes, next.nodes, nodeSig);
  const images = diffMap(prev.images, next.images, imageSig);
  const nextEdges = new Map(next.edges.map((e) => [edgeKey(e), e]));
  const addedEdges = [...nextEdges].filter(([k]) => !prev.edges.has(k)).map(([, e]) => e);
  const removedEdges = [...prev.edges].filter(([k]) => !nextEdges.has(k)).map(([, e]) => e);
  const set: Record<string, unknown> = {};
  for (const k of META) if (prev.meta[k] !== next[k]) set[k] = next[k];
  const out: Omit<BoardDelta, "rev" | "since"> = { viewport: next.viewport };
  if (nodes) out.nodes = nodes;
  if (addedEdges.length || removedEdges.length) {
    out.edges = {
      ...(addedEdges.length ? { added: addedEdges } : {}),
      ...(removedEdges.length ? { removed: removedEdges } : {}),
    };
  }
  if (images) out.images = images;
  if (Object.keys(set).length) out.set = set;
  if (!nodes && !images && !out.edges && !out.set) out.unchanged = true;
  return out;
}

/**
 * The last few reads, by revision. A read that sees the same board as the
 * one before keeps its revision, so polling an idle board costs one tiny
 * `unchanged` answer each time and never pushes older revisions out.
 */
export class BoardRevisions {
  private revs = new Map<number, Snapshot>();
  private rev: number;
  private readonly keep: number;

  /**
   * Revisions count up from boot time, so a `since` from before a reload or
   * restart never names one of this run's revisions — it gets the whole board.
   */
  constructor(keep: number = 8, base: number = Date.now()) {
    this.keep = keep;
    this.rev = Math.max(0, Math.floor(base));
  }

  /** Record a read. Returns the board's revision. */
  observe(board: BoardView): number {
    const snap = snapshot(board);
    const latest = this.revs.get(this.rev);
    if (latest && latest.sig === snap.sig) return this.rev;
    this.rev++;
    this.revs.set(this.rev, snap);
    for (const k of [...this.revs.keys()]) if (k <= this.rev - this.keep) this.revs.delete(k);
    return this.rev;
  }

  /**
   * Record a read and answer it: the delta since `since` when that revision
   * is still remembered and from the same folder, else the whole board.
   */
  read(board: BoardView, since?: number): (BoardView & { rev: number }) | BoardDelta {
    const prev = typeof since === "number" ? this.revs.get(since) : undefined;
    const rev = this.observe(board);
    if (!prev || prev.folder !== board.folder) return { rev, ...board };
    return { rev, since: since as number, ...diffBoard(prev, board) };
  }
}

/** Longest picture subject taken from a node's text. */
export const SUBJECT_MAX = 200;

/**
 * What `add_image` draws: the label the agent wrote, else the text written in
 * the node it names — a picture of what the user wrote, asked for in words.
 * Throws with a message an agent can act on.
 */
export function pictureSubject(label: string, near: string | undefined, nodes: readonly DeltaNode[]): string {
  const own = label.replace(/\s+/g, " ").trim();
  if (own) return own;
  if (!near) throw new Error("add_image needs a label, or `near`: the id of a node whose text to draw");
  const node = nodes.find((n) => n.id === near);
  if (!node) throw new Error(`no node "${near}" on the board — read it with get_board`);
  const text = node.text.replace(/\s+/g, " ").trim();
  if (!text) throw new Error(`node "${near}" has no text to draw — pass a label`);
  return text.length > SUBJECT_MAX ? `${text.slice(0, SUBJECT_MAX - 1)}…` : text;
}
