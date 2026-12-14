import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { WorldState } from "../src/rooms/schema/WorldState.js";
import { CLASS_WEIGHTS, DAILY_DAYS, SPIN_WEDGES } from "../src/constants.js";
import { readDaily, rollDaily, skipDaily } from "../src/daily.js";
import { rollClass } from "../src/spin.js";
import { sleep } from "./fakePlayers.js";
import { testServer } from "./server.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const quiet = (c: any) => ["clock", "progress", "noProgress", "leaderboard", "daily", "spins"].forEach((t) => c.onMessage(t, () => {}));

describe("lobby economy rules", () => {
  it("wheel odds add up to 100% and include the server-owned spin bonus", () => {
    assert.strictEqual(Math.round(SPIN_WEDGES.reduce((n, w) => n + w.weight, 0) * 10) / 10, 100);
    assert.ok(SPIN_WEDGES.some((w) => w.id === "spins8"));
  });

  it("rolls classes by weight and never the starter class", () => {
    assert.strictEqual(Math.round(CLASS_WEIGHTS.reduce((n, w) => n + w.weight, 0)), 100);
    assert.strictEqual(rollClass(0).id, CLASS_WEIGHTS[0].id);
    assert.strictEqual(rollClass(0.9999).id, "allRounder");
  });

  it("Skip Rewards claims exactly the days not yet claimed", () => {
    const s = readDaily(null);
    rollDaily(s, 10);
    s.claimed = [0];
    assert.deepStrictEqual(skipDaily(s, DAILY_DAYS), [1, 2, 3, 4, 5, 6]);
    assert.strictEqual(s.day, DAILY_DAYS);
    assert.deepStrictEqual(skipDaily(s, DAILY_DAYS), [], "nothing left to claim");
  });
});

describe("lobby economy room", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;
  before(async () => (colyseus = await testServer()));
  beforeEach(async () => await colyseus.cleanup());

  it("sells spin packs, skips the daily calendar and rolls classes", async () => {
    const room = await colyseus.createRoom<WorldState>("world", {});
    const c = await colyseus.connectTo(room, { userId: "guest-e" });
    quiet(c);
    await sleep(100);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const got: Record<string, any> = {};
    for (const t of ["spins", "dailySkipResult", "classResult"]) c.onMessage(t, (m: unknown) => (got[t] = m));
    c.send("buySpins", { count: 5 });
    c.send("buySpins", { count: 7 }); // not a pack: ignored
    c.send("dailySkip");
    c.send("classRoll");
    await sleep(150);
    assert.strictEqual(got.spins.spins, 6, "1 starting spin + a 5 pack");
    assert.strictEqual(got.dailySkipResult.ok, true);
    assert.strictEqual(got.dailySkipResult.days.length, DAILY_DAYS);
    assert.ok(CLASS_WEIGHTS.some((w) => w.id === got.classResult.id));
  });
});
