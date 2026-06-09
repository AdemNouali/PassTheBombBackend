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

// --- Lifecycle handlers ------------------------------------------------------

const matchInit: nkruntime.MatchInitFunction = (ctx, logger, nk, params) => {
  logger.info("bomb_realtime_match: matchInit");
  return {
    state: encodeState(createInitialState()),
    tickRate: 1,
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

  for (let i = 0; i < presences.length; i++) {
    const presence = presences[i];
    const player = findPlayer(matchState, presence.userId);
    if (player) {
      // Retain the slot for reconnect; only mark it disconnected.
      player.connected = false;
      logger.info("bomb_realtime_match: player disconnected " + presence.userId);
    }
  }

  matchState.lastUpdated = Date.now();
  broadcastMatchState(dispatcher, matchState);

  return { state: encodeState(matchState) };
};

const matchLoop: nkruntime.MatchLoopFunction = (ctx, logger, nk, dispatcher, tick, state, messages) => {
  const matchState = decodeState(state);

  for (let i = 0; i < messages.length; i++) {
    const message = messages[i];
    // All inbound client data arrives here (no matchReceive in Nakama 3.22.0).
    // Feature 1.1 implements no gameplay opcodes yet: rollDice (10) lands in 1.3,
    // useCard (11) in Phase 2, endTurn (12) is reserved. Log and ignore.
    logger.warn(
      "bomb_realtime_match: unhandled opCode " + message.opCode + " from " + message.sender.userId,
    );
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
