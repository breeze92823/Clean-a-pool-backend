// Small number guards shared by the server's handlers.
export function finite(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}
export function clampInt(v: number, max: number, min = 0): number {
  return Math.min(max, Math.max(min, Math.floor(v)));
}
