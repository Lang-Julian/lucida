/**
 * What an agent is doing on the board, while it does it.
 *
 * A short, bounded feed: every board API call, a status line the agent writes
 * (`narrate`), the pictures as they land, and what the user did with a
 * proposal. The board shows its tail; an agent reads it back with a cursor
 * (`events since=<seq>`), so it only ever receives what is new.
 *
 * Decisions ride on the same feed. An agent asks a question with a few
 * options; the user picks one, holds the countdown, or lets it run out. A
 * decision is only an answer — nothing on the board happens because of it.
 * Whatever the agent does next still arrives as a proposal the user keeps
 * with ⌘↵, so a countdown that runs out never keeps, deletes or sends
 * anything. And it only counts down when the agent said the choice is
 * reversible and named a default, and only while the board is on screen.
 *
 * Pure and dependency-free, so it is tested without a board.
 */

export type ActivityKind =
  /** a board API call started */
  | "call"
  /** … and finished */
  | "done"
  /** … and failed */
  | "fail"
  /** a step inside a long call (a picture landed) */
  | "step"
  /** a status line the agent wrote */
  | "say"
  /** the agent asked a decision */
  | "ask"
  /** a decision was answered, ran out, or was withdrawn */
  | "answer"
  /** the user did something the agent should know about */
  | "user";

export interface ActivityEvent {
  seq: number;
  /** epoch ms */
  t: number;
  kind: ActivityKind;
  text: string;
  /** the board method, for call / done / fail */
  method?: string;
  /** how long the call took */
  ms?: number;
  /** the decision, for ask / answer */
  decision?: string;
  /** where data left this Mac for the call, if it did */
  egress?: string;
  /** how the board words it in the user's language; agents read `text` */
  ui?: { key: string; vars?: Record<string, string | number> };
}

export type DecisionState = "open" | "held" | "chosen" | "timeout" | "withdrawn";

export interface Decision {
  id: string;
  question: string;
  options: string[];
  default: string | null;
  reversible: boolean;
  /** the countdown's length; null when it waits for a person */
  timeoutMs: number | null;
  /** when the countdown ends; null while it is not running */
  deadline: number | null;
  /** what was left of the countdown when the board went off screen */
  remaining: number | null;
  state: DecisionState;
  choice: string | null;
  by: "user" | "timer" | "agent" | null;
  /** why an asked-for countdown was not started */
  note: string | null;
  opened: number;
  closed: number | null;
}

export interface DecisionInput {
  question?: unknown;
  options?: unknown;
  default?: unknown;
  timeout_s?: unknown;
  reversible?: unknown;
}

/** The feed and its limits, all of them small on purpose. */
export const LIMITS = {
  /** events kept; an agent further behind gets the newest and a skip count */
  events: 200,
  /** one event's text */
  text: 160,
  question: 200,
  option: 60,
  minOptions: 2,
  maxOptions: 5,
  /** decisions waiting at once */
  open: 3,
  /** answered decisions remembered for lookup */
  closed: 20,
  /** countdown bounds, seconds */
  minTimer: 5,
  maxTimer: 120,
  /** most events in one read */
  page: 50,
  /** longest a read may wait for something new — under the board API's 20 s */
  wait: 15,
} as const;

