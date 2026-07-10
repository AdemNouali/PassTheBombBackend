// Authoritative match logic for "bomb_realtime_match".
//
// Feature 1.1 — Match Initialization: lifecycle handlers, join/leave, and the
// full-state broadcast (opcode 1). No turn order, dice, or bomb logic yet —
// those arrive in later Phase 1 features. All inbound client data is handled in
// matchLoop (Nakama 3.22.0 has no matchReceive handler).

// --- State helpers -----------------------------------------------------------

function createInitialState(): MatchState {
  return {
    players: [],
    bomb: {
      currentHolderUserId: null,
      counterValue: 0,
      isActive: false,
    },
    currentTurnUserId: null,
    turnOrderUserIds: [],
    phase: "lobby",
    winnerId: null,
    isDraw: false,
    lastUpdated: Date.now(),
  };
}

// Nakama's JS runtime stores match state as a live JS object (internally a
// map), NOT a serialized string — returning a string panics the runtime on the
// next handler call. These helpers are therefore typed pass-throughs that only
// bridge between our MatchState type and the opaque nkruntime.MatchState. (The
// JSON serialization happens only on the broadcast wire payload, not here.)
function decodeState(state: nkruntime.MatchState): MatchState {
  return state as unknown as MatchState;
}

function encodeState(state: MatchState): nkruntime.MatchState {
  return state as unknown as nkruntime.MatchState;
}

function findPlayer(state: MatchState, userId: string): PlayerState | null {
  for (let i = 0; i < state.players.length; i++) {
    if (state.players[i].userId === userId) {
      return state.players[i];
    }
  }
  return null;
}

function hasConnectedPlayer(state: MatchState): boolean {
  for (let i = 0; i < state.players.length; i++) {
    if (state.players[i].connected) {
      return true;
    }
  }
  return false;
}

function broadcastMatchState(dispatcher: nkruntime.MatchDispatcher, state: MatchState): void {
  dispatcher.broadcastMessage(
    OP_MATCH_STATE,
    JSON.stringify({ type: "matchState", state: state }),
  );
}

// --- Match start & turn order (Feature 1.2) ----------------------------------

function broadcastTurnChanged(dispatcher: nkruntime.MatchDispatcher, currentPlayerId: string): void {
  dispatcher.broadcastMessage(
    OP_TURN_CHANGED,
    JSON.stringify({ type: "turnChanged", currentPlayerId: currentPlayerId }),
  );
}

// True when an unstarted lobby has a quorum of fully-ready, connected players.
// matchLeave drops lobby slots (phase-aware) so every lobby player is already
// connected; the connected guard is defence-in-depth so a future change can never
// start a match counting a ghost slot as ready.
function canStartMatch(state: MatchState): boolean {
  if (state.phase !== "lobby") {
    return false;
  }
  if (state.players.length < MIN_PLAYERS_TO_START) {
    return false;
  }
  for (let i = 0; i < state.players.length; i++) {
    if (!state.players[i].connected || !state.players[i].ready) {
      return false;
    }
  }
  return true;
}

// Fisher–Yates shuffle of the player userIds using server RNG. Element 0 is therefore
// the randomly-determined first player.
function buildTurnOrder(players: PlayerState[]): string[] {
  const order: string[] = [];
  for (let i = 0; i < players.length; i++) {
    order.push(players[i].userId);
  }
  for (let i = order.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    const tmp = order[i];
    order[i] = order[j];
    order[j] = tmp;
  }
  return order;
}

// Transition lobby -> playing: assign spawn tiles (seat i -> i*SPAWN_STRIDE), randomise
// turn order, set the first turn, then broadcast turnChanged (3) followed by matchState
// (1). Bomb assignment is intentionally deferred to Feature 1.4.
function startMatch(state: MatchState, logger: nkruntime.Logger, dispatcher: nkruntime.MatchDispatcher): void {
  for (let i = 0; i < state.players.length; i++) {
    state.players[i].currentTile = (i * SPAWN_STRIDE) % BOARD_SIZE;
  }
  const order = buildTurnOrder(state.players);
  const firstTurn = order[0];
  state.turnOrderUserIds = order;
  state.currentTurnUserId = firstTurn;
  state.phase = "playing";
  state.lastUpdated = Date.now();
  logger.info(
    "bomb_realtime_match: match started with " + state.players.length + " player(s), first turn " + firstTurn,
  );
  broadcastTurnChanged(dispatcher, firstTurn);
  broadcastMatchState(dispatcher, state);
}

