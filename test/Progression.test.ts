import assert from "assert";

import { CLASS_PITY, FRANCHISE, rewardAt, SEASON, WHEEL, WIN_PACK_LIMIT, WIN_PACKS } from "../src/shared/lobby/data.js";
import {
  apply,
  classPityDue,
  coinMult,
  contractOpen,
  dailyTasks,
  fresh,
  jackpotDue,
  merge,
  poolOpen,
  poolStars,
  rerollCost,
  taskCoins,
  winPackPrice,
} from "../src/shared/rules/rules.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const ctx = (now: number, extra: object = {}) => ({ now, knobs: { coins: 1, xp: 1 }, session: {} as any, random: () => 0, ...extra });
const DAY = 86_400_000;
const T0 = SEASON.start + 3 * DAY; // inside season 1

// Plays one job on `location` and finishes it in `time` s with `maxTier` (3 = streak star).
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function play(s: any, location: string, { time = 100, maxTier = 3, contract = "normal", at = T0 } = {}) {
  const c = ctx(at);
  if (apply(s, "jobStart", { location, kind: "party", contract }, c) === false) return false;
  return apply(s, "jobFinish", { time, maxTier }, { ...c, now: at + time * 1000 + 1000 });
}

describe("progression: economy fixes", () => {
  it("adds coin bonuses instead of multiplying them", () => {
    const s = merge(null, T0);
    s.passes = { x2coins: true, plus: true };
    assert.strictEqual(coinMult(s, ctx(T0)), 2.5);
  });

  it("pays Wins per job (stars + pool tier) and doubles the first win of the day", () => {
    const s = merge(null, T0);
    const a = play(s, "backyard", { time: 100, maxTier: 3 });
    assert.strictEqual(a.stars, 3);
    assert.strictEqual(a.wins, 3);
    assert.strictEqual(a.firstWin, true);
    const b = play(s, "backyard", { time: 100, maxTier: 3, at: T0 + 10 * 60_000 });
    assert.strictEqual(b.firstWin, false);
    assert.ok(Math.abs(a.bonus - 2 * b.bonus) <= 1, "first win pays double");
  });

  it("limits Wins packs per day and raises the price of each", () => {
    const s = merge(null, T0);
    s.coins = 1e7;
    const pack = WIN_PACKS[0];
    const p0 = winPackPrice(s, pack);
    assert.ok(apply(s, "buyWinPack", { id: pack.id }, ctx(T0)));
    assert.ok(winPackPrice(s, pack) > p0);
    for (let i = 1; i < WIN_PACK_LIMIT.perDay; i++) assert.ok(apply(s, "buyWinPack", { id: pack.id }, ctx(T0)));
    assert.strictEqual(apply(s, "buyWinPack", { id: pack.id }, ctx(T0)), false, "sold out today");
    assert.ok(apply(s, "buyWinPack", { id: pack.id }, ctx(T0 + DAY)), "back tomorrow");
  });

  it("opens the next pool after a 3-star run or 3 runs", () => {
    const s = merge(null, T0);
    play(s, "backyard", { maxTier: 0, time: 9999 });
    assert.strictEqual(poolOpen(s, "kiddie", T0), false, "one 1-star run is not enough");
    play(s, "backyard", { maxTier: 3, time: 100, at: T0 + 3600_000 });
    assert.strictEqual(poolOpen(s, "kiddie", T0), true);
  });
});

