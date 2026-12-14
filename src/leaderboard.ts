import { LEADERBOARD_EVERY_MS, LEADERBOARD_SIZE, LEADERBOARD_STATS, type LeaderboardStat } from "./constants.js";
import { getPlayers } from "./db.js";

// The plaza's global boards (client plaza.js): the top LEADERBOARD_SIZE saved players by pass XP,
// dirt cleaned and Coins (LEADERBOARD_STATS), read from every saved doc. The top lists
// are one shared cache per process (every room reads it), refreshed at most every
// LEADERBOARD_EVERY_MS; each player's own rank is counted per refresh. Guests are never saved, so
// they never appear (their rank is null).

export interface LeaderRow {
  name: string;
  value: number;
}
export type Boards = Record<LeaderboardStat, LeaderRow[]>;
export type Ranks = Record<LeaderboardStat, number | null>;

const STATS = Object.entries(LEADERBOARD_STATS) as [LeaderboardStat, string][];
const empty = (): Boards => Object.fromEntries(STATS.map(([id]): [string, LeaderRow[]] => [id, []])) as unknown as Boards;
// A doc's value at a dotted field path ("stats.dirt").
const valueAt = (doc: unknown, path: string) => Number(path.split(".").reduce<any>((v, k) => v?.[k], doc)) || 0;

let cache: { at: number; boards: Boards } = { at: -Infinity, boards: empty() };
let inflight: Promise<Boards> | null = null;

// Top lists, from the cache while fresh. Never throws: no database / a failed read keeps the last lists.
export function topBoards(now = Date.now()): Promise<Boards> {
  if (now - cache.at < LEADERBOARD_EVERY_MS) return Promise.resolve(cache.boards);
  return (inflight ??= readBoards()
    .then((boards) => {
      cache = { at: Date.now(), boards };
      return boards;
    })
    .catch((err) => {
      console.warn("[leaderboard] read failed", err);
      cache.at = Date.now(); // don't hammer a failing database
      return cache.boards;
    })
    .finally(() => (inflight = null)));
}

async function readBoards(): Promise<Boards> {
  const players = getPlayers();
  if (!players) return empty();
  const boards = empty();
  await Promise.all(
    STATS.map(async ([id, field]) => {
      const docs = await players
        .find({ [field]: { $gt: 0 } }, { projection: { username: 1, [field]: 1 } })
        .sort({ [field]: -1 })
        .limit(LEADERBOARD_SIZE)
        .toArray();
      boards[id] = docs.map((d) => ({ name: d.username || "Player", value: valueAt(d, field) }));
    }),
  );
  return boards;
}

// A saved player's place on each board (1 = top), null when it has no score there or can't be read.
export async function ranksOf(userId: string): Promise<Ranks> {
  const ranks = Object.fromEntries(STATS.map(([id]): [string, null] => [id, null])) as unknown as Ranks;
  const players = getPlayers();
  if (!userId || !players) return ranks;
  try {
    const doc = await players.findOne({ _id: userId }, { projection: Object.fromEntries(STATS.map(([, f]): [string, number] => [f, 1])) });
    if (!doc) return ranks;
    await Promise.all(
      STATS.map(async ([id, field]) => {
        const v = valueAt(doc, field);
        if (!(v > 0)) return;
        ranks[id] = (await players.countDocuments({ [field]: { $gt: v } })) + 1;
      }),
    );
  } catch (err) {
    console.warn("[leaderboard] rank read failed", err);
  }
  return ranks;
}

// Test-only: forget the cached lists.
export function __resetLeaderboardForTest(): void {
  cache = { at: -Infinity, boards: empty() };
  inflight = null;
}