// Inbound opcode 13. A participant marks ready in the lobby; once the quorum is all
// ready the match starts. Ignored outside the lobby or from a non-participant.
function handleReady(state: MatchState, senderId: string, logger: nkruntime.Logger, dispatcher: nkruntime.MatchDispatcher): void {
  if (state.phase !== "lobby") {
    return;
  }
  const player = findPlayer(state, senderId);
  if (!player) {
    return;
  }
  if (player.ready) {
    return; // idempotent — already ready; no re-broadcast, no re-trigger
  }
  player.ready = true;
  state.lastUpdated = Date.now();
  logger.info("bomb_realtime_match: player ready " + senderId);
  if (canStartMatch(state)) {
    startMatch(state, logger, dispatcher);
  } else {
    broadcastMatchState(dispatcher, state);
  }
}

// --- Dice roll & movement (Feature 1.3) --------------------------------------

// Pure: destination tile after moving `roll` steps clockwise from `fromTile`, wrapping
// at BOARD_SIZE. Inputs are bounded (tile 0..39, roll 1..6) so the sum is always positive.
function computeDestination(fromTile: number, roll: number): number {
  return (fromTile + roll) % BOARD_SIZE;
}

// Pure: the userId whose turn comes after `currentUserId` in `turnOrder` (index + 1,
// wrapping to the front). Returns null if the current user is not in the order — the
// caller then leaves the turn untouched rather than corrupting it. Feature 1.3 rotation
// is deliberately unfiltered: nothing eliminates, freezes, or must be skipped yet — that
// alive/frozen/connected-aware logic arrives in Feature 1.8.
function nextTurnUserId(turnOrder: string[], currentUserId: string): string | null {
  const idx = turnOrder.indexOf(currentUserId);
  if (idx < 0) {
    return null;
  }
  return turnOrder[(idx + 1) % turnOrder.length];
}

// Server-authoritative die. Impure (RNG) but SDK-free, so unit tests assert its range
// over many samples. Client-sent dice values are never trusted — only this result is used.
function rollDie(): number {
  return Math.floor(Math.random() * (DICE_MAX_VALUE - DICE_MIN_VALUE + 1)) + DICE_MIN_VALUE;
}

// Outbound opcode 4. Carries only the roller and the value; the resulting tile is delivered
// by the matchState (opcode 1) broadcast that follows.
function broadcastDiceResult(dispatcher: nkruntime.MatchDispatcher, playerId: string, value: number): void {
  dispatcher.broadcastMessage(
    OP_DICE_RESULT,
    JSON.stringify({ type: "diceResult", playerId: playerId, value: value }),
  );
}

// --- Bomb initialization (Feature 1.4) ---------------------------------------

// Server-authoritative initial bomb counter. Impure (RNG) but SDK-free, so unit tests assert
// its range over many samples. Yields an integer in [BOMB_COUNTER_MIN, BOMB_COUNTER_MAX].
function rollBombCounter(): number {
  return Math.floor(Math.random() * (BOMB_COUNTER_MAX - BOMB_COUNTER_MIN + 1)) + BOMB_COUNTER_MIN;
}

// --- Bomb counter decrement (Feature 1.5) ------------------------------------

// Pure: the bomb counter after moving `steps` tiles, clamped so it never drops below
// BOMB_COUNTER_FLOOR (0) — GDD §5 "the counter never goes below 0". Bulk-by-steps is
// observationally identical to decrementing one-per-step here because Feature 1.5 has no
// mid-move explosion or transfer to interrupt the move; that per-step halting arrives in 1.6.
function decrementBombCounter(counter: number, steps: number): number {
  const next = counter - steps;
  return next < BOMB_COUNTER_FLOOR ? BOMB_COUNTER_FLOOR : next;
}

