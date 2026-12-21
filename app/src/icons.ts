// The app's icons: 16-unit stroke drawings in the current color, so the theme colors them.

const PATHS = {
  plus: '<path d="M8 3v10M3 8h10"/>',
  minus: '<path d="M3 8h10"/>',
  close: '<path d="M4 4l8 8M12 4l-8 8"/>',
  check: '<path d="M3.5 8.5l3 3 6-7"/>',
  settings: '<path d="M2 5h7M12.5 5H14M2 11h1.5M7 11h7"/><circle cx="10.7" cy="5" r="1.8"/><circle cx="5.2" cy="11" r="1.8"/>',
  sort: '<path d="M5 3v10M2.5 10.5L5 13l2.5-2.5M11 13V3M8.5 5.5L11 3l2.5 2.5"/>',
  play: '<path d="M5 3.5v9l7-4.5z"/>',
  "chevron-down": '<path d="M4 6l4 4 4-4"/>',
  "chevron-right": '<path d="M6 4l4 4-4 4"/>',
  "hide-right": '<path d="M4 4l4 4-4 4M9 4l4 4-4 4"/>',
  more: '<path d="M3.5 8v.1M8 8v.1M12.5 8v.1"/>',
  combine: '<path d="M2.5 6h11v7h-11zM2.5 6V3h5v3"/>',
  stack: '<path d="M2.5 2.5h11v4h-11zM2.5 9.5h11v4h-11z"/>',
  folder: '<path d="M2 12.5v-9h4l1.5 2H14v7z"/>',
  file: '<path d="M4 2h5.5L12.5 5v9H4zM9.5 2v3h3"/>',
  external: '<path d="M9 2.5h4.5V7M13.5 2.5l-6 6M12 9.5v3.5H3V4h3.5"/>',
  flag: '<path d="M4 14V2.5M4 3h8l-2 3 2 3H4"/>',
  tasks: '<path d="M2.5 4.5l1.2 1.2L6 3.4M8.5 4.8H14M2.5 10.5l1.2 1.2L6 9.4M8.5 10.8H14"/>',
  pr: '<circle cx="4" cy="3.8" r="1.6"/><circle cx="4" cy="12.2" r="1.6"/><circle cx="12" cy="12.2" r="1.6"/><path d="M4 5.4v5.2M12 10.6V6.5a2 2 0 0 0-2-2H8"/>',
  "pr-draft":
    '<circle cx="4" cy="3.8" r="1.6"/><circle cx="4" cy="12.2" r="1.6"/><circle cx="12" cy="12.2" r="1.6"/><path d="M4 5.4v5.2M12 4v.1M12 7.5v.1"/>',
  "pr-merged":
    '<circle cx="4" cy="3.8" r="1.6"/><circle cx="4" cy="12.2" r="1.6"/><circle cx="12" cy="8.5" r="1.6"/><path d="M4 5.4v5.2M4 5.4c.3 2 2 3.1 6.4 3.1"/>',
  "pr-closed":
    '<circle cx="4" cy="3.8" r="1.6"/><circle cx="4" cy="12.2" r="1.6"/><circle cx="12" cy="12.2" r="1.6"/><path d="M4 5.4v5.2M12 10.6V8M10.3 2.5l3.4 3.4M13.7 2.5l-3.4 3.4"/>',
  terminal: '<path d="M3 5l3 3-3 3M8.5 11.5H13"/>',
  needs_input: '<circle cx="8" cy="8" r="6.5" fill="currentColor"/><path class="cut" d="M8 4.6v4M8 11.2v.1"/>',
  unseen: '<circle cx="8" cy="8" r="4" fill="currentColor"/>',
  working: '<circle cx="8" cy="8" r="5.5" opacity=".3"/><path d="M8 2.5a5.5 5.5 0 0 1 5.5 5.5"/>',
  idle: '<circle cx="8" cy="8" r="4"/>',
  done: '<path d="M3.5 8.5l3 3 6-7"/>',
  failed: '<path d="M4.5 4.5l7 7M11.5 4.5l-7 7"/>',
  starting: '<path d="M3.5 8v.1M8 8v.1M12.5 8v.1"/>',
  unknown: '<circle cx="8" cy="8" r="5.5" stroke-dasharray="2 2.9"/>',
};

export type IconName = keyof typeof PATHS;

const WIDTHS: Partial<Record<IconName, number>> = {
  needs_input: 1.8,
  working: 2,
  idle: 1.6,
  done: 1.7,
  failed: 1.8,
  starting: 2.6,
  more: 2,
};

export function iconSvg(name: IconName, size = 14): string {
  return `<svg class="icon" viewBox="0 0 16 16" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="${WIDTHS[name] ?? 1.5}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${PATHS[name]}</svg>`;
}

export function icon(name: IconName, size?: number): Element {
  const holder = document.createElement("template");
  holder.innerHTML = iconSvg(name, size);
  return holder.content.firstElementChild as Element;
}

/// The icon a workspace state draws; a status this app does not know draws as unknown.
export const stateIcon = (state: string): IconName =>
  ["terminal", "needs_input", "unseen", "working", "idle", "done", "failed", "starting"].includes(state)
    ? (state as IconName)
    : "unknown";

/// A workspace's status mark, colored by its `state-*` class.
export function statusMark(dot: { state: string; title: string }, size?: number): HTMLElement {
  const mark = document.createElement("span");
  mark.className = `dot state-${stateIcon(dot.state)}`;
  mark.title = dot.title;
  mark.setAttribute("role", "img");
  mark.setAttribute("aria-label", dot.title);
  mark.append(icon(stateIcon(dot.state), size));
  return mark;
}

export function iconButton(name: IconName, label: string, className = "", size?: number): HTMLButtonElement {
  const button = document.createElement("button");
  button.type = "button";
  button.className = `icon-button ${className}`.trim();
  button.title = label;
  button.setAttribute("aria-label", label);
  button.append(icon(name, size));
  return button;
}
