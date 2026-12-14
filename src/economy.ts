// The server's side of the economy: one profile per connected player whose progress can be
// stored, changed only through the shared rules (src/shared/, copied from the client). The
// client never sends values: it names an action, the rules decide what it does.
import { apply, merge, STATE_KEYS } from "./shared/rules/rules.js";
import { getGuests, getPlayers, type PlayerDoc } from "./db.js";
import { events, track } from "./platform.js";

// Guests are kept apart from accounts: never ranked or reported.
export const GUEST_PATTERN = /^guest-[a-z0-9]{6,32}$/;

export interface Profile {
  id: string; // account id, or the guest id
  guest: boolean;
  state: any;
  session: any; // rules.js per-connection state (the pool job, rate limits)
  seq: number; // last client action handled
  dirty: boolean;
}

const collection = (guest: boolean) => (guest ? getGuests() : getPlayers());

export const context = (profile: Profile, extra: object = {}) => ({
  now: Date.now(),
  knobs: { coins: Number(events.knobs.coinsMultiplier) || 1, xp: Number(events.knobs.xpMultiplier) || 1 },
  session: profile.session,
  random: Math.random,
  ...extra,
});

export function act(profile: Profile, type: string, args: unknown, extra?: object): any {
  const result = apply(profile.state, type, args, context(profile, extra));
  if (result !== false) profile.dirty = true;
  return result;
}

// Reads a player's progress. A new account takes over the progress of the guest it was
// (`guestId`), once: that progress was computed here, so it is as good as any.
// Throws when the database can't be read, so nothing gets overwritten.
export async function loadProfile(id: string, guest: boolean, guestId: string): Promise<{ profile: Profile; doc: PlayerDoc | null } | null> {
  const docs = collection(guest);
  if (!docs) return null;
  let doc = await docs.findOne({ _id: id });
  let adopted = false;
  if (!guest && !doc?.savedAt && guestId) {
    const guests = getGuests();
    const old = await guests?.findOne({ _id: guestId });
    if (old?.savedAt) {
      await guests!.deleteOne({ _id: guestId }); // before the copy: it can't be claimed twice
      doc = { ...old, ...doc, ...pick(old), _id: id } as PlayerDoc;
      adopted = true;
    }
  }
  return { profile: { id, guest, state: merge(doc?.savedAt ? doc : null), session: {}, seq: 0, dirty: adopted }, doc };
}

const pick = (from: any) => Object.fromEntries(STATE_KEYS.filter((k) => from[k] !== undefined).map((k) => [k, from[k]])) as Partial<PlayerDoc>;

export async function saveProfile(profile: Profile, username: string): Promise<void> {
  if (!profile.dirty) return;
  const docs = collection(profile.guest);
  if (!docs) return;
  profile.dirty = false;
  const progress = pick(profile.state);
  try {
    await docs.updateOne(
      { _id: profile.id },
      { $set: { ...progress, savedAt: Date.now(), username, updatedAt: new Date() }, $setOnInsert: { version: 1 } },
      { upsert: true },
    );
    if (!profile.guest) track(profile.id, progress);
  } catch (err) {
    profile.dirty = true;
    console.warn("[economy] save failed", err);
  }
}