// Arm the bomb to `holderUserId` with an explicit `counterValue` — deterministic given its
// inputs (the RNG lives in rollBombCounter) so the mutation can be unit-tested exactly. Sets
// the holder's hasBomb flag and the bomb's holder/counter/active fields together so
// bomb.currentHolderUserId and player.hasBomb never disagree.
function armBomb(state: MatchState, holderUserId: string, counterValue: number): void {
  const holder = findPlayer(state, holderUserId);
  if (!holder) {
    return; // defensive — the caller only ever passes a validated current-turn sender
  }
  holder.hasBomb = true;
  state.bomb.currentHolderUserId = holderUserId;
  state.bomb.counterValue = counterValue;
  state.bomb.isActive = true;
}

// Inbound opcode 10. The current-turn player rolls a server die (1–6) and moves that many
// tiles clockwise (wrapping). Feature 1.4 arms the bomb: the first 6 rolled in the match hands
// it to the roller (fresh 60–120 counter). Feature 1.5 decrements the counter by the tiles
// moved, clamped at 0, on any roll while the bomb is already active — regardless of whether the
// roller holds it. The arming roll itself does NOT decrement (the counter is set fresh that
// turn), so the decrement is gated on the bomb being active BEFORE this roll (`wasActive`).
// Transfer, explosion, and mid-move halting stay deferred to Features 1.6–1.7. Any client
// payload is ignored; the server trusts only its own RNG and the sender identity. All rejections
// return with no mutation and no broadcast, so the last authoritative matchState is unchanged.
//
// Ordering is crash-safe on purpose: every STATE mutation (move + turn advance) is committed
// BEFORE any broadcast, so a dispatcher error mid-handler still leaves a fully-progressed,
// consistent state — the roller can never move or take a turn twice on a retried tick.
// Broadcasts then follow the documented order: diceResult (4) -> matchState (1) ->
// turnChanged (3) -> matchState (1). Turn advancement is minimal (next id in
// turnOrderUserIds); skipping disconnected/dead/frozen players is deferred to Feature 1.8.
function handleRollDice(state: MatchState, senderId: string, logger: nkruntime.Logger, dispatcher: nkruntime.MatchDispatcher): void {
  if (state.phase !== "playing") {
    return; // AR2 — rolls are only valid mid-match
  }
  if (senderId !== state.currentTurnUserId) {
    return; // AR1 — not this player's turn (also rejects a repeat roll after auto-advance)
  }
  const player = findPlayer(state, senderId);
  if (!player || !player.isAlive) {
    return; // AR3 — eliminated players cannot roll (defence-in-depth; nothing eliminates in 1.3)
  }

  // --- Commit all state changes first: move, (maybe) arm the bomb, decrement, advance turn. ---
  // Snapshot whether the bomb was live BEFORE this roll: the arming roll must not decrement the
  // counter it just set fresh, so the Feature 1.5 decrement below is gated on this, not on the
  // post-arm state.
  const wasActive = state.bomb.isActive;
  const value = rollDie();
  player.currentTile = computeDestination(player.currentTile, value);

  // Feature 1.4 — the first 6 rolled while no bomb exists arms it to this roller. The guard
  // (!isActive) means "no bomb armed yet this match": the only mid-match state with an inactive
  // bomb is this pre-bomb window (rolls are rejected once phase === "ended"). A later 6 rolled
  // once the bomb is live does NOT re-arm. The armed bomb rides the existing matchState (1)
  // broadcast below — no extra opcode.
  if (!state.bomb.isActive && value === BOMB_ARM_ROLL) {
    armBomb(state, senderId, rollBombCounter());
    logger.info(
      "bomb_realtime_match: bomb armed to " + senderId + " with counter " + state.bomb.counterValue,
    );
  }

  // Feature 1.5 — decrement the shared counter by the tiles moved (clamped at 0) whenever the
  // bomb was already active, no matter who rolled. Skipped on the arming roll (wasActive false)
  // so a fresh 60–120 counter is not immediately eaten by the 6 that armed it. Reaching 0 is an
  // inert resting state here; the explosion it triggers is Feature 1.6.
  if (wasActive) {
    state.bomb.counterValue = decrementBombCounter(state.bomb.counterValue, value);
  }

  const nextTurn = nextTurnUserId(state.turnOrderUserIds, senderId);
  if (nextTurn !== null) {
    state.currentTurnUserId = nextTurn;
  } else {
    // The current roller is somehow absent from turnOrderUserIds — impossible in a
    // normally-started match. Guard so a corrupt order leaves the turn unchanged rather
    // than nulling it (which would strand the match).
    logger.warn("bomb_realtime_match: roller " + senderId + " not in turn order; turn left unchanged");
  }
  state.lastUpdated = Date.now();
  logger.info(
    "bomb_realtime_match: player " + senderId + " rolled " + value + " -> tile " + player.currentTile,
  );

  // --- Broadcasts (best-effort; the state above is already committed & consistent). ---
  broadcastDiceResult(dispatcher, senderId, value);
  broadcastMatchState(dispatcher, state);
  if (nextTurn !== null) {
    broadcastTurnChanged(dispatcher, nextTurn);
    broadcastMatchState(dispatcher, state);
  }
}

