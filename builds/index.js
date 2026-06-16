"use strict";
// Shared match-state interfaces and gameplay constants for the
// bomb_realtime_match handler. Authoritative server types only — these are the
// single source of truth for state shape (mirrored client-side in Phase 3).
// Gameplay constants — no magic numbers (CODING_STANDARDS).
var BOARD_SIZE = 40;
var MAX_PLAYERS = 4;
var MAX_HAND_CARDS = 2;
// Minimum players that must be present and ready before a match auto-starts.
var MIN_PLAYERS_TO_START = 2;
// Spawn spacing: seat i starts at tile i * SPAWN_STRIDE (0/10/20/30 on a 40-tile board).
var SPAWN_STRIDE = BOARD_SIZE / MAX_PLAYERS;
// Match-loop frequency (ticks per second). Only affects how quickly the server
// reacts to inbound messages — all gameplay is turn/step-based, never time-based,
// so this value never changes game outcomes.
var TICK_RATE = 5;
// Wall-clock grace before an empty (created-but-never-joined) match is reaped.
// Expressed in seconds × TICK_RATE so the real duration stays fixed (30s) regardless
// of the tick rate. Guards against a match created via rpcCreateMatch that is never joined.
var EMPTY_MATCH_GRACE_SECONDS = 30;
var EMPTY_MATCH_GRACE_TICKS = EMPTY_MATCH_GRACE_SECONDS * TICK_RATE;
// Inbound opcodes (client → server).
var OP_ROLL_DICE = 10;
var OP_USE_CARD = 11;
var OP_END_TURN = 12;
var OP_READY = 13;
// Outbound opcodes (server → client).
var OP_MATCH_STATE = 1;
var OP_BOMB_EXPLODED = 2;
var OP_TURN_CHANGED = 3;
var OP_DICE_RESULT = 4;
var OP_CARD_USED = 5;
// Authoritative match logic for "bomb_realtime_match".
//
// Feature 1.1 — Match Initialization: lifecycle handlers, join/leave, and the
// full-state broadcast (opcode 1). No turn order, dice, or bomb logic yet —
// those arrive in later Phase 1 features. All inbound client data is handled in
// matchLoop (Nakama 3.22.0 has no matchReceive handler).
// --- State helpers -----------------------------------------------------------
function createInitialState() {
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
function decodeState(state) {
    return state;
}
function encodeState(state) {
    return state;
}
function findPlayer(state, userId) {
    for (var i = 0; i < state.players.length; i++) {
        if (state.players[i].userId === userId) {
            return state.players[i];
        }
    }
    return null;
}
function hasConnectedPlayer(state) {
    for (var i = 0; i < state.players.length; i++) {
        if (state.players[i].connected) {
            return true;
        }
    }
    return false;
}
function broadcastMatchState(dispatcher, state) {
    dispatcher.broadcastMessage(OP_MATCH_STATE, JSON.stringify({ type: "matchState", state: state }));
}
// --- Match start & turn order (Feature 1.2) ----------------------------------
function broadcastTurnChanged(dispatcher, currentPlayerId) {
    dispatcher.broadcastMessage(OP_TURN_CHANGED, JSON.stringify({ type: "turnChanged", currentPlayerId: currentPlayerId }));
}
// True when an unstarted lobby has a quorum of fully-ready, connected players.
// matchLeave drops lobby slots (phase-aware) so every lobby player is already
// connected; the connected guard is defence-in-depth so a future change can never
// start a match counting a ghost slot as ready.
function canStartMatch(state) {
    if (state.phase !== "lobby") {
        return false;
    }
    if (state.players.length < MIN_PLAYERS_TO_START) {
        return false;
    }
    for (var i = 0; i < state.players.length; i++) {
        if (!state.players[i].connected || !state.players[i].ready) {
            return false;
        }
    }
    return true;
}
// Fisher–Yates shuffle of the player userIds using server RNG. Element 0 is therefore
// the randomly-determined first player.
function buildTurnOrder(players) {
    var order = [];
    for (var i = 0; i < players.length; i++) {
        order.push(players[i].userId);
    }
    for (var i = order.length - 1; i > 0; i--) {
        var j = Math.floor(Math.random() * (i + 1));
        var tmp = order[i];
        order[i] = order[j];
        order[j] = tmp;
    }
    return order;
}
// Transition lobby -> playing: assign spawn tiles (seat i -> i*SPAWN_STRIDE), randomise
// turn order, set the first turn, then broadcast turnChanged (3) followed by matchState
// (1). Bomb assignment is intentionally deferred to Feature 1.4.
function startMatch(state, logger, dispatcher) {
    for (var i = 0; i < state.players.length; i++) {
        state.players[i].currentTile = (i * SPAWN_STRIDE) % BOARD_SIZE;
    }
    var order = buildTurnOrder(state.players);
    var firstTurn = order[0];
    state.turnOrderUserIds = order;
    state.currentTurnUserId = firstTurn;
    state.phase = "playing";
    state.lastUpdated = Date.now();
    logger.info("bomb_realtime_match: match started with " + state.players.length + " player(s), first turn " + firstTurn);
    broadcastTurnChanged(dispatcher, firstTurn);
    broadcastMatchState(dispatcher, state);
}
// Inbound opcode 13. A participant marks ready in the lobby; once the quorum is all
// ready the match starts. Ignored outside the lobby or from a non-participant.
function handleReady(state, senderId, logger, dispatcher) {
    if (state.phase !== "lobby") {
        return;
    }
    var player = findPlayer(state, senderId);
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
    }
    else {
        broadcastMatchState(dispatcher, state);
    }
}
// --- Lifecycle handlers ------------------------------------------------------
var matchInit = function (ctx, logger, nk, params) {
    logger.info("bomb_realtime_match: matchInit");
    return {
        state: encodeState(createInitialState()),
        tickRate: TICK_RATE,
        label: "",
    };
};
var matchJoinAttempt = function (ctx, logger, nk, dispatcher, tick, state, presence, metadata) {
    var matchState = decodeState(state);
    var existing = findPlayer(matchState, presence.userId);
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
var matchJoin = function (ctx, logger, nk, dispatcher, tick, state, presences) {
    var matchState = decodeState(state);
    for (var i = 0; i < presences.length; i++) {
        var presence = presences[i];
        var existing = findPlayer(matchState, presence.userId);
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
        var player = {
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
var matchLeave = function (ctx, logger, nk, dispatcher, tick, state, presences) {
    var matchState = decodeState(state);
    // Leaving is phase-aware: a pre-game lobby slot is dropped (nothing to reconnect
    // to yet), but an in-progress slot is retained so the player can reconnect.
    var inLobby = matchState.phase === "lobby";
    var _loop_1 = function (i) {
        var presence = presences[i];
        if (inLobby) {
            var before = matchState.players.length;
            matchState.players = matchState.players.filter(function (p) { return p.userId !== presence.userId; });
            if (matchState.players.length < before) {
                logger.info("bomb_realtime_match: player left lobby " + presence.userId);
            }
        }
        else {
            var player = findPlayer(matchState, presence.userId);
            if (player) {
                player.connected = false;
                logger.info("bomb_realtime_match: player disconnected " + presence.userId);
            }
        }
    };
    for (var i = 0; i < presences.length; i++) {
        _loop_1(i);
    }
    matchState.lastUpdated = Date.now();
    // A lobby departure can complete the ready set (e.g. the lone holdout left) — so
    // re-check the start condition here, otherwise just publish the updated roster.
    // Never throw out of a lifecycle handler — log and still return the state object.
    try {
        if (inLobby && canStartMatch(matchState)) {
            startMatch(matchState, logger, dispatcher);
        }
        else {
            broadcastMatchState(dispatcher, matchState);
        }
    }
    catch (err) {
        logger.error("bomb_realtime_match: error after leave: " + String(err));
    }
    return { state: encodeState(matchState) };
};
var matchLoop = function (ctx, logger, nk, dispatcher, tick, state, messages) {
    var matchState = decodeState(state);
    for (var i = 0; i < messages.length; i++) {
        var message = messages[i];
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
                    logger.warn("bomb_realtime_match: unhandled opCode " + message.opCode + " from " + message.sender.userId);
            }
        }
        catch (err) {
            logger.error("bomb_realtime_match: error handling opCode " + message.opCode + " from " + message.sender.userId + ": " + String(err));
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
var matchSignal = function (ctx, logger, nk, dispatcher, tick, state, data) {
    // No server-side signals are defined in Feature 1.1.
    return { state: state };
};
var matchTerminate = function (ctx, logger, nk, dispatcher, tick, state, graceSeconds) {
    var matchState = decodeState(state);
    logger.info("bomb_realtime_match: terminating with " + matchState.players.length + " player(s), grace " + graceSeconds + "s");
    return { state: state };
};
// --- RPC ---------------------------------------------------------------------
// Creates a new authoritative bomb_realtime_match and returns its id. A client
// cannot instantiate an authoritative match directly, so the lobby host calls
// this RPC and shares the returned matchId for the other players to join.
var rpcCreateMatch = function (ctx, logger, nk, payload) {
    var matchId;
    try {
        matchId = nk.matchCreate("bomb_realtime_match", {});
    }
    catch (error) {
        logger.error("bomb_realtime_match: matchCreate failed: " + String(error));
        throw new Error("Failed to create match");
    }
    logger.info("bomb_realtime_match: created match " + matchId);
    return JSON.stringify({ matchId: matchId });
};
function rpcHealthcheck(ctx, logger, nk, payload) {
    logger.info("Healthcheck RPC called with payload: " + payload);
    return JSON.stringify({ success: true });
}
function InitModule(ctx, logger, nk, initializer) {
    initializer.registerRpc("rpcHealthcheck", rpcHealthcheck);
    initializer.registerRpc("rpcCreateMatch", rpcCreateMatch);
    initializer.registerMatch("bomb_realtime_match", {
        matchInit: matchInit,
        matchJoinAttempt: matchJoinAttempt,
        matchJoin: matchJoin,
        matchLeave: matchLeave,
        matchLoop: matchLoop,
        matchTerminate: matchTerminate,
        matchSignal: matchSignal,
    });
    logger.info("Pass The Bomb module initialized");
}
