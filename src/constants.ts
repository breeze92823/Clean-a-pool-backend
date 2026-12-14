// Keep in step with the client's src/config.js by hand.
export const ROOM_MAX_CLIENTS = 24;

// Longest accepted strings.
export const NAME_MAX = 64;
// Profile picture URL (Bloxity `pfp`), relayed so other players can draw it.
export const PFP_MAX_LEN = 512;
// Presence (presence.ts): the Bloxity avatar JSON relayed for the others to draw, and the pose
// bounds (|x|, |y|, |z| in m; speed in m/s).
export const AVATAR_MAX_LEN = 3000;
// Name-tag badge (`loadout` { badge }): Franchise Level + title text, cosmetic.
export const BADGE_MAX_LEN = 40;
export const POSE_BOUNDS = { xy: 5000, speed: 200 };

// Colyseus drops the whole connection for a WebSocket message above this (default 4 KB).
export const MAX_PAYLOAD_BYTES = 128 * 1024;

// How long a dropped connection (WiFi blip, backgrounded tab) may reconnect with the same session.
export const RECONNECT_SECONDS = 20;

// Daily Reward (client DAILY_REWARDS): days in one calendar cycle.
export const DAILY_DAYS = 7; // client DAILY_REWARDS.length

// Spin wheel (client lobby/data.js WHEEL; spin.ts): one free spin every SPIN_EVERY_MS, stored up
// to SPIN_CAP; a new player starts with SPIN_START. SPINS_MAX bounds a saved count.
export const SPIN_EVERY_MS = 15 * 60 * 1000;
export const SPIN_CAP = 5;
export const SPIN_START = 1;
export const SPINS_MAX = 1e6;
// The wedges' prizes and odds (weights in %), client lobby/data.js WHEEL. Ids match the client's
// wedges; the client decides what each prize is, the server only which one is won -- except
// `spins8`, which the server adds to the spin count itself (it owns that count).
export const SPIN_WEDGES = [
  { id: "wins1", weight: 43.5 },
  { id: "xp25", weight: 42 },
  { id: "spins8", weight: 2 },
  { id: "bubbleBit", weight: 2 },
  { id: "wins5", weight: 6 },
  { id: "scan1", weight: 4.5 },
] as const;
// Spins a `spin` wedge adds, and the spin packs a client may buy (`buySpins` { count }; the client
// pays for them in Coins, client-authoritative like the rest of its economy).
export const SPIN_WEDGE_BONUS = 8;
export const SPIN_PACKS = [1, 5, 10] as const;

// Class roll (client lobby/data.js CLASSES): ids and odds (weights in %). The starter class is
// never rolled.
export const CLASS_WEIGHTS = [
  { id: "bag", weight: 25 },
  { id: "coin", weight: 22 },
  { id: "brush", weight: 19 },
  { id: "water", weight: 14 },
  { id: "cart", weight: 11 },
  { id: "lucky", weight: 8 },
  { id: "allRounder", weight: 1 },
] as const;

// Leaderboards (leaderboard.ts; client plaza boards PARTY LEVEL, DIRT CLEANED, TOP EARNERS): board
// id -> the saved doc field it ranks, rows per board and how often the lists are re-read and re-sent.
export const LEADERBOARD_STATS = { xp: "passXP", dirt: "stats.dirt", coins: "coins" } as const;
export type LeaderboardStat = keyof typeof LEADERBOARD_STATS;
export const LEADERBOARD_SIZE = 10;
export const LEADERBOARD_EVERY_MS = 60 * 1000;

// Ids from the client's catalogs (tools, pets, passes, ...). Save map keys also allow `:`
// (collection ids like `mural:backyard`). No dots or `$`, so a key is always safe in Mongo.
export const ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
export const KEY_PATTERN = /^[A-Za-z0-9_:-]{1,48}$/;

// The client's per-browser fallback id for players who are not signed in to Bloxity.
// Guests are never persisted.
export const GUEST_ID_PREFIX = "guest-";

// Party pads (party.ts; client lobby/data.js PARTY + LOCATIONS): the six depot pads, the biggest
// party, the pool ids a party may head to, and the server-clock timings: the host's time in the
// setup menus, the countdown once the party is open, the shorter one once it is full, and how long
// the truck is "departing" / "away" before the pad frees again.
export const PARTY_PADS = 6;
export const PARTY_SIZE_MAX = 4;
export const PARTY_LOCATIONS = ["backyard", "kiddie", "bathhouse", "hottub", "hotel", "championship", "olympic", "aquapark", "manor", "frozen", "autumn"] as const;
// Contract (difficulty) ids a host may pick (client lobby/data.js CONTRACTS). Whether the host has
// unlocked it is checked by the shared rules when the job starts.
export const PARTY_CONTRACTS = ["normal", "hard", "expert", "nightmare"] as const;
export const PARTY_SETUP_MS = 60_000;
export const PARTY_COUNTDOWN_MS = 15_000;
export const PARTY_FULL_MS = 5_000;
export const PARTY_DEPART_MS = 5_000;
export const PARTY_AWAY_MS = 20_000;
// Friend ids a client may report (for Friends Only parties).
export const FRIENDS_MAX = 500;

// Co-op scrubbing (coop.ts; client src/level/coop.js): a launched party's members share one pool.
// The server relays each member's events to the others in the same job (it keeps no pool state).
// Event types: `stamps` (flat brush stamps, COOP_STAMP_LEN numbers each: point, normal, radius, amount, power, algae), `clear` (finished section indexes, so both copies agree), `trash` (picked trash
// indexes), `phase` ([code]: 1 drain opened, 2 refill), `treasure` ([index] found). At most
// COOP_DATA_MAX numbers per event, each finite and within +-COOP_NUM_MAX. Jobs are forgotten
// COOP_JOB_MS after launch or when the last member leaves.
export const COOP_EVENTS = ["stamps", "clear", "trash", "phase", "treasure"] as const;
export const COOP_STAMP_LEN = 10;
export const COOP_DATA_MAX = 64 * COOP_STAMP_LEN;
export const COOP_NUM_MAX = 10_000;
export const COOP_JOB_MS = 3 * 60 * 60 * 1000;

// Weekly city leaderboard (cityboard.ts; client lobby boards + results screen): finished jobs this
// UTC week (Monday 00:00). Fastest = best time/par across pools (one row per player), Stars = stars
// earned this week. CITY_PAR mirrors the client's level/data.js VARIANTS par (s); times outside
// CITY_TIME_MIN..CITY_TIME_MAX are refused.
export const CITY_PAR: Record<string, number> = {
  backyard: 540, kiddie: 300, bathhouse: 660, hottub: 270, hotel: 720, championship: 780, olympic: 1020, aquapark: 900, manor: 960, frozen: 600, autumn: 600,
};
export const CITY_TIME_MIN = 20;
export const CITY_TIME_MAX = 3 * 60 * 60;
export const CITY_BOARD_SIZE = 10;
export const CITY_POOL_ROWS = 3;
export const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
