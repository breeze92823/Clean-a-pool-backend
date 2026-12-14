import { CoopJobs } from "../src/coop.js";
import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { WorldState } from "../src/rooms/schema/WorldState.js";
import { __resetCityBoardForTest, sanitizeResult, weekStart } from "../src/cityboard.js";
import { sanitizeCoopEvent } from "../src/coop.js";
import { sleep } from "./fakePlayers.js";
import { testServer } from "./server.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function next(client: any, type: string): Promise<any> {
  return new Promise((resolve) => {
    const off = client.onMessage(type, (m: unknown) => {
      if (typeof off === "function") off();
      resolve(m);
    }) as unknown;
  });
}

describe("co-op pool history", () => {
  it("brings a member who (re)joins up to date", () => {
    const jobs = new CoopJobs();
    jobs.launch("j", "backyard", ["a", "b"], 0);
    const job = jobs.join("j", "a", 1)!;
    jobs.record(job, "trash", [4, 4, 7]);
    jobs.record(job, "phase", [1]);
    jobs.record(job, "clear", [0, 12]);
    jobs.record(job, "stamps", [1, 2, 3]);
    assert.deepStrictEqual(jobs.history(job), [
      { t: "trash", d: [4, 7] },
      { t: "phase", d: [1] },
      { t: "clear", d: [0, 12] },
    ]);
  });
});

describe("co-op scrubbing + city board", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;
  before(async () => (colyseus = await testServer()));
  beforeEach(async () => {
    __resetCityBoardForTest();
    await colyseus.cleanup();
  });

  it("relays stamps between the launched members of one job only", async () => {
    const room = await colyseus.createRoom<WorldState>("world", {});
    const a = await colyseus.connectTo(room, { userId: "guest-a", username: "Ann" });
    const b = await colyseus.connectTo(room, { userId: "guest-b", username: "Bo" });
    const c = await colyseus.connectTo(room, { userId: "guest-c", username: "Cy" });
    a.send("padEnter", { pad: 0 });
    await sleep(30);
    a.send("padSetup", { pad: 0, location: "hottub", size: 2 });
    await sleep(30);
    b.send("padEnter", { pad: 0 });
    await sleep(30);
    room.state.parties[0].endsAt = Date.now();
    const [la] = await Promise.all([next(a, "partyLaunch"), next(b, "partyLaunch")]);
    const jobId = la.jobId;

    // An outsider can't join the relay.
    const cj = next(c, "coopJoined");
    c.send("coopJoin", { jobId });
    assert.strictEqual((await cj).ok, false);

    const ra = next(a, "coopRoster");
    a.send("coopJoin", { jobId });
    assert.deepStrictEqual((await ra).active, [a.sessionId]);
    const rb = next(b, "coopRoster");
    b.send("coopJoin", { jobId });
    const roster = await rb;
    assert.deepStrictEqual(roster.names, ["Ann", "Bo"]);

    const got = next(b, "coopEvent");
    const stamp = [0.5, -1.1, 9, 0, 1, 0, 0.5, 0.2, 1, 1];
    a.send("coopEvent", { jobId, t: "stamps", d: stamp });
    const ev = await got;
    assert.deepStrictEqual(ev, { from: a.sessionId, t: "stamps", d: stamp });

    // Malformed events are dropped.
    let leaked = false;
    b.onMessage("coopEvent", () => (leaked = true));
    a.send("coopEvent", { jobId, t: "teleport", d: [1] });
    a.send("coopEvent", { jobId, t: "stamps", d: [NaN] });
    c.send("coopEvent", { jobId, t: "stamps", d: [1] });
    await sleep(60);
    assert.strictEqual(leaked, false);

    // Leaving re-sends the roster to whoever is left.
    const rb2 = next(b, "coopRoster");
    a.send("coopLeave", { jobId });
    assert.deepStrictEqual((await rb2).active, [b.sessionId]);
  });

  it("bounds co-op events and job results", () => {
    assert.strictEqual(sanitizeCoopEvent("stamps", new Array(10_000).fill(1)), null);
    assert.strictEqual(sanitizeCoopEvent("trash", [1e9]), null);
    assert.deepStrictEqual(sanitizeCoopEvent("trash", [3, 4]), { t: "trash", d: [3, 4] });
    assert.strictEqual(sanitizeResult({ location: "moon", time: 100, stars: 3 }), null);
    assert.strictEqual(sanitizeResult({ location: "backyard", time: 2, stars: 3 }), null);
    // Over par: no speed star.
    assert.strictEqual(sanitizeResult({ location: "backyard", time: 900, stars: 3 })?.stars, 2);
    // Weeks start on Monday 00:00 UTC.
    assert.strictEqual(new Date(weekStart(Date.UTC(2026, 11, 17, 15))).toISOString(), "2026-12-14T00:00:00.000Z");
  });

  it("ranks this week's jobs by pace and stars and sends the board to everyone", async () => {
    const room = await colyseus.createRoom<WorldState>("world", {});
    const a = await colyseus.connectTo(room, { userId: "guest-a", username: "Ann" });
    const b = await colyseus.connectTo(room, { userId: "guest-b", username: "Bo" });
    await sleep(50);
    a.send("jobResult", { location: "backyard", time: 270, stars: 3 }); // pace 0.5
    await sleep(40);
    const bb = new Promise<any>((resolve) => {
      b.onMessage("cityBoard", (m: any) => {
        if (m.stars.length === 2) resolve(m);
      });
    });
    b.send("jobResult", { location: "hottub", time: 108, stars: 2 }); // pace 0.4
    const board = await bb;
    assert.deepStrictEqual(board.fastest.map((r: any) => r.name), ["Bo", "Ann"]);
    assert.deepStrictEqual(board.stars, [{ name: "Ann", value: 3 }, { name: "Bo", value: 2 }]);
    assert.strictEqual(board.pools.backyard[0].time, 270);
    assert.ok(board.resetsAt > Date.now());
  });
});