// --- Lifecycle handlers ------------------------------------------------------

const matchInit: nkruntime.MatchInitFunction = (ctx, logger, nk, params) => {
  logger.info("bomb_realtime_match: matchInit");
  return {
    state: encodeState(createInitialState()),
    tickRate: TICK_RATE,
    label: "",
  };
};

const matchJoinAttempt: nkruntime.MatchJoinAttemptFunction = (
  ctx,
  logger,
  nk,
  dispatcher,
  tick,
  state,
  presence,
  metadata,
) => {
  const matchState = decodeState(state);
  const existing = findPlayer(matchState, presence.userId);

  // A returning userId that holds a retained (disconnected) slot may reconnect.
  if (existing) {
    if (existing.connected) {
      return { state: encodeState(matchState), accept: false, rejectMessage: "Already in match" };
    }
    return { state: encodeState(matchState), accept: true };
  }

  // New players may only join an open lobby that has a free seat.
  if (matchState.phase !== "lobby") {
    return { state: encodeState(matchState), accept: false, rejectMessage: "Match already started" };
  }
  if (matchState.players.length >= MAX_PLAYERS) {
    return { state: encodeState(matchState), accept: false, rejectMessage: "Match is full" };
  }

  return { state: encodeState(matchState), accept: true };
};

const matchJoin: nkruntime.MatchJoinFunction = (ctx, logger, nk, dispatcher, tick, state, presences) => {
  const matchState = decodeState(state);

  for (let i = 0; i < presences.length; i++) {
    const presence = presences[i];
    const existing = findPlayer(matchState, presence.userId);

    if (existing) {
      // Reconnecting player — reactivate their retained slot with the new session.
      existing.sessionId = presence.sessionId;
      existing.connected = true;
      logger.info("bomb_realtime_match: player reconnected " + presence.userId);
      continue;
    }

    // Hard capacity guard. matchJoinAttempt rejects the common (sequential) case,
    // but a burst of joins within a single tick can all pass that check before any
    // is added here. Enforce MAX_PLAYERS authoritatively and kick the overflow.
    if (matchState.players.length >= MAX_PLAYERS) {
      logger.warn("bomb_realtime_match: kicking over-capacity join " + presence.userId);
      dispatcher.matchKick([presence]);
      continue;
    }

    const player: PlayerState = {
      userId: presence.userId,
      sessionId: presence.sessionId,
      username: presence.username,
      characterName: null,
      currentTile: 0,
      isAlive: true,
      hasBomb: false,
      isFrozen: false,
      handCards: [],
      connected: true,
      ready: false,
    };
    matchState.players.push(player);
    logger.info("bomb_realtime_match: player joined " + presence.userId);
  }

  matchState.lastUpdated = Date.now();
  broadcastMatchState(dispatcher, matchState);

  return { state: encodeState(matchState) };
};

