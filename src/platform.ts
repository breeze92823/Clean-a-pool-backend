// Everything this server reports to Boxity: profile stats, leaderboards, Game Ribbons (badges)
// and event knobs. All of it is a no-op without hosting's BLOXITY_REPORT_TOKEN. Nothing here
// touches Gems. The numbers come from the players' saved progress; the economy is
// client-authoritative, so they are only bounded, not proven.
import { boxity, hosted, reporting } from "./boxity.js";
import type { PlayerDoc } from "./db.js";

const REPORT_EVERY_MS = 60_000;
const PASS_XP_PER_TIER = 300; // client lobby/data.js PASS.xpPerTier
const PASS_TIERS = 50;

type Progress = Partial<PlayerDoc>;
const stat = (p: Progress, key: string) => Number(p.stats?.[key]) || 0;
const size = (m?: Record<string, unknown>) => Object.keys(m ?? {}).length;

// --- Leaderboards (the client declares the same ids, src/platform.js) ----------------------------
export const BOARDS = [
  { id: "coins", label: "Coins", mode: "latest", format: "compact" },
  { id: "pass_xp", label: "Pass XP", mode: "best", format: "compact" },
  { id: "dirt", label: "Dirt Cleaned", mode: "best", format: "compact" },
  { id: "restores", label: "Pools Restored", mode: "best", format: "number" },
  { id: "fastest", label: "Fastest Clear", mode: "best", order: "asc", format: "time" },
] as const;
const SCORE: Record<(typeof BOARDS)[number]["id"], (p: Progress) => number> = {
  coins: (p) => Math.floor(p.coins ?? 0),
  pass_xp: (p) => Math.floor(p.passXP ?? 0),
  dirt: (p) => Math.floor(stat(p, "dirt")),
  restores: (p) => Math.floor(stat(p, "restores")),
  fastest: (p) => Math.round(stat(p, "best") * 1000), // ms; 0 = no finished job yet
};

// --- Profile stats ("Only in this game"). A value over its type's limit is left out. -------------
export const STATS = [
  { key: "coins", label: "Coins", type: "currency", max: 1e12, get: SCORE.coins },
  { key: "wins", label: "Wins", type: "number", max: 1e9, get: (p: Progress) => Math.floor(p.wins ?? 0) },
  { key: "pass_level", label: "Pass Level", type: "number", max: PASS_TIERS, get: (p: Progress) => Math.min(PASS_TIERS, Math.floor((p.passXP ?? 0) / PASS_XP_PER_TIER)) },
  { key: "pools_restored", label: "Pools Restored", type: "number", max: 1e9, get: SCORE.restores },
  { key: "dirt_cleaned", label: "Dirt Cleaned", type: "number", max: 1e9, get: SCORE.dirt },
] as const;

// --- Game Ribbons. Keys are permanent. ----------------------------------------------------------
export const BADGES = [
  { key: "first_clean", name: "First Splash", description: "Restore your first pool.", icon: "💧", rarity: "common", earned: (p: Progress) => stat(p, "restores") >= 1 },
  { key: "pool_pro", name: "Pool Pro", description: "Restore 10 pools.", icon: "🧽", rarity: "uncommon", earned: (p: Progress) => stat(p, "restores") >= 10 },
  { key: "robot_friend", name: "Robot Friend", description: "Own a pool robot.", icon: "🤖", rarity: "uncommon", earned: (p: Progress) => size(p.pets) >= 1 },
  { key: "tool_collector", name: "Tool Collector", description: "Own 5 cleaning tools.", icon: "🧰", rarity: "rare", earned: (p: Progress) => size(p.tools) >= 5 },
  { key: "grand_tour", name: "Grand Tour", description: "Finish 9 different pools.", icon: "🏆", rarity: "epic", earned: (p: Progress) => size(p.pools?.done) >= 9 },
  { key: "pass_master", name: "Pass Master", description: "Reach the top of the Poolside Pass.", icon: "👑", rarity: "legendary", earned: (p: Progress) => (p.passXP ?? 0) >= PASS_TIERS * PASS_XP_PER_TIER },
] as const;

