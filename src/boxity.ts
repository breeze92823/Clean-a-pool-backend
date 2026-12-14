// Boxity (Legion) server-side calls: identity and ad-token verification, and the hosted report
// APIs. Every URL and credential comes from the variables Boxity hosting injects into the pod
// (docs.bloxity.io); nothing here ever throws into the game.
export const boxity = {
  apiUrl: () => process.env.BLOXITY_API_URL || "https://api.bloxity.io",
  gameId: () => process.env.BLOXITY_GAME_ID || "",
  gameSlug: () => process.env.BLOXITY_GAME_SLUG || process.env.BLOXITY_GAME_ID || "clean-a-pool",
  reportToken: () => process.env.BLOXITY_REPORT_TOKEN || "",
};

// Local development and tests only: take the client's word for who it is. Never set on Boxity.
export const trustClientIds = () => process.env.TRUST_CLIENT_IDS === "true";

// Stats, boards, badges and events need hosting's credential: without it they all do nothing.
export const reporting = () => !!(boxity.reportToken() && boxity.gameId());

async function call(path: string, init: { method?: string; token?: string; body?: unknown }): Promise<any> {
  try {
    const res = await fetch(`${boxity.apiUrl()}${path}`, {
      method: init.method || "POST",
      headers: { "Content-Type": "application/json", ...(init.token && { Authorization: `Bearer ${init.token}` }) },
      ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      console.warn(`[boxity] ${path} answered ${res.status}`);
      return null;
    }
    return await res.json();
  } catch (err) {
    console.warn(`[boxity] ${path} failed`, err);
    return null;
  }
}

// Who a player's Boxity token names (and the look Boxity has on file for them), or null
// (refused, unreachable, no token).
export async function verifyPlayer(token: unknown): Promise<{ id: string; outfitKey: string } | null> {
  if (typeof token !== "string" || !token || token.length > 4096) return null;
  const r = await call("/v1/auth/game-token/verify", { token, body: { gameSlug: boxity.gameSlug() } });
  if (r?.valid === false || typeof r?.user?._id !== "string") return null;
  const key = r.user.outfitKey;
  return { id: r.user._id, outfitKey: typeof key === "string" && key.length <= 1024 ? key : "" };
}

// A rewarded-ad token: verifies once, for this game, shortly after the ad.
export async function verifyAdReward(rewardToken: unknown, userId: string): Promise<boolean> {
  if (typeof rewardToken !== "string" || !rewardToken || rewardToken.length > 4096) return false;
  const r = await call("/v1/ads/reward/verify", { body: { gameSlug: boxity.gameSlug(), rewardToken } });
  // An ad watched on another account does not pay this one.
  return r?.valid === true && !(r.userId && userId && r.userId !== userId);
}

// A hosted report API call (stats, leaderboards, badges, events).
export function hosted(path: string, body?: unknown, method = "POST"): Promise<any> {
  if (!reporting()) return Promise.resolve(null);
  return call(path, { method, token: boxity.reportToken(), body });
}
