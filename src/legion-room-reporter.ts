// Boxity cross-pod room directory: pushes this pod's live rooms (and so every connected player) to
// the matchmaker every ~2s, so the Esc menu / "Open Rooms" list, friend joins and join-by-id work
// across pods. No-op unless deployed by Boxity hosting (BLOXITY_REPORT_TOKEN,
// MATCHMAKER_REPORT_URL, BLOXITY_GAME_ID), so it is safe locally. From the "Show live rooms"
// reporter on docs.bloxity.io.
import { matchMaker } from "colyseus";

export async function reportRooms(): Promise<void> {
  const base = process.env.MATCHMAKER_REPORT_URL;
  const token = process.env.BLOXITY_REPORT_TOKEN;
  const gameId = process.env.BLOXITY_GAME_ID;
  const podName = process.env.POD_NAME || process.env.HOSTNAME || "";
  if (!base || !token || !gameId) return;

  try {
    const listings = await matchMaker.query({});
    const rooms = listings.map((listing) => {
      const metadata = (listing.metadata || {}) as Record<string, unknown>;
      return {
        colyseusRoomId: listing.roomId,
        name: listing.name || undefined,
        clients: listing.clients ?? 0,
        maxClients: listing.maxClients ?? 0,
        locked: !!listing.locked,
        private: !!listing.private,
        started: !!metadata.started,
        metadata: listing.metadata || undefined,
      };
    });
    const players = rooms.reduce((total, room) => total + (room.clients || 0), 0);
    const res = await fetch(`${base.replace(/\/$/, "")}/${gameId}/rooms`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ podName, players, rooms }),
      signal: AbortSignal.timeout(4_000),
    });
    if (!res.ok) warn(`answered ${res.status}`);
    else failing = false;
  } catch (err) {
    warn(String(err)); // best-effort: the directory tolerates gaps
  }
}

// Once per outage, not every 2s.
let failing = false;
function warn(why: string): void {
  if (!failing) console.warn(`[rooms] report failed: ${why}`);
  failing = true;
}

// Call once, after listen().
export function installRoomReporter(): void {
  if (!process.env.MATCHMAKER_REPORT_URL) return;
  setInterval(() => void reportRooms(), 2000).unref();
  void reportRooms();
}
