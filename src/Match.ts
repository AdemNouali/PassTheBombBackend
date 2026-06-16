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
        default:
          // rollDice (10) lands in 1.3, useCard (11) in Phase 2, endTurn (12) reserved.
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
