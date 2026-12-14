import { Room, Client, CloseCode } from "colyseus";
import { WorldState, PlayerState } from "./schema/WorldState.js";
import { DAILY_DAYS, FRIENDS_MAX, ID_PATTERN, SPIN_CAP, SPIN_PACKS, SPIN_WEDGE_BONUS, SPIN_WEDGES, SPINS_MAX, GUEST_ID_PREFIX, LEADERBOARD_EVERY_MS, NAME_MAX, PFP_MAX_LEN, RECONNECT_SECONDS, ROOM_MAX_CLIENTS } from "../constants.js";
import { getGuests, getPlayers, type PlayerDoc } from "../db.js";
import { act, GUEST_PATTERN, loadProfile, saveProfile, type Profile } from "../economy.js";
import { classPityDue, CLIENT_ACTIONS, jackpotDue } from "../shared/rules/rules.js";
import { DAILY_SKIP } from "../shared/lobby/data.js";
import { accrue, rollClass, rollWedge, spinStateFrom, type SpinState } from "../spin.js";
import { claimDaily, dailyFields, dailyView, readDaily, rollDaily, skipDaily, type DailyState } from "../daily.js";
import { applyAvatar, applyLoadout, applyPose } from "../presence.js";
import { ranksOf, topBoards } from "../leaderboard.js";
import { createPads, enterPad, leaveParty, setupParty, tickParties } from "../party.js";
import { CoopJobs, sanitizeCoopEvent, type CoopJob } from "../coop.js";
import { cityBoard, recordResult, sanitizeResult } from "../cityboard.js";
import { trustClientIds, verifyAdReward, verifyPlayer } from "../boxity.js";
import { events, loadBadges, track } from "../platform.js";

function sanitizeName(raw: unknown): string {
  return typeof raw === "string" ? raw.slice(0, NAME_MAX) : "";
}

function sanitizePfp(raw: unknown): string {
  return typeof raw === "string" && raw.length <= PFP_MAX_LEN && /^https?:\/\//i.test(raw) ? raw : "";
}

/**
 * Room every client joins via `client.joinOrCreate("world", { userId, username })`. It owns each
 * player's progress (economy.ts): clients name actions, the shared rules (src/shared/) decide what
 * they do, and the result is stored in MongoDB. Full rooms spill into a fresh one (maxClients).
 */
export class WorldRoom extends Room<{ state: WorldState }> {
  state = new WorldState();
  maxClients = ROOM_MAX_CLIENTS;

  // sessionId -> user id (Bloxity id). Deliberately NOT part of WorldState: it only gates this
  // room's own Mongo reads/writes. Guests have no entry.
  userIds = new Map<string, string>();

  // sessionIds that already got a progress/noProgress answer for their current identity.
  private identified = new Set<string>();
  // sessionIds whose current identity's save has been read: only these may write. A save sent
  // before the load answered would overwrite the stored progress with a fresh player's defaults.
  private loaded = new Set<string>();
  // sessionId -> Spin wheel state (spin.ts), set once the session's save has been read. Kept for
  // guests and serverless sessions too (it then lasts the connection).
  private spinStates = new Map<string, SpinState>();
  // sessionId -> Daily Reward state (daily.ts), read with the save. Guests and serverless sessions
  // keep theirs here only (like the rest of their progress, it lasts the session).
  private dailies = new Map<string, DailyState>();
  // sessionId -> the friend user ids that client reported (`friends`), for Friends Only parties.
  private friendIds = new Map<string, Set<string>>();
  // Launched parties' shared pools (coop.ts): who may relay events to whom.
  private coop = new CoopJobs();
  private coopJobs = new Map<string, string>(); // sessionId -> the co-op job it joined
  private launched = new Map<string, { location: string; contract: string }>(); // sessionId -> the pool (and contract) its party set off to
  // sessionId -> how many identities it has announced, so a slow token check can't apply late.
  private identitySeq = new Map<string, number>();
  // sessionId -> the player's progress (economy.ts), when it can be stored.
  private profiles = new Map<string, Profile>();
  // sessionId -> the browser's guest id, kept through a sign-in so progress can follow.
  private guestIds = new Map<string, string>();
  // sessionIds with a profile push already scheduled.
  private pushing = new Set<string>();
  private saving = new Set<string>(); // sessionIds with a store already scheduled

