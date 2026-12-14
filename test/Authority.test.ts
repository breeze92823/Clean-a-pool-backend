import assert from "assert";
import { existsSync, readFileSync } from "fs";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { WorldState } from "../src/rooms/schema/WorldState.js";
import { __setGuestsForTest, __setPlayersForTest } from "../src/db.js";
import { apply, fresh, minJobTime } from "../src/shared/rules/rules.js";
import { fakePlayers, sleep } from "./fakePlayers.js";
import { testServer } from "./server.js";

const ctx = (now: number) => ({ now, knobs: { coins: 1, xp: 1 }, session: {} as any, random: () => 0 });

describe("economy rules", () => {
  it("is the same code as the client's", function () {
    if (!existsSync("../Clean-a-pool/src")) return this.skip(); // CI only has this repo
    const text = (p: string) => readFileSync(p, "utf8").replace(/\r\n/g, "\n");
    for (const f of ["rules/rules.js", "lobby/data.js", "level/data.js"]) {
      assert.strictEqual(text(`src/shared/${f}`), text(`../Clean-a-pool/src/${f}`), `${f}: run \`npm run sync-rules\` in the client`);
    }
  });

  it("refuses what can't be afforded or hasn't happened", () => {
    const s: any = fresh(0);
    assert.strictEqual(apply(s, "buyGamepass", { id: "plus" }, ctx(0)), false);
    assert.strictEqual(apply(s, "claimPass", { tier: 10, track: "free" }, ctx(0)), false);
    assert.strictEqual(apply(s, "jobEarn", { what: "section" }, ctx(0)), false, "no job running");
    assert.strictEqual(s.coins, fresh(0).coins);
  });

  it("limits what one pool job can pay", () => {
    const s: any = fresh(0);
    const c = ctx(1000);
    apply(s, "jobStart", { location: "backyard", kind: "party" }, c);
    for (let i = 0; i < 500; i++) apply(s, "jobEarn", { what: "scrub", n: 1e9 }, c);
    assert.strictEqual(s.coins, fresh(0).coins + 80 * 6 * 3);
    assert.strictEqual(apply(s, "jobFinish", { time: 1, maxTier: 3 }, c), false, "too soon");
    const done: any = apply(s, "jobFinish", { time: 1, maxTier: 3 }, { ...c, now: 1000 + 600_000 });
    assert.strictEqual(done.time, minJobTime(540), "a claimed time below the floor counts as the floor");
    assert.strictEqual(s.pools.done.backyard, true);
    assert.strictEqual(apply(s, "jobFinish", {}, c), false, "paid once");
  });
});

describe("server authority", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;
  before(async () => (colyseus = await testServer()));
  beforeEach(async () => await colyseus.cleanup());
  afterEach(() => {
    __setPlayersForTest(null);
    __setGuestsForTest(null);
  });

  // The fakes answer reads only after release(), so the handlers are in place first.
  async function join(room: any, options: object, ...fakes: { release: () => void }[]) {
    const c = await colyseus.connectTo(room, options);
    const got: { profile: any; results: any[] } = { profile: null, results: [] };
    c.onMessage("profile", (m: any) => (got.profile = m));
    c.onMessage("actResult", (m: any) => got.results.push(m));
    for (const f of fakes) f.release();
    if (!fakes.length) c.send("sync"); // nothing gated: the first profile may be gone already
    await sleep(200);
    return { c, got };
  }

  it("applies actions itself, stores the result and ignores values the client sends", async () => {
    const players = fakePlayers();
    __setPlayersForTest(players);
    const room = await colyseus.createRoom<WorldState>("world", {});
    const { c, got } = await join(room, { userId: "u1", username: "Ann" }, players);
    assert.strictEqual(got.profile.state.coins, 1500);

    c.send("act", { seq: 1, type: "spinPrize", args: { id: "wins5" } });
    c.send("act", { seq: 2, type: "buyTool", args: { id: "starter" } });
    c.send("act", { seq: 3, type: "buyTool", args: { id: "cyclone" } });
    await sleep(800);
    assert.deepStrictEqual(got.results.map((r) => r.ok), [false, false, false], "starter pack costs more than 1500");
    assert.strictEqual(got.profile.state.coins, 1500);

    c.send("act", { seq: 4, type: "chest", args: {} });
    await sleep(800);
    assert.ok(got.results[3].ok && got.results[3].result.coins >= 600);
    await sleep(2200); // stored a moment after the change
    const doc = players.docs.get("u1") as any;
    assert.strictEqual(doc.coins, got.profile.state.coins);
    assert.strictEqual(got.profile.seq, 4);
  });

  it("keeps a guest's progress and moves it into their new account once", async () => {
    const players = fakePlayers();
    const guests = fakePlayers();
    __setPlayersForTest(players);
    __setGuestsForTest(guests);
    const room = await colyseus.createRoom<WorldState>("world", {});
    const { c, got } = await join(room, { userId: "guest-abc123", guestId: "guest-abc123" }, players, guests);
    c.send("act", { seq: 1, type: "chest", args: {} });
    await sleep(800);
    const earned = got.profile.state.coins;
    assert.ok(earned > 1500);
    assert.strictEqual(players.docs.size, 0, "a guest is never among the accounts");

    c.send("identify", { userId: "u2", guestId: "guest-abc123" });
    await sleep(2200);
    await sleep(600);
    assert.strictEqual(got.profile.state.coins, earned);
    assert.strictEqual(guests.docs.size, 0);
    assert.strictEqual((players.docs.get("u2") as any).coins, earned);

    const other = await join(room, { userId: "u3", guestId: "guest-abc123" });
    assert.strictEqual(other.got.profile.state.coins, 1500, "the guest save is used up");
  });

  it("charges for a spin pack before adding the spins", async () => {
    const players = fakePlayers();
    __setPlayersForTest(players);
    const room = await colyseus.createRoom<WorldState>("world", {});
    const { c, got } = await join(room, { userId: "u1" }, players);
    let spins = 0;
    c.onMessage("spins", (m: any) => (spins = m.spins));
    c.send("buySpins", { count: 1 }); // 2500 Coins, has 1500
    await sleep(300);
    assert.strictEqual(spins, 0);
    assert.strictEqual(got.profile.state.coins, 1500);
  });
});