/** One line, trimmed, never longer than `max`. */
export function clip(value: unknown, max: number): string {
  const s = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

const OPEN: ReadonlySet<DecisionState> = new Set(["open", "held"]);
export const isOpen = (d: Decision): boolean => OPEN.has(d.state);

export interface ActivityPage {
  /** the cursor to pass next time */
  seq: number;
  /** the cursor is from before a reload or restart: everything since is new, and the board may have changed */
  reset?: true;
  events: ActivityEvent[];
  /** events after the cursor that this page left out (too many, or already rotated out) */
  skipped: number;
  /** decisions still waiting */
  decisions: Decision[];
}

export class ActivityLog {
  private events: ActivityEvent[] = [];
  private head: number;
  /** where this feed's numbers start: boot time, so a cursor from an earlier run is recognised as one */
  private readonly base: number;
  /** tells this run's decision ids from an earlier run's */
  private readonly tag: string;
  private decisions = new Map<string, Decision>();
  private nextDecision = 1;
  private listeners = new Set<() => void>();
  private paused = false;
  /** board calls running right now */
  inflight = 0;

  private readonly now: () => number;

  constructor(now: () => number = () => Date.now(), base: number = now()) {
    this.now = now;
    this.base = Math.max(0, Math.floor(base));
    this.head = this.base;
    this.tag = (this.base % 46_656).toString(36);
  }

  /* ── feed ── */

  push(kind: ActivityKind, text: string, extra: Omit<Partial<ActivityEvent>, "seq" | "t" | "kind" | "text"> = {}): ActivityEvent {
    const e: ActivityEvent = { seq: ++this.head, t: this.now(), kind, text: clip(text, LIMITS.text) };
    if (extra.method) e.method = extra.method;
    if (typeof extra.ms === "number") e.ms = Math.round(extra.ms);
    if (extra.decision) e.decision = extra.decision;
    if (extra.egress) e.egress = extra.egress;
    if (extra.ui) e.ui = extra.ui;
    if (kind === "call") this.inflight++;
    if ((kind === "done" || kind === "fail") && this.inflight > 0) this.inflight--;
    this.events.push(e);
    if (this.events.length > LIMITS.events) this.events.splice(0, this.events.length - LIMITS.events);
    this.emit();
    return e;
  }

  /** The newest event's number; the boot base before the first. */
  get seq(): number {
    return this.head;
  }

  /** The last `n` events, oldest first. */
  tail(n: number): ActivityEvent[] {
    return this.events.slice(-Math.max(0, n));
  }

  /**
   * What happened after `since`, at most `limit` events. When more than that
   * is new, the newest are returned and the rest counted in `skipped` — a
   * status feed is read for where things stand, not as an audit log.
   */
  since(since: number, limit: number = 20): ActivityPage {
    this.tick();
    let cursor = Number.isFinite(since) ? Math.max(0, Math.floor(since)) : 0;
    // A cursor from an earlier run (lower than this run's start, but not 0) or
    // from nowhere (ahead of the feed) would hide this run's first events: start over.
    const reset = (cursor > 0 && cursor < this.base) || cursor > this.head;
    if (reset || cursor < this.base) cursor = this.base;
    const lim = Math.max(0, Math.min(LIMITS.page, Math.floor(limit)));
    const fresh = this.events.filter((e) => e.seq > cursor);
    // events after the cursor that already rotated out of the buffer
    const lost = Math.max(0, (this.events[0]?.seq ?? this.head + 1) - cursor - 1);
    const events = lim ? fresh.slice(-lim) : [];
    return {
      seq: this.head,
      ...(reset ? { reset: true as const } : {}),
      events,
      skipped: fresh.length - events.length + lost,
      decisions: this.waiting(),
    };
  }

  /* ── decisions ── */

  /** Open a decision. Throws with a message an agent can act on. */
  ask(input: DecisionInput): Decision {
    this.tick();
    const question = clip(input.question, LIMITS.question);
    if (!question) throw new Error("decide needs a question");
    const raw = Array.isArray(input.options) ? input.options : [];
    const options = [...new Set(raw.map((o) => clip(o, LIMITS.option)).filter(Boolean))];
    if (options.length < LIMITS.minOptions || options.length > LIMITS.maxOptions) {
      throw new Error(`decide needs ${LIMITS.minOptions} to ${LIMITS.maxOptions} different options`);
    }
    let def: string | null = null;
    if (input.default !== undefined && input.default !== null && input.default !== "") {
      def = clip(input.default, LIMITS.option);
      if (!options.includes(def)) throw new Error(`the default "${def}" is not one of the options`);
    }
    if (this.waiting().length >= LIMITS.open) {
      throw new Error(`${LIMITS.open} decisions are already waiting — let the user answer those first`);
    }

    const reversible = input.reversible === true;
    const asked = Number(input.timeout_s);
    let timeoutMs: number | null = null;
    let note: string | null = null;
    if (Number.isFinite(asked) && asked > 0) {
      if (!reversible) note = "no countdown: only a reversible choice can have one — this waits for the user";
      else if (!def) note = "no countdown: a countdown needs a default — this waits for the user";
      else timeoutMs = Math.round(Math.min(LIMITS.maxTimer, Math.max(LIMITS.minTimer, asked)) * 1000);
    }

    const t = this.now();
    const d: Decision = {
      id: `d${this.nextDecision++}${this.tag}`,
      question,
      options,
      default: def,
      reversible,
      timeoutMs,
      deadline: timeoutMs !== null && !this.paused ? t + timeoutMs : null,
      remaining: timeoutMs !== null && this.paused ? timeoutMs : null,
      state: "open",
      choice: null,
      by: null,
      note,
      opened: t,
      closed: null,
    };
    this.decisions.set(d.id, d);
    this.push("ask", question, { decision: d.id });
    return d;
  }

  /** The user picks an option. Late clicks on a closed decision change nothing. */
  answer(id: string, choice: string): Decision {
    const d = this.need(id);
    if (!isOpen(d)) return d;
    if (!d.options.includes(choice)) throw new Error(`"${choice}" is not one of the options`);
    this.close(d, "chosen", choice, "user");
    return d;
  }

  /** Stop the countdown: the user wants to think. The decision waits for them. */
  hold(id: string): Decision {
    const d = this.need(id);
    if (d.state !== "open" || d.timeoutMs === null) return d;
    d.state = "held";
    d.deadline = null;
    d.remaining = null;
    this.push("user", `holds the countdown: ${d.question}`, { decision: d.id, ui: { key: "held" } });
    return d;
  }

  /** The agent no longer needs the answer. */
  withdraw(id: string): Decision {
    const d = this.need(id);
    if (isOpen(d)) this.close(d, "withdrawn", null, "agent");
    return d;
  }

  get(id: string): Decision | undefined {
    this.tick();
    return this.decisions.get(id);
  }

  /** Decisions still waiting, oldest first. */
  waiting(): Decision[] {
    return [...this.decisions.values()].filter(isOpen);
  }

  /** Close every countdown that has run out. Returns the ones it closed. */
  tick(): Decision[] {
    if (this.paused) return [];
    const t = this.now();
    const out: Decision[] = [];
    for (const d of this.decisions.values()) {
      if (d.state === "open" && d.deadline !== null && d.deadline <= t) {
        this.close(d, "timeout", d.default, "timer");
        out.push(d);
      }
    }
    return out;
  }

  /** Milliseconds left on a running countdown, else null. */
  left(d: Decision): number | null {
    if (d.state !== "open") return null;
    if (d.deadline !== null) return Math.max(0, d.deadline - this.now());
    return d.remaining;
  }

  /**
   * The board went off screen (or came back). A countdown only runs while
   * the user can see it, so nothing is decided behind their back.
   */
  setVisible(visible: boolean): void {
    if (visible === !this.paused) return;
    const t = this.now();
    if (!visible) {
      this.tick();
      for (const d of this.decisions.values()) {
        if (d.state === "open" && d.deadline !== null) {
          d.remaining = Math.max(0, d.deadline - t);
          d.deadline = null;
        }
      }
      this.paused = true;
    } else {
      this.paused = false;
      for (const d of this.decisions.values()) {
        if (d.state === "open" && d.remaining !== null) {
          d.deadline = t + d.remaining;
          d.remaining = null;
        }
      }
    }
    this.emit();
  }

  /* ── waiting for news ── */

  subscribe(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }

  /**
   * Resolve once `done()` holds, or after `ms`. Countdowns are checked while
   * waiting, so a decision that runs out ends the wait even with no window
   * drawing it.
   */
  waitFor(done: () => boolean, ms: number): Promise<void> {
    this.tick();
    if (done() || ms <= 0) return Promise.resolve();
    return new Promise((resolve) => {
      let finished = false;
      const finish = () => {
        if (finished) return;
        finished = true;
        off();
        clearInterval(poll);
        clearTimeout(timer);
        resolve();
      };
      const off = this.subscribe(() => {
        if (done()) finish();
      });
      const poll = setInterval(() => {
        this.tick();
        if (done()) finish();
      }, 200);
      const timer = setTimeout(finish, ms);
    });
  }

  private close(d: Decision, state: DecisionState, choice: string | null, by: "user" | "timer" | "agent"): void {
    d.state = state;
    d.choice = choice;
    d.by = by;
    d.deadline = null;
    d.remaining = null;
    d.closed = this.now();
    const text =
      state === "withdrawn"
        ? `withdrawn: ${d.question}`
        : state === "timeout"
          ? `${choice} (default, nobody objected in ${Math.round((d.timeoutMs ?? 0) / 1000)} s)`
          : `${choice} (chosen by the ${by})`;
    const ui = state === "withdrawn" ? { key: "withdrawn" } : { key: state === "timeout" ? "timeout" : "chosen", vars: { choice: choice ?? "" } };
    this.push("answer", text, { decision: d.id, ui });
    const closed = [...this.decisions.values()].filter((x) => !isOpen(x));
    for (const x of closed.slice(0, Math.max(0, closed.length - LIMITS.closed))) this.decisions.delete(x.id);
  }

  private need(id: string): Decision {
    const d = this.decisions.get(id);
    if (!d) throw new Error(`no decision "${id}"`);
    return d;
  }

  private emit(): void {
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch {
        // a listener's failure is its own
      }
    }
  }
}

