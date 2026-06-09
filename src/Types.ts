// Shared match-state interfaces and gameplay constants for the
// bomb_realtime_match handler. Authoritative server types only — these are the
// single source of truth for state shape (mirrored client-side in Phase 3).

type CardType = "freeze" | "push" | "pull" | "timerIncrease" | "skip";

interface PlayerState {
  userId: string;
  sessionId: string;
  username: string | null;
  characterName: string | null;
  currentTile: number; // 0–39
  isAlive: boolean;
  hasBomb: boolean;
  isFrozen: boolean;
  handCards: CardType[]; // max MAX_HAND_CARDS items
  connected: boolean;
}

interface BombState {
  currentHolderUserId: string | null;
  counterValue: number; // steps remaining before explosion
  isActive: boolean;
}

interface MatchState {
  players: PlayerState[];
  bomb: BombState;
  currentTurnUserId: string | null;
  turnOrderUserIds: string[];
  phase: "lobby" | "playing" | "ended";
  winnerId: string | null;
  isDraw: boolean;
  lastUpdated: number;
}

// Gameplay constants — no magic numbers (CODING_STANDARDS).
const BOARD_SIZE = 40;
const MAX_PLAYERS = 4;
const MAX_HAND_CARDS = 2;
// Ticks (at 1/sec) a match may sit with zero players before it is reaped. Guards
// against a match created via rpcCreateMatch that is never joined.
const EMPTY_MATCH_GRACE_TICKS = 30;

// Inbound opcodes (client → server).
const OP_ROLL_DICE = 10;
const OP_USE_CARD = 11;
const OP_END_TURN = 12;

// Outbound opcodes (server → client).
const OP_MATCH_STATE = 1;
const OP_BOMB_EXPLODED = 2;
const OP_TURN_CHANGED = 3;
const OP_DICE_RESULT = 4;
const OP_CARD_USED = 5;