  // True when the two sessions are friends by either one's reported list.
  private areFriends = (a: string, b: string) => {
    const ua = this.userIds.get(a);
    const ub = this.userIds.get(b);
    return !!((ub && this.friendIds.get(a)?.has(ub)) || (ua && this.friendIds.get(b)?.has(ua)));
  };

  messages = {
    // `act` { seq, type, args }: one economy action (src/shared/rules). Answers `actResult`
    // { seq, ok, result }; the profile follows in a `profile` message.
    act: (client: Client, msg: { seq?: unknown; type?: unknown; args?: unknown }) => {
      const profile = this.profiles.get(client.sessionId);
      const seq = typeof msg?.seq === "number" ? msg.seq : 0;
      if (!profile || typeof msg?.type !== "string" || !CLIENT_ACTIONS.has(msg.type)) return client.send("actResult", { seq, ok: false });
      profile.seq = seq;
      // A launched party member may play the party's pool, and finishes with the partners there.
      const args = msg.args as any;
      const party = this.state.parties.find((p) => p.members.includes(client.sessionId));
      const job = this.coopJobs.get(client.sessionId);
      const partners = job ? Math.max(0, (this.coop.activeJob(job, client.sessionId)?.active.size ?? 1) - 1) : 0;
      const launched = this.launched.get(client.sessionId);
      const result = act(profile, msg.type, args, {
        partyLocation: party?.location || launched?.location,
        partyContract: party?.location ? party.contract : launched?.contract,
        partners,
      });
      client.send("actResult", { seq, ok: result !== false, result: result === false ? null : result });
      this.push(client, result === false);
      if (msg.type === "jobFinish" && result && result.kind !== "tutorial" && result.location) void this.cityResult(client, result);
    },
    // Asks for the profile again (after a reconnect).
    sync: (client: Client) => {
      const profile = this.profiles.get(client.sessionId);
      if (!profile) return;
      profile.seq = 0;
      this.push(client, true);
    },
    // Claims Daily Reward day `msg.day` (0-based). The server decides: answers `dailyResult`
    // { ok, day, ...state }; the client only grants the reward on ok.
    claimDaily: async (client: Client, msg: { day?: unknown }) => {
      const s = this.dailies.get(client.sessionId);
      const day = msg?.day;
      if (!s || !this.loaded.has(client.sessionId)) return client.send("dailyResult", { ok: false, day, reason: "loading" });
      if (rollDaily(s)) void this.saveDaily(client.sessionId, s); // midnight passed while online
      if (!claimDaily(s, day)) return client.send("dailyResult", { ok: false, day, reason: "locked", ...dailyView(s) });
      if (!(await this.saveDaily(client.sessionId, s))) {
        s.claimed = s.claimed.filter((i) => i !== day); // not stored: not claimed
        return client.send("dailyResult", { ok: false, day, reason: "save", ...dailyView(s) });
      }
      this.reward(client, "dailyWins", { days: [day] });
      client.send("dailyResult", { ok: true, day, ...dailyView(s) });
    },
    // The client's countdown reached the next UTC day: unlock it (server clock) and answer `daily`.
    dailyRefresh: (client: Client) => {
      const s = this.dailies.get(client.sessionId);
      if (!s || !this.loaded.has(client.sessionId)) return;
      if (rollDaily(s)) void this.saveDaily(client.sessionId, s);
      client.send("daily", dailyView(s));
    },
    // Spin wheel: uses one spin and rolls the prize here, so the client can't choose it. Answers
    // `spinResult` { ok, id (SPIN_WEDGES id), spins, nextAt, serverTime } or { ok: false, reason }.
    spin: async (client: Client) => {
      const s = this.spinStates.get(client.sessionId);
      if (!s) return client.send("spinResult", { ok: false, reason: "loading" });
      const now = Date.now();
      accrue(s, now);
      if (s.spins < 1) return client.send("spinResult", { ok: false, reason: "none", ...this.spinView(s, now) });
      s.spins--;
      accrue(s, now); // dropping below the cap starts the free-spin clock
      // Bad-luck protection (shared rules): the jackpot is certain once enough spins missed it.
      const profile = this.profiles.get(client.sessionId);
      const wedge = profile && jackpotDue(profile.state) ? SPIN_WEDGES.find((w) => w.id === "bubbleBit")! : rollWedge();
      if (wedge.id === "spins8") s.spins = Math.min(SPINS_MAX, s.spins + SPIN_WEDGE_BONUS); // the server owns the count
      this.reward(client, "spinPrize", { id: wedge.id });
      client.send("spinResult", { ok: true, id: wedge.id, ...this.spinView(s, now) });
      await this.saveSpins(client.sessionId, s);
    },
    // A spin pack (`buySpins` { count: SPIN_PACKS }), paid by the client in Coins. Answers `spins`.
    buySpins: async (client: Client, msg: { count?: unknown }) => {
      const s = this.spinStates.get(client.sessionId);
      const count = msg?.count;
      if (!s || !(SPIN_PACKS as readonly unknown[]).includes(count)) return;
      // With a stored profile the Coins are taken here; refused, the client is put right.
      if (this.profiles.has(client.sessionId) && !this.reward(client, "spinPack", { count })) return this.push(client, true);
      s.spins = Math.min(SPINS_MAX, s.spins + (count as number));
      if (s.spins >= SPIN_CAP) accrue(s, Date.now());
      client.send("spins", this.spinView(s, Date.now()));
      await this.saveSpins(client.sessionId, s);
    },
    // A free spin for a rewarded ad: `adSpin` { rewardToken }, checked with Boxity before it
    // counts. Answers `adSpinResult` { ok, spins, nextAt, serverTime }.
    adSpin: async (client: Client, msg: { rewardToken?: unknown }) => {
      const s = this.spinStates.get(client.sessionId);
      if (!s || !(await verifyAdReward(msg?.rewardToken, this.userIds.get(client.sessionId) ?? "")) || this.spinStates.get(client.sessionId) !== s) {
        return client.send("adSpinResult", { ok: false });
      }
      s.spins = Math.min(SPINS_MAX, s.spins + 1);
      client.send("adSpinResult", { ok: true, ...this.spinView(s, Date.now()) });
      await this.saveSpins(client.sessionId, s);
    },
    // The emote the sender is playing (`emote` { id }, "" = stopped), relayed through the roster
    // as "id:startedAtMs" so everyone plays the same clip in step.
    emote: (client: Client, msg: { id?: unknown }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p) return;
      const id = msg?.id;
      p.emote = typeof id === "string" && ID_PATTERN.test(id) ? `${id}:${Date.now()}` : "";
    },
    // Daily Rewards "Skip Rewards" (paid by the client in Coins): claims the rest of the calendar.
    // Answers `dailySkipResult` { ok, days: [claimed now], ...view }.
    dailySkip: async (client: Client) => {
      const s = this.dailies.get(client.sessionId);
      if (!s || !this.loaded.has(client.sessionId)) return client.send("dailySkipResult", { ok: false, days: [], reason: "loading" });
      const profile = this.profiles.get(client.sessionId);
      if (s.claimed.length >= DAILY_DAYS || (profile && profile.state.coins < DAILY_SKIP.coins)) {
        return client.send("dailySkipResult", { ok: false, days: [], reason: "refused", ...dailyView(s) });
      }
      const before = { day: s.day, claimed: [...s.claimed] };
      const days = skipDaily(s, DAILY_DAYS);
      if (!(await this.saveDaily(client.sessionId, s))) {
        s.day = before.day;
        s.claimed = before.claimed;
        return client.send("dailySkipResult", { ok: false, days: [], reason: "save", ...dailyView(s) });
      }
      this.reward(client, "dailySkipCost", {});
      this.reward(client, "dailyWins", { days });
      client.send("dailySkipResult", { ok: true, days, ...dailyView(s) });
    },
    // Class roll: `classRoll` { pay: free | credit | coins }. The server takes the cost and picks
    // the class (CLASS_WEIGHTS), so the odds hold. Answers `classResult` { ok, id }.
    classRoll: (client: Client, msg: { pay?: unknown }) => {
      if (!this.state.players.has(client.sessionId)) return;
      if (this.profiles.has(client.sessionId) && !this.reward(client, "classCost", { pay: msg?.pay })) {
        this.push(client, true);
        return client.send("classResult", { ok: false });
      }
      // Bad-luck protection (shared rules): All-Rounder is certain on the CLASS_PITY-th roll.
      const profile = this.profiles.get(client.sessionId);
      const id = profile && classPityDue(profile.state) ? "allRounder" : rollClass().id;
      this.reward(client, "setClass", { id });
      client.send("classResult", { ok: true, id });
    },
    // Presence (presence.ts): the sender's pose ~10x/s, its equipped robot and its Bloxity look,
    // relayed through the roster so everyone draws them in the world (client remotePlayers.js).
    pose: (client: Client, msg: unknown) => {
      const p = this.state.players.get(client.sessionId);
      if (p) applyPose(p, msg);
    },
    loadout: (client: Client, msg: unknown) => {
      const p = this.state.players.get(client.sessionId);
      if (p) applyLoadout(p, msg);
    },
    setAvatar: (client: Client, msg: unknown) => {
      const p = this.state.players.get(client.sessionId);
      if (p) applyAvatar(p, msg);
    },
    // Party pads (party.ts). `padEnter` { pad }: the sender stepped on a pad; answers `padResult`
    // { pad, ok, role: "host" | "member" } or { pad, ok: false, reason }. A host then gets the setup
    // screens and sends `padSetup` { pad, location, size, friendsOnly } (answered by `padSetupResult`).
    // `padLeave` steps off (or LEAVE in the menus). Launches go to the members as `partyLaunch`.
    padEnter: (client: Client, msg: { pad?: unknown }) => {
      if (!this.state.players.has(client.sessionId)) return;
      const r = enterPad(this.state, client.sessionId, msg?.pad, Date.now(), this.areFriends);
      client.send("padResult", { pad: msg?.pad, ...r, serverTime: Date.now() });
    },
    padSetup: (client: Client, msg: { pad?: unknown }) => {
      const jobId = `${this.roomId}-${msg?.pad}-${Date.now().toString(36)}`;
      const r = setupParty(this.state, client.sessionId, msg?.pad, msg, Date.now(), jobId);
      client.send("padSetupResult", { pad: msg?.pad, ...r, serverTime: Date.now() });
    },
    padLeave: (client: Client) => {
      leaveParty(this.state, client.sessionId, Date.now());
    },
    // The sender's Bloxity friend ids (user ids), for Friends Only parties. Capped, ids only.
    // Co-op scrubbing (coop.ts). `coopJoin` { jobId }: a launched member started the level; every
    // active member gets `coopRoster`. `coopEvent` { jobId, t, d } goes to the others as `coopEvent`
    // { from, t, d }. `coopLeave` { jobId } leaves the level (the job goes on for the rest).
    coopJoin: (client: Client, msg: { jobId?: unknown }) => {
      const job = this.coop.join(msg?.jobId, client.sessionId, Date.now());
      if (job) this.coopJobs.set(client.sessionId, job.jobId);
      client.send("coopJoined", { jobId: msg?.jobId, ok: !!job });
      if (!job) return;
      this.sendRoster(job);
      for (const ev of this.coop.history(job)) client.send("coopEvent", { from: "", t: ev.t, d: ev.d });
    },
    coopEvent: (client: Client, msg: { jobId?: unknown; t?: unknown; d?: unknown }) => {
      const job = this.coop.activeJob(msg?.jobId, client.sessionId);
      const ev = job && sanitizeCoopEvent(msg?.t, msg?.d);
      if (!job || !ev) return;
      this.coop.record(job, ev.t, ev.d);
      for (const sid of job.active) {
        if (sid === client.sessionId) continue;
        try {
          this.clients.find((c) => c.sessionId === sid)?.send("coopEvent", { from: client.sessionId, t: ev.t, d: ev.d });
        } catch {
          // Gone meanwhile.
        }
      }
    },
    coopLeave: (client: Client) => {
      for (const job of this.coop.leave(client.sessionId, false)) this.sendRoster(job);
    },
    // Weekly city leaderboard (cityboard.ts). `jobResult` { location, time (s), stars (1-3) } after a
    // finished job; everyone then gets the fresh `cityBoard`. `cityBoard` (no data) asks for it now.
    jobResult: async (client: Client, msg: unknown) => {
      const p = this.state.players.get(client.sessionId);
      const r = sanitizeResult(msg);
      if (!p || !r || this.profiles.has(client.sessionId)) return; // else recorded by `jobFinish`
      const userId = this.userIds.get(client.sessionId);
      await recordResult({ ...r, who: userId || `guest:${client.sessionId}`, name: p.username || "Player", persist: !!userId });
      for (const c of this.clients) void this.sendCity(c);
    },
    cityBoard: (client: Client) => {
      void this.sendCity(client);
    },
    friends: (client: Client, msg: { ids?: unknown }) => {
      const ids = Array.isArray(msg?.ids) ? msg.ids.filter((v): v is string => typeof v === "string" && v.length > 0 && v.length <= 128).slice(0, FRIENDS_MAX) : [];
      this.friendIds.set(client.sessionId, new Set(ids));
    },
    // Re-states identity after a login/logout that happens AFTER join (a guest who signs in
    // mid-session). The server answers with progress/noProgress for the new identity.
    identify: (client: Client, msg: { username?: string; userId?: string; pfp?: string; token?: unknown; guestId?: unknown }) => {
      const p = this.state.players.get(client.sessionId);
      if (!p) return;
      if (typeof msg?.username === "string") p.username = sanitizeName(msg.username);
      if (typeof msg?.pfp === "string") p.pfp = sanitizePfp(msg.pfp);
      this.noteGuest(client, msg?.guestId);
      this.announce(client, p, msg?.userId, msg?.token);
    },
  };

  // Leaderboards (leaderboard.ts): everyone gets the top lists + their own ranks every
  // LEADERBOARD_EVERY_MS, and once right after their save loads.
  onCreate() {
    createPads(this.state);
    // Party clocks: launches, truck departures and returns, setup timeouts.
    this.clock.setInterval(() => {
      for (const l of tickParties(this.state, Date.now())) {
        const names = l.members.map((sid) => this.state.players.get(sid)?.username || "Player");
        this.coop.launch(l.jobId, l.location, l.members, Date.now());
        for (const sid of l.members) this.launched.set(sid, { location: l.location, contract: l.contract });
        for (const sid of l.members) {
          const c = this.clients.find((x) => x.sessionId === sid);
          try {
            c?.send("partyLaunch", { pad: l.pad, jobId: l.jobId, location: l.location, contract: l.contract, members: l.members, names });
          } catch {
            // Gone meanwhile.
          }
        }
      }
    }, 200);
    this.clock.setInterval(() => {
      for (const c of this.clients) {
        void this.sendLeaderboard(c);
        void this.sendCity(c);
      }
    }, LEADERBOARD_EVERY_MS);
    // Live event knobs (platform.ts), passed on when they change.
    let version = events.version;
    this.clock.setInterval(() => {
      if (version === events.version) return;
      version = events.version;
      this.broadcast("knobs", events.knobs);
    }, 5000);
  }

  // `coopRoster` { jobId, active: [sessionId], names: [username] } to every active member of a job.
  private sendRoster(job: CoopJob) {
    const active = [...job.active];
    const names = active.map((sid) => this.state.players.get(sid)?.username || "Player");
    for (const sid of active) {
      try {
        this.clients.find((c) => c.sessionId === sid)?.send("coopRoster", { jobId: job.jobId, active, names });
      } catch {
        // Gone meanwhile.
      }
    }
  }

  // `cityBoard` { week, resetsAt, fastest: [{ name, location, time, pace }], stars: [{ name, value }], pools: { id: [{ name, time, stars }] } }.
  private async sendCity(client: Client) {
    const board = await cityBoard();
    if (!this.state.players.has(client.sessionId)) return;
    try {
      client.send("cityBoard", { ...board, serverTime: Date.now() });
    } catch {
      // Gone meanwhile.
    }
  }

  // `leaderboard` { boards: { xp|dirt|coins: [{ name, value }] }, ranks: { board: n | null } }.
  private async sendLeaderboard(client: Client) {
    const userId = this.userIds.get(client.sessionId) ?? "";
    const [boards, ranks] = await Promise.all([topBoards(), ranksOf(userId)]);
    if (!this.state.players.has(client.sessionId)) return;
    try {
      client.send("leaderboard", { boards, ranks });
    } catch {
      // Gone meanwhile.
    }
  }

  onJoin(client: Client, options?: { username?: string; userId?: string; pfp?: string; token?: unknown; guestId?: unknown; pose?: unknown; loadout?: unknown; avatar?: string }) {
    const p = new PlayerState();
    p.username = sanitizeName(options?.username);
    p.pfp = sanitizePfp(options?.pfp);
    // Presence from the join options, so the others draw the newcomer right away.
    applyPose(p, options?.pose);
    applyLoadout(p, options?.loadout);
    applyAvatar(p, options);
    this.state.players.set(client.sessionId, p);
    client.send("clock", { serverTime: Date.now() }); // for the clients' party countdowns
    client.send("knobs", events.knobs);
    this.noteGuest(client, options?.guestId);
    this.announce(client, p, options?.userId, options?.token);
  }

  // Who the client is. On Boxity only a verified token names an account; the id it claims is
  // believed only in local development and tests (TRUST_CLIENT_IDS).
  private announce(client: Client, p: PlayerState, claimed: unknown, token: unknown) {
    const seq = (this.identitySeq.get(client.sessionId) ?? 0) + 1;
    this.identitySeq.set(client.sessionId, seq);
    if (trustClientIds()) return this.setUserId(client, p, typeof claimed === "string" ? claimed : "");
    if (typeof token !== "string" || !token) return this.setUserId(client, p, "");
    void verifyPlayer(token).then((who) => {
      if (this.identitySeq.get(client.sessionId) !== seq || this.state.players.get(client.sessionId) !== p) return;
      p.outfitKey = who?.outfitKey ?? "";
      this.setUserId(client, p, who?.id ?? "");
    });
  }

  // Where a session's spins and calendar are stored: its account, else its guest profile.
  private storeOf(sessionId: string) {
    const userId = this.userIds.get(sessionId);
    if (userId) return { id: userId, docs: getPlayers() };
    const profile = this.profiles.get(sessionId);
    return profile?.guest ? { id: profile.id, docs: getGuests() } : { id: "", docs: null };
  }

  private noteGuest(client: Client, guestId: unknown) {
    if (typeof guestId === "string" && GUEST_PATTERN.test(guestId)) this.guestIds.set(client.sessionId, guestId);
  }

  // A server-decided outcome applied to the sender's profile, if it has one.
  private reward(client: Client, type: string, args: object): boolean {
    const profile = this.profiles.get(client.sessionId);
    if (!profile || act(profile, type, args) === false) return false;
    this.push(client);
    return true;
  }

  // Sends the profile (shortly, so a burst of actions goes as one; at once after a refusal) and
  // stores it.
  private push(client: Client, now = false) {
    const id = client.sessionId;
    const send = () => {
      this.pushing.delete(id);
      const profile = this.profiles.get(id);
      if (!profile) return;
      try {
        client.send("profile", { state: profile.state, seq: profile.seq, serverTime: Date.now() });
      } catch {
        // Gone meanwhile.
      }
      if (this.saving.has(id)) return;
      this.saving.add(id);
      this.clock.setTimeout(() => {
        this.saving.delete(id);
        const latest = this.profiles.get(id);
        if (latest) void saveProfile(latest, this.state.players.get(id)?.username || "Player");
      }, 2000);
    };
    if (now) return send();
    if (this.pushing.has(id)) return;
    this.pushing.add(id);
    this.clock.setTimeout(send, 500);
  }

  // Stores a session's profile and forgets it (identity change, leaving).
  private async dropProfile(sessionId: string) {
    const profile = this.profiles.get(sessionId);
    this.profiles.delete(sessionId);
    this.pushing.delete(sessionId);
    this.saving.delete(sessionId);
    if (profile) await saveProfile(profile, this.state.players.get(sessionId)?.username || "Player");
  }

  private async cityResult(client: Client, r: { location: string; time: number; stars: number }) {
    const p = this.state.players.get(client.sessionId);
    const result = sanitizeResult(r);
    if (!p || !result) return;
    const userId = this.userIds.get(client.sessionId);
    await recordResult({ ...result, who: userId || `guest:${client.sessionId}`, name: p.username || "Player", persist: !!userId });
    for (const c of this.clients) void this.sendCity(c);
  }

  async onDispose() {
    await Promise.all([...this.profiles.keys()].map((id) => this.dropProfile(id)));
  }

  // A deliberate `room.leave()` closes with CONSENTED -- drop the player at once. Anything
  // else (WiFi blip, backgrounded tab) gets RECONNECT_SECONDS to reconnect with the same session.
  async onLeave(client: Client, code?: number) {
    if (code === CloseCode.CONSENTED) {
      void this.stampLastSeen(client.sessionId);
      this.forgetSession(client.sessionId);
      return;
    }
    try {
      await this.allowReconnection(client, RECONNECT_SECONDS);
    } catch {
      void this.stampLastSeen(client.sessionId);
      this.forgetSession(client.sessionId);
    }
  }

  // Server-clock "last seen" for a player who has really gone. Call before forgetSession.
  private async stampLastSeen(sessionId: string) {
    const userId = this.userIds.get(sessionId);
    const players = getPlayers();
    if (!userId || !players) return;
    try {
      await players.updateOne({ _id: userId }, { $set: { lastSeen: Date.now() } });
    } catch (err) {
      console.warn("[WorldRoom] stampLastSeen failed", err);
    }
  }

  // Drops a session's per-connection bookkeeping.
  private forgetSession(sessionId: string) {
    void this.dropProfile(sessionId);
    this.guestIds.delete(sessionId);
    this.coopJobs.delete(sessionId);
    this.launched.delete(sessionId);
    leaveParty(this.state, sessionId, Date.now());
    for (const job of this.coop.leave(sessionId, true)) this.sendRoster(job);
    this.friendIds.delete(sessionId);
    this.state.players.delete(sessionId);
    this.userIds.delete(sessionId);
    this.identitySeq.delete(sessionId);
    this.identified.delete(sessionId);
    this.loaded.delete(sessionId);
    this.dailies.delete(sessionId);
    this.spinStates.delete(sessionId);
  }

  private spinView(s: SpinState, now: number) {
    return { spins: s.spins, nextAt: s.nextAt, serverTime: now };
  }

  // The spin fields go straight to Mongo (saveProgress never carries them).
  private async saveSpins(sessionId: string, s: SpinState) {
    const { id: userId, docs: players } = this.storeOf(sessionId);
    if (!userId || !players) return;
    try {
      await players.updateOne(
        { _id: userId },
        { $set: { spins: s.spins, spinAt: s.nextAt, updatedAt: new Date() }, $setOnInsert: { version: 1 } },
        { upsert: true },
      );
    } catch (err) {
      console.warn("[WorldRoom] saveSpins failed", err);
    }
  }

  // Stores a session's Daily Reward state. True when stored, or when there is nowhere to store it
  // (guest / no database: it lives in `dailies` for the session).
  private async saveDaily(sessionId: string, s: DailyState): Promise<boolean> {
    const { id: userId, docs: players } = this.storeOf(sessionId);
    if (!userId || !players) return true;
    try {
      await players.updateOne(
        { _id: userId },
        { $set: { ...dailyFields(s), updatedAt: new Date() }, $setOnInsert: { version: 1 } },
        { upsert: true },
      );
      return true;
    } catch (err) {
      console.warn("[WorldRoom] saveDaily failed", err);
      return false;
    }
  }

  // Applies the session's account id (verified, see `announce`; guest ids are dropped).
  // Called from both onJoin and `identify`; answers with progress / noProgress / serverError.
  private setUserId(client: Client, p: PlayerState, raw: string) {
    let userId = raw.slice(0, 128);
    // Guests (client-made `guest-...` ids) get no identity: nothing is loaded or saved for them.
    if (userId.startsWith(GUEST_ID_PREFIX)) userId = "";
    const prev = this.userIds.get(client.sessionId) || "";
    // No change (e.g. a username-only identify) -- but the very first call must still answer.
    if (userId === prev && this.identified.has(client.sessionId)) return;
    this.identified.add(client.sessionId);
    this.loaded.delete(client.sessionId); // no writes until the new identity's save is read
    const flushed = this.dropProfile(client.sessionId); // the old identity's progress
    this.spinStates.delete(client.sessionId); // nor spins
    p.signedIn = !!userId;
    p.userId = userId; // for chat bubbles over the right head

    if (userId) {
      // Evict any OTHER live session already claiming this account, so one account never has
      // two racing Mongo writers (a crashed tab lingers up to RECONNECT_SECONDS via
      // allowReconnection in onLeave).
      for (const [sid, uid] of this.userIds) {
        if (sid === client.sessionId || uid !== userId) continue;
        this.forgetSession(sid);
        const stale = this.clients.find((c) => c.sessionId === sid);
        if (stale) {
          try {
            stale.leave(CloseCode.CONSENTED);
          } catch {
            // Already gone -- nothing to clean up.
          }
        }
      }
      this.userIds.set(client.sessionId, userId);
    } else {
      // No identity: stop persisting for this connection. (The client flushes a final
      // saveProgress under the OLD id before sending `identify`.)
      this.userIds.delete(client.sessionId);
    }

    void flushed.then(() => this.loadProgress(client, userId, p));
  }

  // Loads the player's profile (account, or else the browser's guest) and sends it. `persistence`
  // { persistent } says whether the server owns this player's progress; without a database it
  // doesn't and the client keeps its own. A failed read sends `serverError` and nothing is written.
  private async loadProgress(client: Client, userId: string, p: PlayerState) {
    const guestId = this.guestIds.get(client.sessionId) ?? "";
    const id = userId || guestId;
    let loaded: Awaited<ReturnType<typeof loadProfile>> = null;
    if (id) {
      try {
        loaded = await loadProfile(id, !userId, guestId);
      } catch (err) {
        console.warn("[WorldRoom] loadProgress failed", err);
        client.send("serverError", {});
        return;
      }
    }
    // The player may have left, or switched identity again, while the read was in flight.
    if (this.state.players.get(client.sessionId) !== p || (this.userIds.get(client.sessionId) ?? "") !== userId) return;

    this.loaded.add(client.sessionId);
    const now = Date.now();
    client.send("persistence", { persistent: !!loaded });
    const doc = loaded?.doc ?? null;
    if (loaded) {
      this.profiles.set(client.sessionId, loaded.profile);
      this.push(client, true);
    }
    const spin = spinStateFrom(doc, now);
    this.spinStates.set(client.sessionId, spin);
    client.send("spins", this.spinView(spin, now));

    // Daily Reward: today's day unlocks on join (server clock), then the client gets the calendar.
    const daily = readDaily(doc);
    this.dailies.set(client.sessionId, daily);
    if (rollDaily(daily)) await this.saveDaily(client.sessionId, daily);
    if (this.dailies.get(client.sessionId) === daily) client.send("daily", dailyView(daily));
    if (userId) void loadBadges(userId).then(() => track(userId, loaded?.profile.state ?? {}));
    void this.sendLeaderboard(client);
    void this.sendCity(client);
  }
}