/** The one feed of this window: the board API writes it, the board shows it. */
export const activity = new ActivityLog();

/** A decision as an agent reads it: no clocks, just what it needs. */
export function decisionWire(log: ActivityLog, d: Decision) {
  const left = log.left(d);
  return {
    id: d.id,
    question: d.question,
    options: d.options,
    ...(d.default ? { default: d.default } : {}),
    state: d.state,
    ...(d.choice !== null ? { choice: d.choice, by: d.by } : {}),
    ...(left !== null ? { left_s: Math.ceil(left / 1000) } : {}),
    ...(d.note ? { note: d.note } : {}),
  };
}

/** An event as an agent reads it. */
export function eventWire(e: ActivityEvent) {
  return {
    seq: e.seq,
    kind: e.kind,
    text: e.text,
    ...(e.method ? { method: e.method } : {}),
    ...(e.ms !== undefined ? { ms: e.ms } : {}),
    ...(e.decision ? { decision: e.decision } : {}),
    ...(e.egress ? { egress: e.egress } : {}),
  };
}

const num = (v: unknown): number | undefined => {
  const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : undefined;
};
/** Seconds a read may wait, bounded under the board API's 20 s. */
const waitMs = (v: unknown): number => Math.round(Math.max(0, Math.min(LIMITS.wait, num(v) ?? 0)) * 1000);
const word = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

