// ─── Primitives ───────────────────────────────────────────────
export type PlayerId   = string;
export type TileId     = string;
export type TokenColor = 'red' | 'blue' | 'green' | 'yellow';
export type AILevel    = 'easy' | 'normal' | 'hard';

// ─── Tile ─────────────────────────────────────────────────────
export type TileType =
  | 'start' | 'setback' | 'rest_stop' | 'go_to_setback'
  | 'property' | 'utility' | 'tax'
  | 'card_chance' | 'card_community';

export interface Tile {
  id: TileId;
  index: number;
  type: TileType;
  districtId?: string;
  price?: number;
  rentLadder?: number[];       // [base, 1tower, 2tower, 3tower, HQ]
  mortgageValue?: number;
  buildCost?: number;
}

export interface Deed {
  tileId: TileId;
  ownerId: PlayerId | null;
  buildings: 0 | 1 | 2 | 3 | 4;
  mortgaged: boolean;
}

// ─── Player ───────────────────────────────────────────────────
export type PlayerStatus     = 'active' | 'bankrupt' | 'spectator';
export type ConnectionStatus = 'online' | 'reconnecting' | 'offline';

export interface Player {
  id: PlayerId;
  name: string;
  color: TokenColor;
  isAI: boolean;
  aiLevel?: AILevel;
  cash: number;
  position: TileId;
  status: PlayerStatus;
  connection: ConnectionStatus;
  recoveryCards: number;
  setback?: { turnsLeft: number; recoveryAttempts: number };
}

// ─── Game ─────────────────────────────────────────────────────
export type GamePhase =
  | 'lobby' | 'playing' | 'auction' | 'round_vote' | 'game_over';

export interface GameConfig {
  maxRounds: number | null;
  allowContinueVote: boolean;
  quickMode: boolean;
  auctionUnsold: boolean;
  doubleSalaryOnStart: boolean;
}

export interface Auction {
  tileId: TileId;
  currentBid: number;
  leaderId: PlayerId | null;
  foldedIds: PlayerId[];
  endsAt: number;
}

export interface ContinueVote {
  votes: Record<PlayerId, 'continue' | 'end'>;
  endsAt: number;
}

export interface GameState {
  roomId: string;
  code: string;
  themeId: string;
  phase: GamePhase;
  config: GameConfig;
  round: number;
  turnOrder: PlayerId[];
  turnIndex: number;
  roundAnchor: PlayerId;
  players: Record<PlayerId, Player>;
  tiles: Tile[];
  deeds: Record<TileId, Deed>;
  pendingAuction?: Auction;
  pendingVote?: ContinueVote;
  log: GameEvent[];
  version: number;
  rngSeed: string;
  rngCursor: number;
}

// ─── Events (server → client) ─────────────────────────────────
export type GameEventType =
  | 'ROOM_UPDATED' | 'PLAYER_JOINED' | 'PLAYER_LEFT' | 'PLAYER_PRESENCE'
  | 'GAME_STARTED' | 'ROLL_RESULT' | 'MOVE' | 'SALARY_PAID'
  | 'PURCHASE' | 'AUCTION_STARTED' | 'AUCTION_BID' | 'AUCTION_WON'
  | 'RENT_CHARGED' | 'TAX_PAID' | 'CARD_DRAWN'
  | 'SETBACK_APPLIED' | 'SETBACK_RESOLVED'
  | 'BUILD_CHANGED' | 'MORTGAGE_CHANGED'
  | 'TRADE_PROPOSED' | 'TRADE_SETTLED' | 'TRADE_DECLINED'
  | 'RAISE_FUNDS_REQUIRED' | 'BANKRUPTCY'
  | 'TURN_CHANGED' | 'ROUND_COMPLETED' | 'ROUND_LIMIT_REACHED'
  | 'VOTE_STARTED' | 'VOTE_UPDATED' | 'VOTE_RESULT'
  | 'GAME_OVER' | 'STATE_SYNC' | 'ERROR';

export interface GameEvent {
  type: GameEventType;
  version: number;
  payload: Record<string, unknown>;
  feed?: string;
  ts: number;
}

// ─── Commands (client → server) ───────────────────────────────
export type CommandType =
  | 'JOIN' | 'REJOIN' | 'LEAVE' | 'SET_CONFIG' | 'START_GAME'
  | 'ROLL' | 'BUY' | 'PASS' | 'BID' | 'FOLD'
  | 'BUILD' | 'SELL_BUILDING' | 'MORTGAGE' | 'UNMORTGAGE'
  | 'PROPOSE_TRADE' | 'RESPOND_TRADE'
  | 'RAISE_FUNDS_DONE' | 'DECLARE_BANKRUPTCY'
  | 'RESOLVE_SETBACK' | 'END_TURN' | 'VOTE_CONTINUE';

export interface Command {
  type: CommandType;
  requestId: string;
  payload?: Record<string, unknown>;
}
