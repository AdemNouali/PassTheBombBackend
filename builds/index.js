"use strict";
// Shared match-state interfaces and gameplay constants for the
// bomb_realtime_match handler. Authoritative server types only — these are the
// single source of truth for state shape (mirrored client-side in Phase 3).
// Every card type that can be drawn (Feature 2.1), keyed as a Record so TypeScript requires
// every CardType member to be present — adding a member to CardType without adding it here
// is a compile error, so ALL_CARD_TYPES can never silently drift from the union (unlike a
// hand-maintained array literal, which the compiler would accept as a partial subset).
// Order is arbitrary — draw selection is uniform random over this list, filtered to exclude
// types already in the drawing hand.
var CARD_TYPE_PRESENCE = {
    freeze: true,
    push: true,
    pull: true,
    timerIncrease: true,
    skip: true,
};
var ALL_CARD_TYPES = Object.keys(CARD_TYPE_PRESENCE);
// Gameplay constants — no magic numbers (CODING_STANDARDS).
var BOARD_SIZE = 40;
var MAX_PLAYERS = 4;
var MAX_HAND_CARDS = 2;
// Minimum players that must be present and ready before a match auto-starts.
var MIN_PLAYERS_TO_START = 2;
// Spawn spacing: seat i starts at tile i * SPAWN_STRIDE (0/10/20/30 on a 40-tile board).
var SPAWN_STRIDE = BOARD_SIZE / MAX_PLAYERS;
// Standard six-sided die: server RNG yields an integer in [DICE_MIN_VALUE, DICE_MAX_VALUE].
var DICE_MIN_VALUE = 1;
var DICE_MAX_VALUE = 6;
// Bomb counter: when the bomb is armed, the server RNG picks a fresh integer in
// [BOMB_COUNTER_MIN, BOMB_COUNTER_MAX] (inclusive) — the steps remaining before it
// explodes. It decrements 1 per step moved by any player (Feature 1.5, per-step since 1.6).
var BOMB_COUNTER_MIN = 60;
var BOMB_COUNTER_MAX = 120;
// The detonation threshold: the instant a per-step decrement lands the counter exactly
// here, the bomb explodes and the mover's remaining steps are cancelled (GDD §5/§8). The
// counter never goes below this value. Distinct from BOMB_COUNTER_MIN (the *arming*
// lower bound).
var BOMB_COUNTER_FLOOR = 0;
// The die face that arms the bomb: the first player in a match to roll this value receives
// it (GDD "first player to roll a 6"). Named separately from DICE_MAX_VALUE because it is a
// game rule, not intrinsically tied to the die's top face.
var BOMB_ARM_ROLL = 6;
// Push/Pull card movement distance (GDD §9.2/§9.3). Both are transfer-only — neither
// touches bomb.counterValue nor can ever trigger an explosion (Push: user ruling
// 2026-08-17; Pull: ruling extended 2026-08-21 — both supersede their original GDD text).
var PUSH_PULL_STEPS = 5;
// Timer Increase card amount (GDD §9.4): added to bomb.counterValue, only while the
// bomb is active — a no-op when there is currently no bomb in play.
var TIMER_INCREASE_AMOUNT = 10;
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
// --- Card distribution (Feature 2.1) ------------------------------------------
// Tops off `player`'s hand up to MAX_HAND_CARDS, one uniform-random draw per empty slot,
// each draw excluding every CardType already in the hand (including ones just drawn in this
// same call) so a hand never holds two cards of the same type. No-ops on an already-full
// hand. Called wherever a player's turn genuinely starts: once for every player in
// startMatch (full starting hand, user ruling) and again for the new current player in
// handleRollDice's turn-advancement branch (start-of-turn top-off). Frozen players never
// reach the latter call — nextTurnUserId (Feature 1.8) never assigns them as current, so
// their turn never "starts" in this sense.
//
// Builds the new hand in a local array and assigns it once at the end, rather than pushing
// onto player.handCards in place — matching every other array mutation in this file
// (buildTurnOrder's `state.turnOrderUserIds = order`, matchLeave's `matchState.players =
// ...filter(...)`), none of which mutate a state-provided array in place either.
function drawCardsToFillHand(player, logger) {
    var hand = player.handCards.slice();
    while (hand.length < MAX_HAND_CARDS) {
        var available = ALL_CARD_TYPES.filter(function (c) { return hand.indexOf(c) < 0; });
        if (available.length === 0) {
            // MAX_HAND_CARDS >= ALL_CARD_TYPES.length: the no-duplicates pool is exhausted before
            // the hand is full. Stop topping off rather than pushing undefined (CODING_STANDARDS:
            // server errors log and return, never throw).
            logger.error("drawCardsToFillHand: card pool exhausted for user %s (hand size %d, MAX_HAND_CARDS %d)", player.userId, hand.length, MAX_HAND_CARDS);
            break;
        }
        var pick = available[Math.floor(Math.random() * available.length)];
        hand.push(pick);
    }
    player.handCards = hand;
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
// Transition lobby -> playing: assign spawn tiles (seat i -> i*SPAWN_STRIDE), deal every
// player a full starting hand (Feature 2.1), randomise turn order, set the first turn, then
// broadcast turnChanged (3) followed by matchState (1). Bomb assignment is intentionally
// deferred to Feature 1.4.
function startMatch(state, logger, dispatcher) {
    for (var i = 0; i < state.players.length; i++) {
        state.players[i].currentTile = (i * SPAWN_STRIDE) % BOARD_SIZE;
        drawCardsToFillHand(state.players[i], logger);
        state.players[i].hasUsedCardThisTurn = false; // Feature 2.2 — fresh per-turn card allowance
    }
    var order = buildTurnOrder(state.players);
    var firstTurn = order[0];
    state.turnOrderUserIds = order;
    state.currentTurnUserId = firstTurn;
    state.phase = "playing";
    state.lastUpdated = Date.now();
    // Excludes this match from rpcFindOrCreateMatch's "lobby" label search from this
    // point on — quick-play can only discover matches still accepting players.
    dispatcher.matchLabelUpdate("playing");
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
// --- Dice roll & movement (Feature 1.3) --------------------------------------
// Pure: destination tile after moving `delta` tiles from `fromTile`, wrapping at
// BOARD_SIZE in either direction. Dice movement always calls this with a positive
// `roll` where the sum can't go negative; Pull (Feature 2.4) calls stepMove with
// direction -1, so the double-mod form is needed to keep a negative delta wrapping
// to BOARD_SIZE-1 instead of JS's negative-remainder behavior (e.g. tile 0 - 1 must
// land on 39, not -1).
function computeDestination(fromTile, delta) {
    return ((fromTile + delta) % BOARD_SIZE + BOARD_SIZE) % BOARD_SIZE;
}
// The userId of the next eligible player after `currentUserId` in turnOrderUserIds —
// eligible meaning isAlive && connected && !isFrozen — wrapping and scanning at most one
// full cycle so a sole survivor gets their own turn back. Returns null when the current
// user is absent from the order OR no eligible player remains; the caller then leaves the
// turn untouched rather than corrupting it. Eliminated/disconnected players are skipped
// with no mutation. A frozen player's turn is CONSUMED as it is skipped (Feature 1.8, GDD
// §7): clear their isFrozen flag in place so they are eligible again next lap — this is a
// deliberate, documented mutation, matching this file's other "deterministic given inputs,
// mutates in place" helpers (explodeBomb, resolveBombTransfer). Eliminated players still
// stay in turnOrderUserIds (the immutable seating is also the 1.6b re-arm tie-breaker).
function nextTurnUserId(state, currentUserId) {
    var order = state.turnOrderUserIds;
    var idx = order.indexOf(currentUserId);
    if (idx < 0) {
        return null;
    }
    for (var offset = 1; offset <= order.length; offset++) {
        var candidate = findPlayer(state, order[(idx + offset) % order.length]);
        if (candidate === null || !candidate.isAlive || !candidate.connected) {
            continue;
        }
        if (candidate.isFrozen) {
            candidate.isFrozen = false; // turn consumed: no roll/move, counter unchanged (GDD §7)
            continue;
        }
        return candidate.userId;
    }
    return null;
}
// Server-authoritative die. Impure (RNG) but SDK-free, so unit tests assert its range
// over many samples. Client-sent dice values are never trusted — only this result is used.
function rollDie() {
    return Math.floor(Math.random() * (DICE_MAX_VALUE - DICE_MIN_VALUE + 1)) + DICE_MIN_VALUE;
}
// Outbound opcode 4. Carries only the roller and the value; the resulting tile is delivered
// by the matchState (opcode 1) broadcast that follows.
function broadcastDiceResult(dispatcher, playerId, value) {
    dispatcher.broadcastMessage(OP_DICE_RESULT, JSON.stringify({ type: "diceResult", playerId: playerId, value: value }));
}
// --- Bomb initialization (Feature 1.4) ---------------------------------------
// Server-authoritative initial bomb counter. Impure (RNG) but SDK-free, so unit tests assert
// its range over many samples. Yields an integer in [BOMB_COUNTER_MIN, BOMB_COUNTER_MAX].
function rollBombCounter() {
    return Math.floor(Math.random() * (BOMB_COUNTER_MAX - BOMB_COUNTER_MIN + 1)) + BOMB_COUNTER_MIN;
}
// --- Bomb explosion & elimination (Feature 1.6) -------------------------------
// Resolve a detonation: eliminate every alive player standing on the holder's tile (the
// holder included — GDD §10 multiple elimination) and deactivate the bomb. Deterministic
// given the state, so the mutation is unit-tested exactly; the trigger (a per-step
// decrement landing on BOMB_COUNTER_FLOOR) lives in the caller. Returns the explosion
// facts for the bombExploded (opcode 2) broadcast, or null when no valid holder exists
// (corrupt state — the caller logs and continues without an explosion). The bomb returns
// via the next rolled 6 (the 1.4 arming rule re-opens); win/draw resolution is Feature 1.9.
function explodeBomb(state) {
    var holderId = state.bomb.currentHolderUserId;
    var holder = holderId === null ? null : findPlayer(state, holderId);
    if (holder === null) {
        return null;
    }
    var explosionTile = holder.currentTile;
    var eliminatedPlayerIds = [];
    for (var i = 0; i < state.players.length; i++) {
        var p = state.players[i];
        if (p.isAlive && p.currentTile === explosionTile) {
            p.isAlive = false;
            eliminatedPlayerIds.push(p.userId);
        }
    }
    holder.hasBomb = false;
    state.bomb.currentHolderUserId = null;
    state.bomb.isActive = false;
    return { explosionTile: explosionTile, eliminatedPlayerIds: eliminatedPlayerIds };
}
// Outbound opcode 2. Carries the tile the bomb detonated on and everyone it eliminated;
// the resulting authoritative state is delivered by the matchState (1) that follows.
function broadcastBombExploded(dispatcher, explosion) {
    dispatcher.broadcastMessage(OP_BOMB_EXPLODED, JSON.stringify({
        type: "bombExploded",
        explosionTile: explosion.explosionTile,
        eliminatedPlayerIds: explosion.eliminatedPlayerIds,
    }));
}
// --- Win condition (Feature 1.9) ----------------------------------------------
// Resolve win/draw from the post-elimination survivor count (GDD §5 re-arm section / §10-§11).
// Deterministic given the state, so unit-tested exactly, mirroring explodeBomb/armBomb's
// mutate-in-place style. Only called by the caller after an explosion just resolved: 0 alive
// -> draw; exactly 1 alive -> that player wins; 2+ alive -> a no-op, leaving the standing
// re-arm-via-next-6 path (Feature 1.6) to continue untouched. Returns true when the match just
// ended, so the caller can skip turn advancement/re-arm and broadcast the ended matchState —
// once phase is "ended", handleRollDice's own leading phase check rejects every further roll.
function resolveWinCondition(state) {
    var alive = state.players.filter(function (p) { return p.isAlive; });
    if (alive.length === 0) {
        state.phase = "ended";
        state.isDraw = true;
        return true;
    }
    if (alive.length === 1) {
        state.phase = "ended";
        state.winnerId = alive[0].userId;
        return true;
    }
    return false;
}
// Arm the bomb to `holderUserId` with an explicit `counterValue` — deterministic given its
// inputs (the RNG lives in rollBombCounter) so the mutation can be unit-tested exactly. Sets
// the holder's hasBomb flag and the bomb's holder/counter/active fields together so
// bomb.currentHolderUserId and player.hasBomb never disagree.
function armBomb(state, holderUserId, counterValue) {
    var holder = findPlayer(state, holderUserId);
    if (!holder) {
        return; // defensive — the caller only ever passes a validated current-turn sender
    }
    holder.hasBomb = true;
    state.bomb.currentHolderUserId = holderUserId;
    state.bomb.counterValue = counterValue;
    state.bomb.isActive = true;
}
// Pure mutation, mirrors armBomb's invariant: bomb.currentHolderUserId and
// player.hasBomb never disagree.
function transferBomb(state, from, to) {
    from.hasBomb = false;
    to.hasBomb = true;
    state.bomb.currentHolderUserId = to.userId;
}
// --- Bomb transfer (Feature 1.7) ----------------------------------------------
// Per-step check (GDD §6 Rules 1-3, unified: every step is a "landing", so the same
// check covers holder-passes-player, player-passes-holder, and same-tile-on-landing).
// Called after `mover`'s tile has already been advanced for this step, BEFORE the
// counter decrement (SERVER_ARCHITECTURE.md Dice Roll order: advance -> transfer ->
// decrement -> explode) — so a transfer and a same-step detonation resolve against the
// POST-transfer holder. Returns the new holder's userId for logging, or null if nothing
// transferred. Rule 4 (skip card) will extend this once Feature 2.6 adds the skip flag.
function resolveBombTransfer(state, mover) {
    if (!state.bomb.isActive) {
        return null; // no bomb in play
    }
    if (mover.hasBomb) {
        // Rule 1: holder passes another player -> transfers to them. Tie-break when 2+
        // other alive players share the landed tile: first alive match by join order
        // (state.players array order) — deterministic, matching every other scan in this
        // file (nextTurnUserId, explodeBomb).
        for (var i = 0; i < state.players.length; i++) {
            var other = state.players[i];
            if (other.userId !== mover.userId && other.isAlive && other.currentTile === mover.currentTile) {
                transferBomb(state, mover, other);
                return other.userId;
            }
        }
        return null;
    }
    // Rule 2/3: mover (non-holder) lands on the current holder's tile -> receives it.
    var holder = state.bomb.currentHolderUserId === null ? null : findPlayer(state, state.bomb.currentHolderUserId);
    if (holder && holder.isAlive && holder.currentTile === mover.currentTile) {
        transferBomb(state, holder, mover);
        return mover.userId;
    }
    return null;
}
// Advances `mover` exactly one tile (wrapping) and resolves any resulting bomb transfer.
// `direction` is +1 (clockwise — dice movement, Push) or -1 (counter-clockwise — Pull,
// Feature 2.4; GDD §3's sole exception to clockwise-only movement). The single
// "advance + transfer" primitive shared by dice movement (handleRollDice, which layers its
// own counter-decrement/explosion check per step on top) and card effects that reposition a
// player (Push — Feature 2.3, Pull — Feature 2.4; a code-review finding on 2.3 flagged
// independently-written duplicate loops as exactly the class of drift the Feature 1.7
// postmortem warned about — extracted here so all three stay in lockstep, e.g. when
// Feature 2.6's skip flag extends resolveBombTransfer).
function stepMove(state, mover, direction) {
    if (direction === void 0) { direction = 1; }
    mover.currentTile = computeDestination(mover.currentTile, direction);
    resolveBombTransfer(state, mover);
}
// Inbound opcode 10. The current-turn player rolls a server die (1–6) and walks that many
// tiles clockwise ONE STEP AT A TIME (Feature 1.6 — GDD §8). Per step: advance the tile,
// resolve any bomb transfer (Feature 1.7), then — if the bomb was active before this roll —
// decrement the counter by 1; the instant it lands exactly on BOMB_COUNTER_FLOOR the bomb
// detonates at the HOLDER's tile (not necessarily the mover's), every alive player on that
// tile is eliminated, and the mover's remaining steps are cancelled.
//
// Feature 1.4 arming doubles as the RE-ARM rule (user ruling 2026-07-20): the first 6 rolled
// while no bomb was active at roll time arms it to the roller (fresh 60–120 counter) AFTER
// the walk, so the arming move neither decrements nor detonates the counter it sets
// (`wasActive` gates both). After an explosion the same rule re-opens — the bomb returns via
// the NEXT rolled 6. A 6 that triggers an explosion does NOT re-arm on the same roll (a bomb
// existed when it was thrown). Win/draw on 0–1 survivors is Feature 1.9; until then the
// match stays in "playing" (documented interim). Any client payload is ignored; the server
// trusts only its own RNG and the sender identity. All rejections return with no mutation
// and no broadcast, so the last authoritative matchState is unchanged.
//
// Ordering is crash-safe on purpose: every STATE mutation (walk + explosion + arm + turn
// advance) is committed BEFORE any broadcast, so a dispatcher error mid-handler still leaves
// a fully-progressed, consistent state — the roller can never move, detonate, or take a turn
// twice on a retried tick. Broadcast order: diceResult (4) -> [bombExploded (2) if it
// detonated] -> matchState (1) -> turnChanged (3) -> matchState (1). Turn advancement skips
// eliminated, disconnected, and frozen players (nextTurnUserId — Feature 1.8); a frozen
// player's flag is cleared as their turn is consumed, so that clear is already part of the
// single committed state this handler's matchState broadcasts reflect.
function handleRollDice(state, senderId, logger, dispatcher) {
    if (state.phase !== "playing") {
        return; // AR2 — rolls are only valid mid-match
    }
    if (senderId !== state.currentTurnUserId) {
        return; // AR1 — not this player's turn (also rejects a repeat roll after auto-advance)
    }
    var player = findPlayer(state, senderId);
    if (!player || !player.isAlive) {
        return; // AR3 — eliminated players cannot roll
    }
    // --- Commit all state changes first: walk step by step, resolve any detonation, ---
    // --- (maybe) arm the bomb, advance the turn. ---
    var wasActive = state.bomb.isActive;
    var value = rollDie();
    var explosion = null;
    var stepsTaken = 0;
    for (var step = 0; step < value; step++) {
        stepMove(state, player);
        stepsTaken++;
        // The > FLOOR guard keeps the counter from ever going below 0, even from a state a
        // future bug might corrupt — an active bomb never rests at 0 through this handler.
        if (wasActive && state.bomb.counterValue > BOMB_COUNTER_FLOOR) {
            state.bomb.counterValue = state.bomb.counterValue - 1;
            if (state.bomb.counterValue === BOMB_COUNTER_FLOOR) {
                explosion = explodeBomb(state);
                if (explosion === null) {
                    logger.warn("bomb_realtime_match: counter hit 0 with no valid holder; no explosion resolved");
                }
                break; // remaining steps are cancelled either way
            }
        }
    }
    // Feature 1.9 — resolve win/draw from the explosion's aftermath BEFORE arming/turn
    // advancement, so a match-ending detonation never re-arms a bomb or hands off a turn.
    var matchEnded = explosion !== null && resolveWinCondition(state);
    // Feature 1.4 arming — and, post-explosion, the 1.6 re-arm (same rule; user ruling): the
    // first 6 rolled while no bomb was active AT ROLL TIME arms a fresh bomb to this roller.
    // Gating on the pre-roll snapshot (not the live isActive) also stops a 6 whose own steps
    // just detonated the previous bomb from instantly re-arming to the mover. A match-ending
    // detonation never reaches here anyway: it implies wasActive was true, so `!wasActive`
    // is already false — matchEnded needs no separate guard on this branch.
    if (!wasActive && value === BOMB_ARM_ROLL) {
        armBomb(state, senderId, rollBombCounter());
        logger.info("bomb_realtime_match: bomb armed to " + senderId + " with counter " + state.bomb.counterValue);
    }
    // No next turn to compute once the match has ended (Feature 1.9) — currentTurnUserId is
    // simply left at its last value; phase!=="playing" already rejects every further roll.
    var nextTurn = matchEnded ? null : nextTurnUserId(state, senderId);
    if (nextTurn !== null) {
        state.currentTurnUserId = nextTurn;
        // Feature 2.1 — start-of-turn top-off for the player whose turn is now starting.
        var nextPlayer = findPlayer(state, nextTurn);
        if (nextPlayer) {
            drawCardsToFillHand(nextPlayer, logger);
            nextPlayer.hasUsedCardThisTurn = false; // Feature 2.2 — fresh per-turn card allowance
        }
    }
    else if (!matchEnded) {
        // The roller is absent from a corrupt turnOrderUserIds. Leave the turn unchanged rather
        // than nulling it; a dead/absent turn holder can never roll, so no progress is faked.
        logger.warn("bomb_realtime_match: no eligible next turn after " + senderId + "; turn left unchanged");
    }
    state.lastUpdated = Date.now();
    if (explosion !== null) {
        logger.info("bomb_realtime_match: bomb exploded on tile " + explosion.explosionTile +
            " eliminating [" + explosion.eliminatedPlayerIds.join(", ") + "]; " +
            (value - stepsTaken) + " step(s) cancelled");
    }
    if (matchEnded) {
        logger.info("bomb_realtime_match: match ended — " +
            (state.isDraw ? "draw" : "winner " + state.winnerId));
    }
    logger.info("bomb_realtime_match: player " + senderId + " rolled " + value + " -> tile " + player.currentTile);
    // --- Broadcasts (best-effort; the state above is already committed & consistent). ---
    broadcastDiceResult(dispatcher, senderId, value);
    if (explosion !== null) {
        broadcastBombExploded(dispatcher, explosion);
    }
    broadcastMatchState(dispatcher, state);
    if (nextTurn !== null) {
        broadcastTurnChanged(dispatcher, nextTurn);
        broadcastMatchState(dispatcher, state);
    }
}
// --- Card use (Feature 2.2) ---------------------------------------------------
// Outbound opcode 5. The resulting authoritative state (hand contents, isFrozen, etc.)
// is delivered by the matchState (opcode 1) broadcast that follows, same pattern as
// diceResult/bombExploded.
function broadcastCardUsed(dispatcher, cardType, actorId, targetId) {
    dispatcher.broadcastMessage(OP_CARD_USED, JSON.stringify({ type: "cardUsed", cardType: cardType, actorId: actorId, targetId: targetId }));
}
// Moves `target` exactly PUSH_PULL_STEPS tiles via stepMove (advance + bomb transfer per
// step — shared with dice movement): direction +1 for Push (clockwise), -1 for Pull
// (counter-clockwise, wrapping 0 -> 39). Deliberately does NOT touch bomb.counterValue and
// can never trigger an explosion for either card — both are connected to bomb TRANSFER
// only (Push: user ruling 2026-08-17; Pull: ruling extended 2026-08-21 — both supersede
// their original GDD §9.2/§9.3 "counter decreases by 5" text). A single parameterized
// helper rather than two near-identical loops on purpose — Push/Pull as separate functions
// was flagged in code review as exactly the "independently-written duplicate loop" drift
// the Feature 1.7 postmortem warned about (the same reasoning that already produced the
// shared stepMove primitive one level down).
function applyPushPull(state, target, direction) {
    for (var step = 0; step < PUSH_PULL_STEPS; step++) {
        stepMove(state, target, direction);
    }
}
// Inbound opcode 11. Validates then applies a card effect; rejects with no state
// mutation and no broadcast on any failure (matches handleRollDice/handleReady).
// "freeze" (2.2), "push" (2.3), "pull" (2.4), and "timerIncrease" (2.5) are implemented —
// the other CardType values are rejected here the same way an unheld card would be, since
// drawCardsToFillHand can already deal them but no effect exists yet for them.
function handleUseCard(state, senderId, cardType, targetId, logger, dispatcher) {
    if (state.phase !== "playing") {
        return; // cards are only valid mid-match
    }
    if (senderId !== state.currentTurnUserId) {
        return; // only the current-turn player may use a card (GDD §7 step 2)
    }
    var sender = findPlayer(state, senderId);
    if (!sender || !sender.isAlive) {
        return; // eliminated players cannot use cards
    }
    if (sender.hasUsedCardThisTurn) {
        return; // GDD §7 — one Power Card per turn
    }
    if (cardType !== "freeze" && cardType !== "push" && cardType !== "pull" && cardType !== "timerIncrease") {
        return; // only Freeze/Push/Pull/TimerIncrease are implemented so far (2.6 adds the rest)
    }
    if (sender.handCards.indexOf(cardType) < 0) {
        return; // sender does not hold this card
    }
    if (cardType === "timerIncrease") {
        if (targetId !== senderId) {
            return; // GDD §9.4 — timerIncrease targets self, unlike freeze/push/pull
        }
    }
    else if (targetId === senderId) {
        return; // GDD §9.1/§9.2/§9.3 — freeze/push/pull all target "any other player", never self
    }
    var target = findPlayer(state, targetId);
    if (!target || !target.isAlive) {
        return; // target must be an alive participant
    }
    if (cardType === "freeze") {
        target.isFrozen = true;
    }
    else if (cardType === "push") {
        applyPushPull(state, target, 1);
    }
    else if (cardType === "pull") {
        applyPushPull(state, target, -1);
    }
    else {
        // timerIncrease (Feature 2.5, GDD §9.4): only while a bomb is active — a no-op
        // otherwise. Can never trigger an explosion (only a decrement to exactly 0 does).
        if (state.bomb.isActive) {
            state.bomb.counterValue = state.bomb.counterValue + TIMER_INCREASE_AMOUNT;
        }
    }
    // Rebuild wholesale rather than splice in place — handCards is an array nested inside
    // a state-provided player object (CODING_STANDARDS "Array Fields Nested Inside State").
    sender.handCards = sender.handCards.filter(function (c) { return c !== cardType; });
    sender.hasUsedCardThisTurn = true;
    state.lastUpdated = Date.now();
    logger.info("bomb_realtime_match: player " + senderId + " used " + cardType + " on " + targetId);
    broadcastCardUsed(dispatcher, cardType, senderId, targetId);
    broadcastMatchState(dispatcher, state);
}
// --- Lifecycle handlers ------------------------------------------------------
var matchInit = function (ctx, logger, nk, params) {
    logger.info("bomb_realtime_match: matchInit");
    return {
        state: encodeState(createInitialState()),
        tickRate: TICK_RATE,
        label: "lobby",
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
            hasUsedCardThisTurn: false,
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
                case OP_ROLL_DICE:
                    // Feature 1.3 — current-turn player rolls & moves; the turn then auto-advances.
                    handleRollDice(matchState, message.sender.userId, logger, dispatcher);
                    break;
                case OP_USE_CARD: {
                    // Feature 2.2 — decode { type: "useCard", cardType, targetId } (CLIENT_ARCHITECTURE.md).
                    // A malformed payload throws JSON.parse's error, which the surrounding try/catch
                    // logs and swallows — matching this loop's "one bad message never breaks the match".
                    var payload = JSON.parse(nk.binaryToString(message.data));
                    handleUseCard(matchState, message.sender.userId, payload.cardType, payload.targetId, logger, dispatcher);
                    break;
                }
                default:
                    // endTurn (12) reserved/unused.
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
// Quick-play (Feature 1.6c): finds an open bomb_realtime_match (label "lobby",
// at least one free seat) and returns its id, or creates a new one if none exists.
// Nakama's match registry (what nk.matchList reads) takes ~1s after nk.matchCreate to
// make a new match discoverable — measured empirically against 3.22.0. Two callers
// within that window (or genuinely concurrent, before either has joined) can both see
// zero matches and each create one — matchJoinAttempt's capacity/phase checks keep this
// safe, the occasional extra 1-player lobby self-reaps via EMPTY_MATCH_GRACE_TICKS.
var rpcFindOrCreateMatch = function (ctx, logger, nk, payload) {
    var matches;
    try {
        matches = nk.matchList(10, true, "lobby", 1, MAX_PLAYERS - 1, null);
    }
    catch (error) {
        logger.error("bomb_realtime_match: matchList failed: " + String(error));
        throw new Error("Failed to search for matches");
    }
    if (matches.length > 0) {
        logger.info("bomb_realtime_match: found open match " + matches[0].matchId);
        return JSON.stringify({ matchId: matches[0].matchId, created: false });
    }
    var matchId;
    try {
        matchId = nk.matchCreate("bomb_realtime_match", {});
    }
    catch (error) {
        logger.error("bomb_realtime_match: matchCreate failed: " + String(error));
        throw new Error("Failed to create match");
    }
    logger.info("bomb_realtime_match: created match " + matchId);
    return JSON.stringify({ matchId: matchId, created: true });
};
function rpcHealthcheck(ctx, logger, nk, payload) {
    logger.info("Healthcheck RPC called with payload: " + payload);
    return JSON.stringify({ success: true });
}
function InitModule(ctx, logger, nk, initializer) {
    initializer.registerRpc("rpcHealthcheck", rpcHealthcheck);
    initializer.registerRpc("rpcCreateMatch", rpcCreateMatch);
    initializer.registerRpc("rpcFindOrCreateMatch", rpcFindOrCreateMatch);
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
