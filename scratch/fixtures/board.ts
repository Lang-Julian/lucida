/**
 * A fictional board as `get_board` reports it — a mid-sized process diagram
 * (36 nodes, 40 arrows, 6 pictures) with made-up words. Never a real board.
 */
import type { BoardView } from "../../src/lib/boardDelta.ts";

const STEPS = [
  "Intake form", "Check address", "Score risk", "Ask for documents", "Review documents", "Approve",
  "Decline", "Send contract", "Sign", "Archive", "Notify team", "Close case",
];

export function demoBoard(): BoardView {
  const nodes: BoardView["nodes"] = [];
  for (let lane = 0; lane < 3; lane++) {
    STEPS.forEach((s, i) => {
      nodes.push({
        id: `n${lane}-${i}-aZ3kQ9`,
        type: i === 2 || i === 5 ? "diamond" : "rectangle",
        text: lane ? `${s} (${["north", "south"][lane - 1]})` : s,
        x: 120 + i * 260,
        y: 80 + lane * 320,
        w: 200,
        h: i === 2 || i === 5 ? 120 : 80,
      });
    });
  }
  const edges: BoardView["edges"] = [];
  for (let lane = 0; lane < 3; lane++) {
    for (let i = 0; i < STEPS.length - 1; i++) {
      edges.push({ from: `n${lane}-${i}-aZ3kQ9`, to: `n${lane}-${i + 1}-aZ3kQ9`, ...(i === 5 ? { label: "yes" } : {}) });
    }
  }
  edges.push({ from: "n0-2-aZ3kQ9", to: "n1-2-aZ3kQ9", label: "high risk" });
  edges.push({ from: "n1-5-aZ3kQ9", to: "n2-5-aZ3kQ9", label: "escalate" });
  edges.push({ from: "n2-11-aZ3kQ9", to: "n0-11-aZ3kQ9" });
  edges.push({ from: "n0-6-aZ3kQ9", to: "n0-11-aZ3kQ9", label: "no" });
  edges.push({ from: "n1-6-aZ3kQ9", to: "n1-11-aZ3kQ9", label: "no" });
  edges.push({ from: "n2-6-aZ3kQ9", to: "n2-11-aZ3kQ9", label: "no" });
  edges.push({ from: "n0-9-aZ3kQ9", to: "n2-9-aZ3kQ9" });
  const images: BoardView["images"] = ["a clipboard", "a magnifying glass", "a scale", "a stack of papers", "a pen over a contract", "a filing cabinet"].map(
    (subject, i) => ({ id: `img-${i}-Qp2x`, subject, x: 120 + i * 520, y: 1100, w: 240, h: 240 }),
  );
  return {
    folder: "/tmp/lucida-fixture",
    project: "lucida-fixture",
    intent: "Onboarding a customer, from form to archive",
    pictures: "unavailable — no OpenRouter key in Lucida",
    nodes,
    edges,
    images,
    proposed: 0,
    viewport: { x: -40, y: -20, width: 1440, height: 900 },
  };
}
