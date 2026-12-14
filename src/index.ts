import { listen } from "@colyseus/tools";

import app from "./app.config.js";
import { connectDb } from "./db.js";
import { flush, startPlatform } from "./platform.js";
import { installRoomReporter } from "./legion-room-reporter.js";

// Player-progress persistence (src/db.ts) connects before the room accepts
// players; connectDb() itself never throws or hangs (degrades to "no persistence").
await connectDb();

// Listens on PORT (or 2567).
const server = await listen(app);
server.onShutdown(flush); // the last minute's stats before the pod goes
void startPlatform();
installRoomReporter(); // rooms and players for the Esc menu; no-op outside Boxity
