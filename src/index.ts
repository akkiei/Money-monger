import "dotenv/config";
import { Server } from "colyseus";
import { WebSocketTransport } from "@colyseus/ws-transport";
import { createServer } from "http";
import { GameRoom } from "./rooms/GameRoom";
import { supabase } from "./lib/supabase";
const PORT = Number(process.env.PORT) || 2567;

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

gameServer.define("game_room", GameRoom);

gameServer.listen(PORT).then(() => {
  console.log(`✅ Colyseus running on ws://localhost:${PORT}`);
});
