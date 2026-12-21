// Theme color math, kept free of DOM use so it can be checked outside the app.

export function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function mix(a: string, b: string, t: number): string {
  const [x, y] = [rgb(a), rgb(b)];
  return "#" + x.map((v, i) => Math.round(v + (y[i] - v) * t).toString(16).padStart(2, "0")).join("");
}

export function luminance(hex: string): number {
  const [r, g, b] = rgb(hex).map((v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

export const contrast = (a: string, b: string) => {
  const [l1, l2] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (l1 + 0.05) / (l2 + 0.05);
};

/// Moves `color` toward `toward` until it reads against `bg`, for status dots on themes with dim palettes.
export function readable(color: string, bg: string, toward: string, min = 2.5): string {
  for (let t = 0; t <= 1; t += 0.1) {
    const c = mix(color, toward, t);
    if (contrast(c, bg) >= min) return c;
  }
  return toward;
}

/// The named colors a workspace's sidebar row can take, as ftmd accepts them, in sort order. Fixed rather than taken
/// from the theme: a theme's blue, magenta and their mixes can come out nearly the same, and each name should look like
/// itself on every theme.
export const WORKSPACE_PALETTE: Record<string, string> = {
  red: "#ff4245",
  orange: "#ff8c00",
  yellow: "#ffd600",
  green: "#30d158",
  cyan: "#40c8e0",
  blue: "#0091ff",
  purple: "#bf5af2",
  pink: "#ff6482",
  gray: "#98989d",
};
export const WORKSPACE_COLORS = Object.keys(WORKSPACE_PALETTE);

/// What a spawn from a folder sends as its color: the folder's own choice, else the app's setting; `none` or an
/// empty setting sends none, and `random` goes to ftmd as is so each spawn gets its own.
export function folderSpawnColor(folderColor: string | null | undefined, setting: string): string | null {
  const color = folderColor || setting;
  return !color || color === "none" ? null : color;
}

/// The CSS background of a chip standing for a color choice: `random` as a color wheel.
export const chipBackground = (color: string) =>
  color === "random"
    ? "conic-gradient(#ff4245, #ffd600, #30d158, #40c8e0, #0091ff, #bf5af2, #ff4245)"
    : (WORKSPACE_PALETTE[color] ?? color);

/// The `#rrggbb` a color picker starts from for a workspace's `color`: a palette name's fixed color, the hex itself,
/// or blue when it has none.
export function pickerColor(color: string | null | undefined): string {
  if (!color) return WORKSPACE_PALETTE.blue;
  if (WORKSPACE_PALETTE[color]) return WORKSPACE_PALETTE[color];
  return /^#[0-9a-f]{6}$/i.test(color) ? color.toLowerCase() : WORKSPACE_PALETTE.blue;
}

/// The app chrome's CSS variables for a theme. The sidebar is a little darker than the terminal, the selected row a
/// neutral step toward the foreground, and the accent and status colors come from the palette. Text is moved toward
/// black or white until it reads at 4.5:1 on the background closest to it (the
/// selected row, the needs-input row or a dialog); icons until 3:1.
export function chromeColors(bg: string, fg: string, p: string[]): { vars: Record<string, string>; dark: boolean } {
  const dark = luminance(bg) < 0.4;
  const ink = dark ? "#ffffff" : "#000000";
  const sidebar = mix(bg, "#000000", dark ? 0.18 : 0.05);
  const selected = mix(sidebar, fg, dark ? 0.1 : 0.08);
  const alert = mix(sidebar, p[1], dark ? 0.12 : 0.08);
  const surface = mix(bg, fg, dark ? 0.06 : 0.03);
  const closest = [selected, alert, surface].sort((a, b) => contrast(ink, a) - contrast(ink, b))[0];
  const text = (color: string) => readable(color, closest, ink, 4.5);
  const mark = (color: string) => readable(color, closest, ink, 3);
  const vars: Record<string, string> = {
    "--bg": bg,
    "--sidebar": sidebar,
    "--surface": surface,
    "--hover": mix(sidebar, fg, 0.05),
    "--selected": selected,
    "--button": mix(bg, fg, 0.08),
    "--button-hover": mix(bg, fg, 0.13),
    "--alert": alert,
    "--border": mix(bg, fg, 0.09),
    "--border-strong": mix(bg, fg, 0.2),
    "--text": text(mix(fg, bg, 0.1)),
    "--text-strong": text(fg),
    "--muted": text(mix(fg, bg, 0.35)),
    "--accent": mark(p[4]),
    "--link": text(p[4]),
    "--danger": text(p[1]),
    "--warning": text(p[3]),
    "--success": mark(p[2]),
    "--merged": mark(p[5]),
    "--status-starting": mark(p[4]),
    "--status-working": mark(p[2]),
    "--status-needs-input": text(p[1]),
    "--status-idle": mark(p[8]),
    "--status-done": text(mix(fg, bg, 0.35)),
    "--status-unseen": mark(p[3]),
  };
  return { vars, dark };
}