/** The board API methods that live on the feed alone. */
export const FEED_METHODS = ["events", "narrate", "decide"] as const;

/**
 * Answer `events`, `narrate` or `decide` from a feed. The board API runs it
 * in the window; tests run it against a fixture — the same code either way.
 */
export async function feedCall(log: ActivityLog, method: string, p: Record<string, unknown>): Promise<unknown> {
  switch (method) {
    case "events": {
      // `since` omitted: only the cursor, so a client can start reading from now.
      const since = num(p.since);
      if (since === undefined) return { seq: log.seq, events: [], decisions: log.waiting().map((d) => decisionWire(log, d)) };
      await log.waitFor(() => log.seq > since || since > log.seq, waitMs(p.wait_s));
      const page = log.since(since, num(p.limit) ?? 20);
      return {
        seq: page.seq,
        ...(page.reset ? { reset: true } : {}),
        events: page.events.map(eventWire),
        ...(page.skipped ? { skipped: page.skipped } : {}),
        decisions: page.decisions.map((d) => decisionWire(log, d)),
        busy: log.inflight,
      };
    }
    case "narrate": {
      const text = word(p.text);
      if (!text) throw new Error("narrate needs a text");
      return { seq: log.push("say", text).seq };
    }
    case "decide": {
      const withdraw = word(p.withdraw);
      if (withdraw) return decisionWire(log, log.withdraw(withdraw));
      const check = word(p.check);
      const d = check ? log.get(check) : log.ask(p);
      if (!d) throw new Error(`no decision "${check}"`);
      await log.waitFor(() => !isOpen(d), waitMs(p.wait_s));
      return decisionWire(log, d);
    }
    default:
      throw new Error(`"${method}" is not a feed method`);
  }
}
