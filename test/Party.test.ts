import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { WorldState } from "../src/rooms/schema/WorldState.js";
import { PARTY_PADS } from "../src/constants.js";
import { sleep } from "./fakePlayers.js";
import { testServer } from "./server.js";

// Waits for the next message of `type` on a test client.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function next(client: any, type: string): Promise<any> {
  return new Promise((resolve) => {
    const off = client.onMessage(type, (m: unknown) => {
      if (typeof off === "function") off();
      resolve(m);
    }) as unknown;
  });
}

describe("party pads", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;
  before(async () => (colyseus = await testServer()));
  beforeEach(async () => await colyseus.cleanup());

  it("hosts, sets up, admits members, caps the size and launches everyone", async () => {
    const room = await colyseus.createRoom<WorldState>("world", {});
    assert.strictEqual(room.state.parties.length, PARTY_PADS);
    const a = await colyseus.connectTo(room, { userId: "guest-a", username: "Ann" });
    const b = await colyseus.connectTo(room, { userId: "guest-b", username: "Bo" });
    const c = await colyseus.connectTo(room, { userId: "guest-c", username: "Cy" });

    const ra = next(a, "padResult");
    a.send("padEnter", { pad: 2 });
    assert.deepStrictEqual({ ok: (await ra).ok, role: (await ra).role }, { ok: true, role: "host" });
    const party = room.state.parties[2];
    assert.strictEqual(party.phase, "setup");

    // Nobody else may step on while the host is choosing.
    const rb0 = next(b, "padResult");
    b.send("padEnter", { pad: 2 });
    assert.strictEqual((await rb0).reason, "busy");

    // Bad choices are refused; a good one opens the party.
    const bad = next(a, "padSetupResult");
    a.send("padSetup", { pad: 2, location: "moon", size: 2 });
    assert.strictEqual((await bad).reason, "location");
    const good = next(a, "padSetupResult");
    a.send("padSetup", { pad: 2, location: "backyard", size: 2, friendsOnly: false });
    assert.strictEqual((await good).ok, true);
    assert.strictEqual(party.phase, "forming");
    assert.strictEqual(party.location, "backyard");

    const rb = next(b, "padResult");
    b.send("padEnter", { pad: 2 });
    assert.strictEqual((await rb).role, "member");
    const rc = next(c, "padResult");
    c.send("padEnter", { pad: 2 });
    assert.strictEqual((await rc).reason, "full");

    // Full: the countdown drops to PARTY_FULL_MS; force it now and both members launch together.
    party.endsAt = Date.now();
    const [la, lb] = await Promise.all([next(a, "partyLaunch"), next(b, "partyLaunch")]);
    assert.strictEqual(la.jobId, lb.jobId);
    assert.deepStrictEqual(la.names, ["Ann", "Bo"]);
    assert.strictEqual(party.phase, "departing");
  });

  it("hands the party on when the host leaves and frees the pad when it empties", async () => {
    const room = await colyseus.createRoom<WorldState>("world", {});
    const a = await colyseus.connectTo(room, { userId: "guest-a", username: "Ann" });
    const b = await colyseus.connectTo(room, { userId: "guest-b", username: "Bo" });
    a.send("padEnter", { pad: 0 });
    await sleep(30);
    a.send("padSetup", { pad: 0, location: "backyard", size: 4 });
    await sleep(30);
    b.send("padEnter", { pad: 0 });
    await sleep(30);
    const party = room.state.parties[0];
    a.send("padLeave", {});
    await sleep(30);
    assert.strictEqual(party.host, b.sessionId);
    await b.leave();
    await sleep(50);
    assert.strictEqual(party.phase, "idle");
    assert.strictEqual(party.members.length, 0);
  });

  it("Friends Only admits only friends", async () => {
    const room = await colyseus.createRoom<WorldState>("world", {});
    const a = await colyseus.connectTo(room, { userId: "u-a", username: "Ann" });
    const b = await colyseus.connectTo(room, { userId: "u-b", username: "Bo" });
    const c = await colyseus.connectTo(room, { userId: "u-c", username: "Cy" });
    a.send("friends", { ids: ["u-b"] });
    a.send("padEnter", { pad: 1 });
    await sleep(30);
    a.send("padSetup", { pad: 1, location: "backyard", size: 4, friendsOnly: true });
    await sleep(30);
    const rc = next(c, "padResult");
    c.send("padEnter", { pad: 1 });
    assert.strictEqual((await rc).reason, "friends");
    const rb = next(b, "padResult");
    b.send("padEnter", { pad: 1 });
    assert.strictEqual((await rb).ok, true);
  });
});
