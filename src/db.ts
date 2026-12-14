import { MongoClient, type Collection } from "mongodb";

import { LEADERBOARD_STATS } from "./constants.js";

// Bloxity Legion hosting injects MONGODB_URI per game+channel -- an isolated database with
// scoped credentials. A local `npm start` normally has no Mongo reachable, so a missing or
// unreachable URI must degrade to "no persistence" rather than crash the room.

// The persisted client state (what `saveProgress` carries, see sanitize.ts, and the client's
// lobby/state.js). The client also keeps a copy in localStorage for offline play; for a signed-in
// player this document is the one that follows them across devices.
export interface PlayerDoc {
  _id: string; // Bloxity user id -- see WorldRoom.ts (guests are never saved)
  username?: string; // display name as of the last save
  savedAt?: number; // epoch ms of the client's last save; absent = no progress saved yet
  coins?: number;
  wins?: number;
  tools?: Record<string, boolean>; // owned tool ids
  gear?: Record<string, string>; // tool group -> equipped tool id
  starter?: boolean; // Starter Pack bought
  pets?: Record<string, boolean>; // owned robot ids
  pet?: string | null; // equipped robot
  items?: Record<string, number>; // consumables
  speedUntil?: number; // epoch s a Speed Boost runs until
  cls?: string; // class id
  classSpins?: number;
  classFreeUsed?: boolean;
  upgrades?: Record<string, number>; // id -> level
  passes?: Record<string, boolean>; // gamepasses
  passPremium?: boolean;
  passXP?: number;
  passClaimed?: Record<string, boolean>; // "tier_free" / "tier_prem"
  chestReadyAt?: number; // epoch s
  stats?: Record<string, number>;
  day?: string; // YYYY-MM-DD the `daily` counters belong to
  daily?: Record<string, number | boolean>; // daily task counters + claimed flags
  achClaimed?: Record<string, boolean>;
  muted?: { music: boolean; sfx: boolean };
  pools?: { done: Record<string, boolean>; unlocked: Record<string, boolean> };
  collection?: Record<string, number>; // pool level finds
  introSeen?: boolean;
  tutorialDone?: boolean;
  lastSeen?: number; // epoch ms of the last activity
  // Spin wheel (spin.ts): written only by the server's `spin` handler, never by saveProgress.
  spins?: number; // spins ready to use
  spinAt?: number; // epoch ms the next free spin arrives
  // Daily Reward (daily.ts): written by the server only, never by saveProgress.
  dailyDay?: number; // days unlocked this cycle
  dailyLast?: number; // UTC day index of the last unlock
  dailyClaimed?: number[]; // claimed day indexes this cycle
  version: number;
  updatedAt: Date;
}

// Weekly city leaderboard (cityboard.ts): one doc per (week, player, pool) with the best time and
// stars, and one per (week, player) with location "" holding the week's star total.
export interface CityJobDoc {
  _id: string;
  week: number; // ms, Monday 00:00 UTC
  who: string; // user id
  name: string;
  location: string; // pool id, "" = the week's total
  time: number; // best time (s); 0 on totals
  stars: number; // best stars (pool doc) or the week's sum (total doc)
  jobs: number;
}

let client: MongoClient | null = null;
let players: Collection<PlayerDoc> | null = null;
let cityJobs: Collection<CityJobDoc> | null = null;
let guests: Collection<PlayerDoc> | null = null;

export async function connectDb(): Promise<void> {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    console.warn("[db] MONGODB_URI not set -- player progress will not persist");
    return;
  }
  try {
    client = new MongoClient(uri);
    await client.connect();
    // No dbName passed to .db() -- the injected URI already points at this game+channel's database.
    players = client.db().collection<PlayerDoc>("players");
    guests = client.db().collection<PlayerDoc>("guests"); // signed-out players, never ranked
    cityJobs = client.db().collection<CityJobDoc>("cityjobs");
    cityJobs.createIndex({ week: 1 }).catch((err) => console.warn("[db] index on cityjobs.week failed", err));
    console.log("[db] connected to MongoDB");
    // The leaderboards sort and count by these (leaderboard.ts).
    for (const stat of Object.values(LEADERBOARD_STATS)) {
      players.createIndex({ [stat]: -1 }).catch((err) => console.warn(`[db] index on ${stat} failed`, err));
    }
  } catch (err) {
    console.warn("[db] connect failed -- player progress will not persist:", err);
    client = null;
    players = null;
    guests = null;
    cityJobs = null;
  }
}

// Null whenever Mongo is unset/unreachable -- every caller must treat that as "skip persistence".
export function getPlayers(): Collection<PlayerDoc> | null {
  return players;
}

export function getGuests(): Collection<PlayerDoc> | null {
  return guests;
}

export function __setGuestsForTest(fake: Collection<PlayerDoc> | null): void {
  guests = fake;
}

export function getCityJobs(): Collection<CityJobDoc> | null {
  return cityJobs;
}

// Test-only seam: exercise the save/load logic against an in-memory fake collection.
export function __setPlayersForTest(fake: Collection<PlayerDoc> | null): void {
  players = fake;
}