const matchLeave: nkruntime.MatchLeaveFunction = (ctx, logger, nk, dispatcher, tick, state, presences) => {
  const matchState = decodeState(state);
  // Leaving is phase-aware: a pre-game lobby slot is dropped (nothing to reconnect
  // to yet), but an in-progress slot is retained so the player can reconnect.
  const inLobby = matchState.phase === "lobby";

  for (let i = 0; i < presences.length; i++) {
    const presence = presences[i];
    if (inLobby) {
      const before = matchState.players.length;
      matchState.players = matchState.players.filter((p) => p.userId !== presence.userId);
      if (matchState.players.length < before) {
        logger.info("bomb_realtime_match: player left lobby " + presence.userId);
      }
    } else {
      const player = findPlayer(matchState, presence.userId);
      if (player) {
        player.connected = false;
        logger.info("bomb_realtime_match: player disconnected " + presence.userId);
      }
    }
  }

  matchState.lastUpdated = Date.now();

  // A lobby departure can complete the ready set (e.g. the lone holdout left) — so
  // re-check the start condition here, otherwise just publish the updated roster.
  // Never throw out of a lifecycle handler — log and still return the state object.
  try {
    if (inLobby && canStartMatch(matchState)) {
      startMatch(matchState, logger, dispatcher);
    } else {
      broadcastMatchState(dispatcher, matchState);
    }
  } catch (err) {
    logger.error("bomb_realtime_match: error after leave: " + String(err));
  }

  return { state: encodeState(matchState) };
};

const matchLoop: nkruntime.MatchLoopFunction = (ctx, logger, nk, dispatcher, tick, state, messages) => {
  const matchState = decodeState(state);

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    // All inbound client data arrives here (no matchReceive in Nakama 3.22.0).
    // A single bad message must never throw out of the loop — log and continue so the
    // match keeps running and we always return a state object (CODING_STANDARDS).
    try {
      switch (message.opCode) {
        case OP_READY:
          // Feature 1.2 — lobby readiness; all-ready (+ quorum) auto-starts the match.
          handleReady(matchState, message.sender.userId, logger, dispatcher);
          break;
        case OP_ROLL_DICE:
          // Feature 1.3 — current-turn player rolls & moves; the turn then auto-advances.
          handleRollDice(matchState, message.sender.userId, logger, dispatcher);
          break;
        default:
          // useCard (11) lands in Phase 2, endTurn (12) reserved/unused.
          logger.warn(
            "bomb_realtime_match: unhandled opCode " + message.opCode + " from " + message.sender.userId,
          );
      }
    } catch (err) {
      logger.error(
        "bomb_realtime_match: error handling opCode " + message.opCode + " from " + message.sender.userId + ": " + String(err),
      );
    }
  }

  // Reap a match that was created but never joined (e.g. the host crashed
  // between rpcCreateMatch and joining) once the empty grace period elapses.
  if (matchState.players.length === 0) {
    if (tick >= EMPTY_MATCH_GRACE_TICKS) {
      logger.info("bomb_realtime_match: empty match grace elapsed, terminating");
      return null;
    }
    return { state: encodeState(matchState) };
  }

  // Terminate once every retained slot has disconnected.
  if (!hasConnectedPlayer(matchState)) {
    logger.info("bomb_realtime_match: all players disconnected, terminating match");
    return null;
  }

  return { state: encodeState(matchState) };
};

const matchSignal: nkruntime.MatchSignalFunction = (ctx, logger, nk, dispatcher, tick, state, data) => {
  // No server-side signals are defined in Feature 1.1.
  return { state };
};

const matchTerminate: nkruntime.MatchTerminateFunction = (
  ctx,
  logger,
  nk,
  dispatcher,
  tick,
  state,
  graceSeconds,
) => {
  const matchState = decodeState(state);
  logger.info(
    "bomb_realtime_match: terminating with " + matchState.players.length + " player(s), grace " + graceSeconds + "s",
  );
  return { state };
};

// --- RPC ---------------------------------------------------------------------

// Creates a new authoritative bomb_realtime_match and returns its id. A client
// cannot instantiate an authoritative match directly, so the lobby host calls
// this RPC and shares the returned matchId for the other players to join.
const rpcCreateMatch: nkruntime.RpcFunction = (ctx, logger, nk, payload) => {
  let matchId: string;
  try {
    matchId = nk.matchCreate("bomb_realtime_match", {});
  } catch (error) {
    logger.error("bomb_realtime_match: matchCreate failed: " + String(error));
    throw new Error("Failed to create match");
  }
  logger.info("bomb_realtime_match: created match " + matchId);
  return JSON.stringify({ matchId: matchId });
};
