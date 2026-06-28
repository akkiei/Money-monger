import "dotenv/config";
import { Server } from "colyseus";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { createServer } from "http";
import { networkInterfaces } from "os";
import { GameRoom } from "./rooms/GameRoom";
import { supabase } from "./lib/supabase";
const PORT = Number(process.env.PORT) || 2567;

// First non-internal IPv4 — the address a phone on the same Wi-Fi must use
// (the client's EXPO_PUBLIC_GAME_WS_URL). Falls back to localhost if offline.
function lanIP(): string {
  for (const ifaces of Object.values(networkInterfaces())) {
    for (const i of ifaces ?? []) {
      if (i.family === "IPv4" && !i.internal) return i.address;
    }
  }
  return "localhost";
}

supabase
  .from("rooms")
  .select("count")
  .then(({ error }) => {
    if (error) {
      console.error("❌ Supabase connection failed:", error.message);
    } else {
      console.log("✅ Supabase connected");
    }
  });

const httpServer = createServer();

const gameServer = new Server({
  transport: new WebSocketTransport({ server: httpServer }),
});

// filterBy(['code']) routes a guest's join({code}) to the host's room.
gameServer.define("game_room", GameRoom).filterBy(["code"]);

gameServer.listen(PORT).then(() => {
  const ip = lanIP();
  console.log(`✅ Colyseus running on ws://localhost:${PORT}`);
  console.log(`📱 On-device (same Wi-Fi): ws://${ip}:${PORT}`);
  console.log(`   → set client .env  EXPO_PUBLIC_GAME_WS_URL=ws://${ip}:${PORT}`);
});
