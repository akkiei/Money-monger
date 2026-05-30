import { Room, Client } from 'colyseus';

export class GameRoom extends Room {

  onCreate(options: Record<string, unknown>) {
    console.log(`[GameRoom] created — roomId: ${this.roomId}`);

    this.onMessage('ping', (client, data) => {
      console.log(`[GameRoom] ping from ${client.sessionId}`);
      this.broadcast('pong', { from: client.sessionId, ts: Date.now() });
    });
  }

  onJoin(client: Client) {
    console.log(`[GameRoom] ${client.sessionId} joined`);
    client.send('welcome', {
      message: '✅ Connected to game server',
      roomId: this.roomId,
    });
  }

  onLeave(client: Client, consented: boolean) {
    console.log(`[GameRoom] ${client.sessionId} left (consented: ${consented})`);
  }

  onDispose() {
    console.log('[GameRoom] disposed');
  }
}
