/**
 * What the agent is doing, on the board while it does it: the last few
 * steps of its work, and any question it asked.
 *
 * A question can carry a countdown — only when the agent marked the choice
 * reversible and named a default (./activity enforces both). "Hold" stops it
 * and the question waits for the user. A countdown that runs out answers the
 * question with the default and nothing else: what the agent then draws is a
 * proposal like any other, kept only with ⌘↵. The countdown pauses while
 * Lucida is not visible, so nothing is decided while nobody is looking.
 */
import { useEffect, useReducer, useState } from "react";
import { activity, type ActivityEvent, type Decision } from "../lib/activity";
import type { Strings } from "../lib/i18n";

/** How long the feed stays up after the agent's last step. */
const SHOW_MS = 12_000;
/** Lines of the feed on screen. */
const LINES = 3;

function seconds(ms: number): string {
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(ms < 10_000 ? 1 : 0)} s`;
}

function lineText(e: ActivityEvent, A: Strings["agent"]): string {
  const v = e.ui?.vars ?? {};
  const s = (k: string) => String(v[k] ?? "");
  const n = (k: string) => Number(v[k] ?? 0);
  switch (e.ui?.key) {
    case "picture":
      return A.picture(n("n"), n("of"), s("subject"));
    case "pictureFailed":
      return A.pictureFailed(n("n"), n("of"), s("subject"));
    case "kept":
      return A.kept(s("title"));
    case "discarded":
      return A.discarded(s("title"));
    case "held":
      return A.heldNote;
    case "chosen":
      return A.chosen(s("choice"));
    case "timeout":
      return A.timeout(s("choice"));
    case "withdrawn":
      return A.withdrawn;
  }
  const label = e.method ? (A.methods[e.method] ?? e.method.replace(/_/g, " ")) : "";
  if (e.kind === "call") return `${label} …`;
  if (e.kind === "done" || (e.kind === "step" && e.method === "get_board")) return label;
  if (e.kind === "fail") return `${label}: ${e.text.slice(e.text.indexOf(":") + 1).trim()}`;
  return e.text;
}

function DecisionCard({ d, A }: { d: Decision; A: Strings["agent"] }) {
  const left = activity.left(d);
  const counting = d.state === "open" && d.timeoutMs !== null && left !== null;
  const running = counting && d.deadline !== null;
  const qid = `agent-decision-${d.id}`;
  return (
    <div className="agent-activity__decision" role="group" aria-labelledby={qid}>
      <p id={qid} className="agent-activity__question">
        {d.question}
      </p>
      <div className="agent-activity__options">
        {d.options.map((o) => (
          <button
            key={o}
            type="button"
            className={`agent-activity__option${o === d.default ? " agent-activity__option--default" : ""}`}
            onClick={() => activity.answer(d.id, o)}
          >
            {o}
            {o === d.default && <span className="agent-activity__tag">{A.defaultTag}</span>}
          </button>
        ))}
      </div>
      <div className="agent-activity__foot">
        {counting && d.timeoutMs ? (
          <>
            <span className="agent-activity__count" title={running ? undefined : A.paused}>
              {A.countdown(Math.ceil((left ?? 0) / 1000), d.default ?? "")}
            </span>
            <button type="button" className="agent-activity__hold" onClick={() => activity.hold(d.id)} title={A.holdTitle}>
              {A.hold}
            </button>
            <span className="agent-activity__bar" aria-hidden="true">
              <i style={{ width: `${Math.max(0, Math.min(100, ((left ?? 0) / d.timeoutMs) * 100))}%` }} />
            </span>
          </>
        ) : (
          <span className="agent-activity__count">{d.state === "held" ? A.held : A.waiting}</span>
        )}
      </div>
    </div>
  );
}

export default function AgentActivity({ T }: { T: Strings }) {
  const A = T.agent;
  const [, refresh] = useReducer((n: number) => n + 1, 0);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => activity.subscribe(refresh), []);

  // A countdown runs only while the board can be seen.
  useEffect(() => {
    const sync = () => activity.setVisible(!document.hidden);
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => document.removeEventListener("visibilitychange", sync);
  }, []);

  const waiting = activity.waiting();
  const tail = activity.tail(LINES);
  const last = tail[tail.length - 1];
  const busy = activity.inflight > 0;
  const live = busy || waiting.length > 0 || (!!last && now - last.t < SHOW_MS);

  // Tick only while something is on screen; an idle board costs nothing.
  useEffect(() => {
    if (!live) return;
    const id = window.setInterval(() => {
      activity.tick();
      setNow(Date.now());
    }, 250);
    return () => window.clearInterval(id);
  }, [live]);

  if (!live) return null;
  return (
    <aside className="agent-activity" aria-label={A.title}>
      {tail.length > 0 && (
        <div className="agent-activity__feed" role="status" aria-live="polite">
          <div className="agent-activity__head">
            <i className={busy ? "agent-activity__dot agent-activity__dot--busy" : "agent-activity__dot"} aria-hidden="true" />
            {busy ? A.working : A.title}
          </div>
          {tail.map((e) => (
            <div key={e.seq} className={`agent-activity__line agent-activity__line--${e.kind}`}>
              <span className="agent-activity__text">{lineText(e, A)}</span>
              {e.egress && (
                <span className="agent-activity__egress" title={A.egress(e.egress)}>
                  ↗ {e.egress}
                </span>
              )}
              {e.ms !== undefined && <span className="agent-activity__ms">{seconds(e.ms)}</span>}
            </div>
          ))}
        </div>
      )}
      {waiting.map((d) => (
        <DecisionCard key={d.id} d={d} A={A} />
      ))}
    </aside>
  );
}
