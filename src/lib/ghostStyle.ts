/**
 * How strongly a not-yet-accepted suggestion or agent proposal ("ghost") is
 * drawn. Excalidraw draws dark mode by inverting the light canvas, and the
 * light mode's 35 % then reads at less than half the contrast (APCA Lc ≈ 18
 * against ≈ 40). Dark mode gets its own value with the same perceived strength.
 * A ghost is never saved, and keeping one restores full strength, so this only
 * changes how a proposal looks while it waits.
 */
export const GHOST_OPACITY = { light: 35, dark: 65 } as const;

export type GhostTheme = keyof typeof GHOST_OPACITY;

export function ghostOpacity(theme: GhostTheme): number {
  return GHOST_OPACITY[theme] ?? GHOST_OPACITY.light;
}

interface Styled {
  opacity: number;
  customData?: Record<string, unknown>;
}

/**
 * The ghosts on the board redrawn for a theme, or null when none needs it.
 * A poster keeps its own strength (it carries `lucidaOrig`); solid elements
 * and loading placeholders are never touched.
 */
export function restyleGhosts<T extends Styled>(elements: readonly T[], theme: GhostTheme): T[] | null {
  const want = ghostOpacity(theme);
  let changed = false;
  const out = elements.map((e) => {
    if (e.customData?.lucidaGhost !== true || e.customData.lucidaOrig || e.opacity === want) return e;
    changed = true;
    return { ...e, opacity: want };
  });
  return changed ? out : null;
}
