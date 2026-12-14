import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { WorldState } from "../src/rooms/schema/WorldState.js";
import { __setPlayersForTest } from "../src/db.js";
import { flush, loadBadges, track } from "../src/platform.js";
import { reportRooms } from "../src/legion-room-reporter.js";
import { fakePlayers, sleep } from "./fakePlayers.js";
import { testServer } from "./server.js";

// Stands in for api.bloxity.io; everything else goes to the real fetch.
function fakeBoxity(answer: (path: string, body: any, headers: any) => unknown) {
  const real = globalThis.fetch;
  const calls: { path: string; body: any }[] = [];
  globalThis.fetch = (async (url: any, init: any) => {
    if (!String(url).startsWith("https://api.bloxity.io")) return real(url, init);
    const path = String(url).slice("https://api.bloxity.io".length);
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, body });
    return new Response(JSON.stringify(answer(path, body, init.headers)), { status: 200 });
  }) as typeof fetch;
  return { calls, restore: () => (globalThis.fetch = real) };
}

describe("boxity", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;
  before(async () => (colyseus = await testServer()));
  beforeEach(async () => await colyseus.cleanup());
  afterEach(() => {
    process.env.TRUST_CLIENT_IDS = "true";
    delete process.env.BLOXITY_REPORT_TOKEN;
    delete process.env.BLOXITY_GAME_ID;
    __setPlayersForTest(null);
  });

  it("takes the account from the verified token, never from the client's claim", async () => {
    process.env.TRUST_CLIENT_IDS = "false";
    const api = fakeBoxity((_path, _body, h) => (h.Authorization === "Bearer good" ? { valid: true, user: { _id: "real" } } : { valid: false }));
    try {
      __setPlayersForTest(fakePlayers());
      const room = await colyseus.createRoom<WorldState>("world", {});
      const a = await colyseus.connectTo(room, { userId: "victim", token: "good" });
      const b = await colyseus.connectTo(room, { userId: "victim" });
      await sleep(150);
      assert.strictEqual(room.state.players.get(a.sessionId)!.userId, "real");
      assert.strictEqual(room.state.players.get(b.sessionId)!.userId, "");
      assert.strictEqual(room.state.players.get(b.sessionId)!.signedIn, false);
    } finally {
      api.restore();
    }
  });

  it("reports every room and player to the matchmaker, with 24 seats a room", async () => {
    const api = fakeBoxity(() => ({ ok: true }));
    process.env.MATCHMAKER_REPORT_URL = "https://api.bloxity.io/report/";
    process.env.BLOXITY_REPORT_TOKEN = "t";
    process.env.BLOXITY_GAME_ID = "clean-a-pool";
    try {
      const room = await colyseus.createRoom<WorldState>("world", {});
      await colyseus.connectTo(room, { userId: "guest-1" });
      await colyseus.connectTo(room, { userId: "guest-2" });
      await reportRooms();
      const report = api.calls.find((c) => c.path === "/report/clean-a-pool/rooms")!.body;
      assert.strictEqual(report.players, 2);
      const listed = report.rooms.find((r: any) => r.colyseusRoomId === room.roomId);
      assert.deepStrictEqual([listed.clients, listed.maxClients, listed.private], [2, 24, false]);
    } finally {
      delete process.env.MATCHMAKER_REPORT_URL;
      api.restore();
    }
  });

  it("adds a spin only for a verified ad token", async () => {
    const api = fakeBoxity((_path, body) => ({ valid: body.rewardToken === "watched" }));
    try {
      const room = await colyseus.createRoom<WorldState>("world", {});
      const c = await colyseus.connectTo(room, { userId: "guest-ad" });
      const results: any[] = [];
      c.onMessage("adSpinResult", (m: any) => results.push(m));
      await sleep(100);
      c.send("adSpin", { rewardToken: "fake" });
      await sleep(100);
      c.send("adSpin", { rewardToken: "watched" });
      await sleep(100);
      assert.deepStrictEqual(results.map((r) => r.ok), [false, true]);
      assert.strictEqual(results[1].spins, 2);
    } finally {
      api.restore();
    }
  });

  it("reports boards, stats and new badges from saved progress, and nothing without the token", async () => {
    const api = fakeBoxity((path) => (path.endsWith("/owned") ? { owned: {} } : { ok: true }));
    try {
      track("u1", { coins: 5 });
      await flush();
      assert.strictEqual(api.calls.length, 0);

      process.env.BLOXITY_REPORT_TOKEN = "t";
      process.env.BLOXITY_GAME_ID = "clean-a-pool";
      await loadBadges("u1");
      track("u1", { coins: 1200, stats: { restores: 1 } });
      await flush();
      const report = api.calls.find((c) => c.path.includes("/leaderboards/"))!.body;
      assert.deepStrictEqual(report.scores, [
        { board: "coins", userId: "legion_u1", score: 1200 },
        { board: "restores", userId: "legion_u1", score: 1 },
      ]);
      assert.strictEqual(api.calls.find((c) => c.path.endsWith("/stats"))!.body.players[0].values.pools_restored, 1);
      assert.deepStrictEqual(api.calls.find((c) => c.path.endsWith("/award"))!.body.awards, [{ userId: "legion_u1", key: "first_clean" }]);
    } finally {
      api.restore();
    }
  });
});
