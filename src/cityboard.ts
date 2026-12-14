import { CITY_BOARD_SIZE, CITY_PAR, CITY_POOL_ROWS, CITY_TIME_MAX, CITY_TIME_MIN, WEEK_MS } from "./constants.js";
import { getCityJobs, type CityJobDoc } from "./db.js";

// Weekly city leaderboard: every finished pool job this UTC week (Monday 00:00 -> next Monday).
//   fastest: each player's best pace (time / the pool's par, so pools compare), top CITY_BOARD_SIZE
//   stars:   stars each player earned this week (1-3 per job), top CITY_BOARD_SIZE
//   pools:   per pool id, the CITY_POOL_ROWS fastest times
// Results live in memory for the process (guests and serverless play count too) and, for signed-in
// players with a database, in the `cityjobs` collection so they survive restarts and other rooms.
// One doc per (week, player, pool) with the best time and stars, and one per (week, player) total.

export interface JobResult {
  who: string; // user id, or "guest:<sessionId>" for guests
  name: string;
  location: string;
  time: number; // s
  stars: number; // 1..3
  persist: boolean; // signed in: also stored in Mongo
}
export interface FastRow {
  name: string;
  location: string;
  time: number;
  pace: number;
}
export interface Row {
  name: string;
  value: number;
}
export interface CityBoard {
  week: number; // ms, start of the week (UTC Monday)
  resetsAt: number;
  fastest: FastRow[];
  stars: Row[];
  pools: Record<string, { name: string; time: number; stars: number }[]>;
}

export const weekStart = (now: number) => {
  const d = new Date(now);
  const back = (d.getUTCDay() + 6) % 7; // days since Monday
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() - back);
};

// Bounds a client's result. Null when it can't be a real job.
export function sanitizeResult(msg: unknown): { location: string; time: number; stars: number } | null {
  const m = msg as { location?: unknown; time?: unknown; stars?: unknown } | null;
  if (!m || typeof m.location !== "string" || !(m.location in CITY_PAR)) return null;
  const time = m.time;
  const stars = m.stars;
  if (typeof time !== "number" || !Number.isFinite(time) || time < CITY_TIME_MIN || time > CITY_TIME_MAX) return null;
  if (!Number.isInteger(stars) || (stars as number) < 1 || (stars as number) > 3) return null;
  // The speed star needs a time under par.
  const s = time > CITY_PAR[m.location] ? Math.min(stars as number, 2) : (stars as number);
  return { location: m.location, time: Math.round(time * 10) / 10, stars: s };
}

// In-memory store: key `${week}|${who}|${location}` (best per pool) and `${week}|${who}` (total).
const mem = new Map<string, CityJobDoc>();
let cache: { at: number; week: number; board: CityBoard } | null = null;

function better(prev: CityJobDoc | undefined, time: number, stars: number, name: string, base: Omit<CityJobDoc, "time" | "stars" | "jobs">): CityJobDoc {
  if (!prev) return { ...base, time, stars, jobs: 1 };
  return { ...prev, name, time: Math.min(prev.time ?? Infinity, time), stars: Math.max(prev.stars ?? 0, stars), jobs: (prev.jobs ?? 0) + 1 };
}

export async function recordResult(r: JobResult, now = Date.now()): Promise<void> {
  const week = weekStart(now);
  pruneMemory(week);
  const poolId = `${week}|${r.who}|${r.location}`;
  const totalId = `${week}|${r.who}`;
  mem.set(poolId, better(mem.get(poolId), r.time, r.stars, r.name, { _id: poolId, week, who: r.who, name: r.name, location: r.location }));
  const tot = mem.get(totalId);
  mem.set(totalId, { _id: totalId, week, who: r.who, name: r.name, location: "", time: 0, stars: (tot?.stars ?? 0) + r.stars, jobs: (tot?.jobs ?? 0) + 1 });
  cache = null;
  const col = getCityJobs();
  if (!col || !r.persist) return;
  try {
    await Promise.all([
      col.updateOne({ _id: poolId }, { $set: { week, who: r.who, name: r.name, location: r.location }, $min: { time: r.time }, $max: { stars: r.stars }, $inc: { jobs: 1 } }, { upsert: true }),
      col.updateOne({ _id: totalId }, { $set: { week, who: r.who, name: r.name, location: "", time: 0 }, $inc: { stars: r.stars, jobs: 1 } }, { upsert: true }),
    ]);
  } catch (err) {
    console.warn("[cityboard] save failed", err);
  }
}

function pruneMemory(week: number) {
  for (const [k, v] of mem) if (v.week !== week) mem.delete(k);
}

// This week's board (cached per CACHE_MS). Never throws.
const CACHE_MS = 15_000;
export async function cityBoard(now = Date.now()): Promise<CityBoard> {
  const week = weekStart(now);
  if (cache && cache.week === week && now - cache.at < CACHE_MS) return cache.board;
  pruneMemory(week);
  const docs = new Map<string, CityJobDoc>();
  const col = getCityJobs();
  if (col) {
    try {
      for (const d of await col.find({ week }).toArray()) docs.set(d._id, d);
    } catch (err) {
      console.warn("[cityboard] read failed", err);
    }
  }
  for (const [k, v] of mem) {
    const d = docs.get(k);
    // Memory may be ahead of a slow write; Mongo may hold other processes' runs.
    if (!d) docs.set(k, v);
    else docs.set(k, v.location ? { ...d, time: Math.min(d.time, v.time), stars: Math.max(d.stars, v.stars) } : { ...d, stars: Math.max(d.stars, v.stars) });
  }
  const board: CityBoard = { week, resetsAt: week + WEEK_MS, fastest: [], stars: [], pools: {} };
  const bestPace = new Map<string, FastRow>();
  for (const d of docs.values()) {
    if (!d.location) {
      board.stars.push({ name: d.name, value: d.stars });
      continue;
    }
    const par = CITY_PAR[d.location];
    if (!par) continue;
    const row = { name: d.name, location: d.location, time: d.time, pace: d.time / par };
    const prev = bestPace.get(d.who);
    if (!prev || row.pace < prev.pace) bestPace.set(d.who, row);
    (board.pools[d.location] ??= []).push({ name: d.name, time: d.time, stars: d.stars });
  }
  board.fastest = [...bestPace.values()].sort((a, b) => a.pace - b.pace).slice(0, CITY_BOARD_SIZE);
  board.stars = board.stars.sort((a, b) => b.value - a.value).slice(0, CITY_BOARD_SIZE);
  for (const k of Object.keys(board.pools)) board.pools[k] = board.pools[k].sort((a, b) => a.time - b.time).slice(0, CITY_POOL_ROWS);
  cache = { at: now, week, board };
  return board;
}

// Test-only.
export function __resetCityBoardForTest(): void {
  mem.clear();
  cache = null;
}
