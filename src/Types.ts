// Shared match-state interfaces and gameplay constants for the
// bomb_realtime_match handler. Authoritative server types only — these are the
// single source of truth for state shape (mirrored client-side in Phase 3).

type CardType = "freeze" | "push" | "pull" | "timerIncrease" | "skip";

// Every card type that can be drawn (Feature 2.1), keyed as a Record so TypeScript requires
// every CardType member to be present — adding a member to CardType without adding it here
// is a compile error, so ALL_CARD_TYPES can never silently drift from the union (unlike a
// hand-maintained array literal, which the compiler would accept as a partial subset).
// Order is arbitrary — draw selection is uniform random over this list, filtered to exclude
// types already in the drawing hand.
const CARD_TYPE_PRESENCE: Record<CardType, true> = {
  freeze: true,
  push: true,
  pull: true,
  timerIncrease: true,
  skip: true,
};
const ALL_CARD_TYPES: CardType[] = Object.keys(CARD_TYPE_PRESENCE) as CardType[];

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
  ready: boolean; // lobby readiness; all-ready (+ >= MIN_PLAYERS_TO_START) starts the match
  // One card per turn (GDD §7 "Use one Power Card"). Reset to false at every point a
  // player's turn genuinely starts — the same call sites that already reset hand top-off
  // (startMatch's per-player loop, handleRollDice's turn-advancement branch).
  hasUsedCardThisTurn: boolean;
}

interface BombState {
  currentHolderUserId: string | null;
  counterValue: number; // steps remaining before explosion
  isActive: boolean;
}

// The facts of a resolved detonation, carried from explodeBomb to the
// bombExploded (opcode 2) broadcast.
interface ExplosionResult {
  explosionTile: number;
  eliminatedPlayerIds: string[];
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
// Minimum players that must be present and ready before a match auto-starts.
const MIN_PLAYERS_TO_START = 2;
// Spawn spacing: seat i starts at tile i * SPAWN_STRIDE (0/10/20/30 on a 40-tile board).
const SPAWN_STRIDE = BOARD_SIZE / MAX_PLAYERS;
// Standard six-sided die: server RNG yields an integer in [DICE_MIN_VALUE, DICE_MAX_VALUE].
const DICE_MIN_VALUE = 1;
const DICE_MAX_VALUE = 6;
// Bomb counter: when the bomb is armed, the server RNG picks a fresh integer in
// [BOMB_COUNTER_MIN, BOMB_COUNTER_MAX] (inclusive) — the steps remaining before it
// explodes. It decrements 1 per step moved by any player (Feature 1.5, per-step since 1.6).
const BOMB_COUNTER_MIN = 60;
const BOMB_COUNTER_MAX = 120;
// The detonation threshold: the instant a per-step decrement lands the counter exactly
// here, the bomb explodes and the mover's remaining steps are cancelled (GDD §5/§8). The
// counter never goes below this value. Distinct from BOMB_COUNTER_MIN (the *arming*
// lower bound).
const BOMB_COUNTER_FLOOR = 0;
// The die face that arms the bomb: the first player in a match to roll this value receives
// it (GDD "first player to roll a 6"). Named separately from DICE_MAX_VALUE because it is a
// game rule, not intrinsically tied to the die's top face.
const BOMB_ARM_ROLL = 6;
// Push/Pull card movement distance (GDD §9.2/§9.3). Both are transfer-only — neither
// touches bomb.counterValue nor can ever trigger an explosion (Push: user ruling
// 2026-08-17; Pull: ruling extended 2026-08-21 — both supersede their original GDD text).
const PUSH_PULL_STEPS = 5;
// Timer Increase card amount (GDD §9.4): added to bomb.counterValue, only while the
// bomb is active — a no-op when there is currently no bomb in play.
const TIMER_INCREASE_AMOUNT = 10;

// Match-loop frequency (ticks per second). Only affects how quickly the server
// reacts to inbound messages — all gameplay is turn/step-based, never time-based,
// so this value never changes game outcomes.
const TICK_RATE = 5;
// Wall-clock grace before an empty (created-but-never-joined) match is reaped.
// Expressed in seconds × TICK_RATE so the real duration stays fixed (30s) regardless
// of the tick rate. Guards against a match created via rpcCreateMatch that is never joined.
const EMPTY_MATCH_GRACE_SECONDS = 30;
const EMPTY_MATCH_GRACE_TICKS = EMPTY_MATCH_GRACE_SECONDS * TICK_RATE;

// Inbound opcodes (client → server).
const OP_ROLL_DICE = 10;
const OP_USE_CARD = 11;
const OP_END_TURN = 12;
const OP_READY = 13;

// Outbound opcodes (server → client).
const OP_MATCH_STATE = 1;
const OP_BOMB_EXPLODED = 2;
const OP_TURN_CHANGED = 3;
const OP_DICE_RESULT = 4;
const OP_CARD_USED = 5;