// --- Event knobs (client src/platform.js applies them). ------------------------------------------
export const KNOBS = [
  { key: "coinsMultiplier", kind: "multiplier", group: "reward", role: "coins", label: "Coins", describe: "Multiplies Coins earned from cleaning and rewards.", min: 1, max: 3, step: 0.5, tags: ["generous", "weekend", "any"], visible: true },
  { key: "xpMultiplier", kind: "multiplier", group: "reward", role: "xp", label: "Pass XP", describe: "Multiplies Poolside Pass XP.", min: 1, max: 3, step: 0.5, tags: ["generous", "weekend", "any"], visible: true },
  { key: "moveSpeed", kind: "number", group: "rules", role: "moveSpeed", label: "Walk speed", describe: "Scales how fast players walk and sprint.", min: 0.8, max: 1.5, default: 1, tags: ["chaotic", "any"], visible: true },
  { key: "jumpPower", kind: "number", group: "rules", role: "jumpPower", label: "Jump height", describe: "Scales how high players jump.", min: 0.8, max: 1.5, default: 1, tags: ["chaotic", "any"], visible: true },
  { key: "weather", kind: "choice", group: "look", role: "weather", label: "Weather", describe: "Snow over the plaza, or a clear sky.", choices: ["snow", "none"], default: "snow", tags: ["winter", "summer", "any"], visible: false },
] as const;

export type Knobs = Record<string, number | string | boolean>;

const latest = new Map<string, Progress>(); // user id -> newest progress
const dirty = new Set<string>();
const owned = new Map<string, Set<string>>(); // user id -> badge keys already held
export const events = { version: "", knobs: {} as Knobs };
let timer: NodeJS.Timeout | null = null;

const identity = (userId: string) => `legion_${userId}`;
const hostedPath = (api: string, action: string) => `/v1/${api}/hosted/${boxity.gameId()}/${action}`;
const slug = () => ({ gameSlug: boxity.gameSlug() });
const batches = <T>(list: T[], n = 200) => Array.from({ length: Math.ceil(list.length / n) }, (_, i) => list.slice(i * n, (i + 1) * n));

// A signed-in player's progress, as just loaded or saved.
export function track(userId: string, progress: Progress): void {
  if (!userId || !reporting()) return;
  latest.set(userId, { ...latest.get(userId), ...progress });
  dirty.add(userId);
}

// Ask who has which badge (also how Boxity counts who played), then check the rules.
export async function loadBadges(userId: string): Promise<void> {
  if (!userId || !reporting() || owned.has(userId)) return;
  const r = await hosted(hostedPath("game-badges", "owned"), { userIds: [identity(userId)] });
  if (r) owned.set(userId, new Set(r.owned?.[userId] ?? r.owned?.[identity(userId)] ?? []));
}

// Sends everything that changed since the last flush.
export async function flush(): Promise<void> {
  if (!reporting() || !dirty.size) return;
  const ids = [...dirty];
  dirty.clear();

  const scores = ids.flatMap((id) =>
    BOARDS.map((b) => ({ board: b.id, userId: identity(id), score: SCORE[b.id](latest.get(id)!) })).filter((s) => s.score > 0),
  );
  for (const batch of batches(scores)) await hosted(hostedPath("leaderboards", "report"), { boards: BOARDS, scores: batch });

  const definitions = STATS.map(({ key, label, type }, sortOrder) => ({ key, label, type, sortOrder }));
  const players = ids.map((id) => ({
    userId: identity(id),
    values: Object.fromEntries(STATS.map((s) => [s.key, s.get(latest.get(id)!)] as const).filter(([key, v]) => Number.isFinite(v) && v >= 0 && v <= STATS.find((s) => s.key === key)!.max)),
  }));
  for (const batch of batches(players)) {
    const r = await hosted(`/v1/games/${boxity.gameId()}/stats`, { definitions, players: batch });
    if (r) console.log("[boxity] stats", JSON.stringify(r));
  }

  const awards = ids.flatMap((id) => {
    const has = owned.get(id);
    if (!has) return [];
    return BADGES.filter((b) => !has.has(b.key) && b.earned(latest.get(id)!)).map((b) => ({ userId: identity(id), key: b.key }));
  });
  for (const batch of batches(awards)) {
    if (!(await hosted(hostedPath("game-badges", "award"), { ...slug(), awards: batch }))) continue;
    for (const a of batch) owned.get(a.userId.slice("legion_".length))?.add(a.key);
  }
}

export async function pollEvents(): Promise<void> {
  const r = await hosted(`${hostedPath("game-events", "active")}?gameSlug=${encodeURIComponent(boxity.gameSlug())}`, undefined, "GET");
  if (r?.knobs && typeof r.knobs === "object") Object.assign(events, { version: String(r.version ?? ""), knobs: r.knobs });
}

// Call once at server start: declares badges and knobs, then reports every minute.
export async function startPlatform(): Promise<void> {
  if (timer || !reporting()) return;
  timer = setInterval(() => void flush().then(pollEvents), REPORT_EVERY_MS);
  const badges = BADGES.map(({ earned: _earned, ...b }) => b);
  await hosted(hostedPath("game-badges", "declare"), { ...slug(), badges });
  await hosted(hostedPath("game-events", "declare"), { ...slug(), knobs: KNOBS });
  await pollEvents();
}
