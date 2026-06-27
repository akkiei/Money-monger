/**
 * pm2 process definition for the Colyseus game server.
 *
 * SINGLE instance / fork mode is intentional: room state lives in memory, so
 * the server must not be cluster-forked. A pm2 reload restarts the process;
 * connected clients reconnect and rooms rehydrate from the latest DB snapshot
 * (see GameRoom.tryRehydrate), so a deploy is a brief blip, not data loss.
 *
 * Runtime env (PORT, SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY) comes from the
 * `.env` file in this directory on the VM — loaded by `import "dotenv/config"`
 * because pm2 sets `cwd` here. The .env is managed on the VM, never in CI.
 */
module.exports = {
  apps: [
    {
      name: 'boardgame-server',
      script: 'dist/index.js',
      cwd: __dirname,
      instances: 1,
      exec_mode: 'fork',
      autorestart: true,
      max_restarts: 10,
      max_memory_restart: '512M',
      env: { NODE_ENV: 'production' },
    },
  ],
};
