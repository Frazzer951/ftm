/// How long ago `since` (milliseconds) was, in one unit: `now` under a minute, then minutes, hours and days.
export function elapsed(since: number, now: number): string {
  const minutes = Math.floor(Math.max(0, now - since) / 60_000);
  if (minutes < 1) return "now";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  return hours < 24 ? `${hours}h` : `${Math.floor(hours / 24)}d`;
}

/// ftmd's RFC 3339 time as milliseconds, or null when it is missing or unreadable.
export function parseSince(since: string | null | undefined): number | null {
  const at = since ? Date.parse(since) : Number.NaN;
  return Number.isNaN(at) ? null : at;
}
