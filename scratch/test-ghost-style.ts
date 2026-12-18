/**
 * Proposal ("ghost") strength per theme. Excalidraw's dark mode inverts the
 * light canvas (invert 93 %, hue-rotate 180°), so the dark result is modelled
 * here exactly as it is drawn, and compared with APCA — the contrast model that
 * holds for light text on dark. Run: `tsx scratch/test-ghost-style.ts`.
 */
import { GHOST_OPACITY, ghostOpacity, restyleGhosts } from "../src/lib/ghostStyle.ts";

let failures = 0;
function check(name: string, cond: boolean, extra = "") {
  if (!cond) failures++;
  console.log(`${cond ? "✅" : "❌"} ${name}${extra ? " — " + extra : ""}`);
}

const INK = 0x1e; // Excalidraw's default stroke, #1e1e1e
const PAPER = 0xff;
/** A grey drawn at `opacity` % on white, as the light canvas holds it. */
const onPaper = (opacity: number, ink = INK) => (opacity / 100) * ink + (1 - opacity / 100) * PAPER;
/** The same pixel after Excalidraw's dark-mode filter (hue-rotate leaves grey alone). */
const inverted = (v: number) => v * 0.07 + (255 - v) * 0.93;
const Y = (v: number) => Math.pow(v / 255, 2.4);
/** APCA 0.0.98G lightness contrast, magnitude. */
function apca(text: number, bg: number): number {
  const clamp = (y: number) => (y < 0.022 ? y + Math.pow(0.022 - y, 1.414) : y);
  const yt = clamp(Y(text));
  const yb = clamp(Y(bg));
  const s = yb > yt ? (Math.pow(yb, 0.56) - Math.pow(yt, 0.57)) * 1.14 : (Math.pow(yb, 0.65) - Math.pow(yt, 0.62)) * 1.14;
  if (Math.abs(s) < 0.1) return 0;
  return Math.abs((s > 0 ? s - 0.027 : s + 0.027) * 100);
}
const lc = (theme: "light" | "dark", opacity: number) => {
  const fg = onPaper(opacity);
  return theme === "light" ? apca(fg, PAPER) : apca(inverted(fg), inverted(PAPER));
};

/* ── look ── */
check("light mode is unchanged: 35 %", GHOST_OPACITY.light === 35 && ghostOpacity("light") === 35);
const before = lc("dark", 35);
const light = lc("light", ghostOpacity("light"));
const dark = lc("dark", ghostOpacity("dark"));
check("the defect: 35 % in dark reads at under half of light", before < light / 2, `Lc ${before.toFixed(1)} vs ${light.toFixed(1)}`);
check("dark now reads as strong as light (±5 Lc)", Math.abs(dark - light) <= 5, `Lc ${dark.toFixed(1)} vs ${light.toFixed(1)}`);
check("dark proposal stays well below solid ink", dark < lc("dark", 100) - 30, `Lc ${dark.toFixed(1)} vs solid ${lc("dark", 100).toFixed(1)}`);
check("dark proposal clears the non-text floor (Lc 30)", dark >= 30);
check("an unknown theme falls back to light", ghostOpacity("sepia" as never) === 35);

/* ── restyle on a theme switch ── */
type El = { id: string; opacity: number; customData?: Record<string, unknown> };
const board: El[] = [
  { id: "solid", opacity: 100 },
  { id: "solid-faint", opacity: 35 },
  { id: "agent", opacity: 35, customData: { lucidaGhost: true, lucidaSource: "agent", lucidaProposal: "p1" } },
  { id: "suggestion", opacity: 35, customData: { lucidaGhost: true, lucidaSource: "auto" } },
  { id: "poster", opacity: 100, customData: { lucidaGhost: true, lucidaSource: "agent", lucidaOrig: { opacity: 100 } } },
  { id: "kept", opacity: 100, customData: { lucidaGhost: false, lucidaSource: "agent" } },
  { id: "loading", opacity: 15, customData: { lucidaPending: 0 } },
];
const toDark = restyleGhosts(board, "dark")!;
const by = (els: El[], id: string) => els.find((e) => e.id === id)!;
check("to dark: agent proposal and suggestion follow", by(toDark, "agent").opacity === 65 && by(toDark, "suggestion").opacity === 65);
check("to dark: solid, kept, poster and placeholders untouched", ["solid", "solid-faint", "poster", "kept", "loading"].every((id) => by(toDark, id) === by(board, id)));
check("to dark: proposal identity kept", JSON.stringify(by(toDark, "agent").customData) === JSON.stringify(by(board, "agent").customData));
check("to dark: order and count kept", toDark.map((e) => e.id).join() === board.map((e) => e.id).join());
check("already dark: nothing to do", restyleGhosts(toDark, "dark") === null);
const back = restyleGhosts(toDark, "light")!;
check("back to light: the original 35 %", by(back, "agent").opacity === 35 && by(back, "suggestion").opacity === 35);
check("no ghosts: nothing to do", restyleGhosts([board[0], board[5]], "dark") === null);
check("input never mutated", by(board, "agent").opacity === 35);

console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
