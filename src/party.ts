import { ArraySchema } from "@colyseus/schema";
import {
  PARTY_AWAY_MS,
  PARTY_CONTRACTS,
  PARTY_COUNTDOWN_MS,
  PARTY_DEPART_MS,
  PARTY_FULL_MS,
  PARTY_LOCATIONS,
  PARTY_PADS,
  PARTY_SETUP_MS,
  PARTY_SIZE_MAX,
} from "./constants.js";
import { PartyState, type WorldState } from "./rooms/schema/WorldState.js";

// Depot party pads, server-authoritative so every client sees the same parties:
//
//   idle --enter--> setup (host picks a pool + size, PARTY_SETUP_MS max)
//        --setup--> forming (others step on; launches at endsAt, sooner once full)
//        --tick---> departing (the truck leaves; members get `partyLaunch`)
//        --tick---> away (truck out on the job) --tick--> idle
//
// A party never outlives its members: the last one leaving frees the pad; a host who leaves hands
// the party to the next member. Friends Only parties admit players the host and joiner know as
// friends (each client reports its friend ids; either side's list counts).

export type PartyPhase = "idle" | "setup" | "forming" | "departing" | "away";
export type EnterResult = { ok: true; role: "host" | "member" } | { ok: false; reason: "pad" | "busy" | "full" | "friends" };
export type SetupResult = { ok: true } | { ok: false; reason: "pad" | "host" | "location" | "size" };
export type Launch = { pad: number; jobId: string; location: string; contract: string; members: string[] };

export const isLocation = (v: unknown): v is string => typeof v === "string" && (PARTY_LOCATIONS as readonly string[]).includes(v);

export function createPads(state: WorldState) {
  state.parties.clear();
  for (let i = 0; i < PARTY_PADS; i++) {
    const p = new PartyState();
    p.pad = i;
    state.parties.push(p);
  }
}

function reset(p: PartyState) {
  p.phase = "idle";
  p.host = "";
  p.location = "";
  p.contract = "normal";
  p.size = 0;
  p.friendsOnly = false;
  p.members = new ArraySchema<string>();
  p.endsAt = 0;
  p.jobId = "";
}

const padAt = (state: WorldState, pad: unknown) => (Number.isInteger(pad) && (pad as number) >= 0 && (pad as number) < state.parties.length ? state.parties[pad as number] : null);

export const partyOf = (state: WorldState, sid: string) => state.parties.find((p) => p.members.includes(sid)) ?? null;

// Removes `sid` from whatever party it is on (stepping off, joining another pad, disconnecting).
export function leaveParty(state: WorldState, sid: string, now: number) {
  const p = partyOf(state, sid);
  if (!p) return;
  if (p.phase === "departing" || p.phase === "away") return; // already launched: nothing to leave
  const i = p.members.indexOf(sid);
  p.members.splice(i, 1);
  if (p.phase === "setup" || p.members.length === 0) return reset(p);
  if (p.host === sid) p.host = p.members[0];
  void now; // the countdown keeps running as it was
}

// `friends(a, b)`: true when a and b are friends by either one's list.
export function enterPad(state: WorldState, sid: string, pad: unknown, now: number, friends: (a: string, b: string) => boolean): EnterResult {
  const p = padAt(state, pad);
  if (!p) return { ok: false, reason: "pad" };
  if (p.members.includes(sid)) return { ok: true, role: p.host === sid ? "host" : "member" };
  if (p.phase === "idle") {
    leaveParty(state, sid, now);
    p.phase = "setup";
    p.host = sid;
    p.members = new ArraySchema<string>(sid);
    p.endsAt = now + PARTY_SETUP_MS;
    return { ok: true, role: "host" };
  }
  if (p.phase !== "forming") return { ok: false, reason: "busy" };
  if (p.members.length >= p.size) return { ok: false, reason: "full" };
  if (p.friendsOnly && !friends(p.host, sid)) return { ok: false, reason: "friends" };
  leaveParty(state, sid, now);
  p.members.push(sid);
  if (p.members.length >= p.size) p.endsAt = Math.min(p.endsAt, now + PARTY_FULL_MS);
  return { ok: true, role: "member" };
}

// The host's choices from the setup screens: { location, contract?, size, friendsOnly }. Whether the
// host has unlocked the contract is the shared rules' call when the job starts.
export function setupParty(state: WorldState, sid: string, pad: unknown, msg: unknown, now: number, jobId: string): SetupResult {
  const p = padAt(state, pad);
  if (!p) return { ok: false, reason: "pad" };
  if (p.phase !== "setup" || p.host !== sid) return { ok: false, reason: "host" };
  const m = (msg ?? {}) as Record<string, unknown>;
  if (!isLocation(m.location)) return { ok: false, reason: "location" };
  const size = m.size;
  if (!Number.isInteger(size) || (size as number) < 1 || (size as number) > PARTY_SIZE_MAX) return { ok: false, reason: "size" };
  p.location = m.location;
  p.contract = typeof m.contract === "string" && (PARTY_CONTRACTS as readonly string[]).includes(m.contract) ? m.contract : "normal";
  p.size = size as number;
  p.friendsOnly = m.friendsOnly === true;
  p.phase = "forming";
  p.jobId = jobId;
  p.endsAt = now + (p.members.length >= p.size ? PARTY_FULL_MS : PARTY_COUNTDOWN_MS);
  return { ok: true };
}

// Advances every pad's clock. Returns the parties that launched this tick.
export function tickParties(state: WorldState, now: number): Launch[] {
  const launched: Launch[] = [];
  for (const p of state.parties) {
    if (p.phase === "idle" || now < p.endsAt) continue;
    if (p.phase === "setup") reset(p); // host idled in the menus
    else if (p.phase === "forming") {
      launched.push({ pad: p.pad, jobId: p.jobId, location: p.location, contract: p.contract, members: [...p.members] });
      p.phase = "departing";
      p.endsAt = now + PARTY_DEPART_MS;
    } else if (p.phase === "departing") {
      p.phase = "away";
      p.endsAt = now + PARTY_AWAY_MS;
      p.members = new ArraySchema<string>();
    } else reset(p);
  }
  return launched;
}