describe("progression: exponential curve, contracts, mastery", () => {
  it("pays more on higher pool tiers", () => {
    assert.ok(rewardAt(8) > rewardAt(0) * 30);
  });

  it("gates contracts and pays them, unless a timed one runs late", () => {
    const s = merge(null, T0);
    assert.strictEqual(contractOpen(s, "backyard", "hard"), false);
    play(s, "backyard");
    assert.strictEqual(contractOpen(s, "backyard", "hard"), true);
    assert.strictEqual(contractOpen(s, "backyard", "nightmare"), false);
    const hard = play(s, "backyard", { contract: "hard", at: T0 + 3600_000 });
    assert.strictEqual(hard.contract, "hard");
    assert.ok(hard.mastery.gained.includes("hard"));
    // Expert needs 3 Mastery stars (clear + two + three already).
    assert.ok(poolStars(s, "backyard") >= 3);
    const late = play(s, "backyard", { contract: "expert", time: 540 * 2, at: T0 + 7200_000 });
    assert.strictEqual(late.late, true);
    assert.ok(!late.mastery.gained.includes("expert"));
  });

  it("refuses a contract the player hasn't unlocked", () => {
    const s = merge(null, T0);
    assert.strictEqual(apply(s, "jobStart", { location: "backyard", kind: "party", contract: "expert" }, ctx(T0)), false);
  });
});

describe("progression: daily tasks and bad-luck protection", () => {
  it("picks 3 tasks a day, rerolls one free then for Coins", () => {
    const s = merge(null, T0);
    const tasks = dailyTasks(s);
    assert.strictEqual(tasks.length, 3);
    assert.strictEqual(rerollCost(s), 0);
    const r = apply(s, "rerollTask", { id: tasks[0].id }, ctx(T0));
    assert.ok(r && r.id !== tasks[0].id);
    assert.ok(rerollCost(s) > 0);
    assert.ok(taskCoins(s, tasks[1]) >= tasks[1].coins);
  });

  it("guarantees All-Rounder and the wheel jackpot after a dry run", () => {
    const s = merge(null, T0);
    for (let i = 0; i < CLASS_PITY - 1; i++) apply(s, "setClass", { id: "bag" }, ctx(T0));
    assert.strictEqual(classPityDue(s), true);
    apply(s, "setClass", { id: "allRounder" }, ctx(T0));
    assert.strictEqual(classPityDue(s), false);
    for (let i = 0; i < WHEEL.pity - 1; i++) apply(s, "spinPrize", { id: "wins1" }, ctx(T0));
    assert.strictEqual(jackpotDue(s), true);
  });
});

describe("progression: franchise, seasons, cosmetics, hazards", () => {
  it("expands the franchise: resets the run, keeps the rest", () => {
    const s = merge(null, T0);
    s.pools.done.manor = true;
    s.coins = FRANCHISE.base;
    s.wins = 77;
    s.tools.brush = true;
    assert.ok(apply(s, "expandFranchise", {}, ctx(T0)));
    assert.strictEqual(s.franchise, 1);
    assert.strictEqual(s.wins, 77);
    assert.strictEqual(s.tools.brush, undefined);
    assert.deepStrictEqual(s.pools.done, {});
    assert.strictEqual(apply(s, "expandFranchise", {}, ctx(T0)), false, "manor again first");
  });

  it("starts the pass over each season", () => {
    const s = merge(null, T0);
    s.passXP = 900;
    s.passPremium = true;
    apply(s, "visit", {}, ctx(T0 + SEASON.days * DAY));
    assert.strictEqual(s.season, 2);
    assert.strictEqual(s.passXP, 0);
    assert.strictEqual(s.passPremium, false);
  });

  it("sells cosmetics for Coins or Wins, never the season ones", () => {
    const s = merge(null, T0);
    s.coins = 1e7;
    s.wins = 500;
    assert.ok(apply(s, "buyCosmetic", { id: "truck:red" }, ctx(T0)));
    assert.strictEqual(s.look.truck, "truck:red");
    assert.ok(apply(s, "buyCosmetic", { id: "skin:ice" }, ctx(T0)));
    assert.strictEqual(apply(s, "buyCosmetic", { id: "skin:sunset" }, ctx(T0)), false);
  });

  it("pays each oil slick once", () => {
    const s = fresh(T0);
    const c = ctx(T0);
    apply(s, "jobStart", { location: "hotel", kind: "party" }, { ...c, partyLocation: "hotel" });
    let paid = 0;
    for (let i = 0; i < 10; i++) if (apply(s, "jobEarn", { what: "oil" }, c)) paid++;
    assert.strictEqual(paid, 4);
  });
});
