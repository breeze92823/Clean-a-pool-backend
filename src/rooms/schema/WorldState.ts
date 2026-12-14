import { schema, t, type SchemaType } from "@colyseus/schema";

// The live roster: who is in the room. Durable progress lives in Mongo (src/db.ts).
// To sync something new about a player, add a field here and accept it in a WorldRoom message.
export const PlayerState = schema(
  {
    username: t.string().default(""), // client-reported Bloxity displayName/username, not validated
    signedIn: t.boolean().default(false), // has a Bloxity id: only signed-in players are saved
    pfp: t.string().default(""), // Bloxity profile picture URL ("" = none)
    // Presence (presence.ts, `pose` / `loadout` / `setAvatar`): what the others draw in the world.
    x: t.float64().default(0), // feet position, m
    y: t.float64().default(0),
    z: t.float64().default(0),
    yaw: t.float32().default(0), // heading, rad
    speed: t.float32().default(0), // m/s, for the walk animation and dead reckoning
    act: t.string().default(""), // pool job: "tool|gesture|pitch|carry", "" = empty-handed
    userId: t.string().default(""), // Boxity account id ("" = guest)
    outfitKey: t.string().default(""), // the look Boxity verified ("" = use `avatar`)
    emote: t.string().default(""), // "emoteId:startedAtMs", "" = none
    pet: t.string().default(""), // equipped robot id (client lobby/data.js PETS), "" = none
    avatar: t.string().default(""), // Bloxity look JSON { equipped, proportions, skin }, "" = default
    badge: t.string().default(""), // name-tag badge: Franchise Level + title ("" = none), cosmetic
  },
  "PlayerState",
);
export type PlayerState = SchemaType<typeof PlayerState>;

// One depot party pad (party.ts). Server-authoritative: clients only ask to enter / set up / leave.
export const PartyState = schema(
  {
    pad: t.uint8().default(0), // 0-based pad index
    phase: t.string().default("idle"), // idle | setup | forming | departing | away
    host: t.string().default(""), // sessionId of the host ("" when idle)
    location: t.string().default(""), // PARTY_LOCATIONS id, "" while the host is choosing
    contract: t.string().default("normal"), // PARTY_CONTRACTS id (difficulty) the host picked
    size: t.uint8().default(0), // max players the host chose (1..PARTY_SIZE_MAX)
    friendsOnly: t.boolean().default(false),
    members: t.array("string"), // sessionIds on the party, host first
    endsAt: t.float64().default(0), // server ms the current phase ends (setup timeout / launch / truck back)
    jobId: t.string().default(""), // shared id of the launched job (the members' pool level session)
  },
  "PartyState",
);
export type PartyState = SchemaType<typeof PartyState>;

export const WorldState = schema(
  {
    players: t.map(PlayerState), // keyed by sessionId
    parties: t.array(PartyState), // PARTY_PADS pads, index = pad
  },
  "WorldState",
);
export type WorldState = SchemaType<typeof WorldState>;
