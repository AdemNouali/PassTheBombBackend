"use strict";
function rpcHealthcheck(ctx, logger, nk, payload) {
    logger.info("Healthcheck RPC called with payload: " + payload);
    return JSON.stringify({ success: true });
}
System.register("Match", [], function (exports_1, context_1) {
    "use strict";
    var DEFAULT_BOMB_TIMER_MS;
    var __moduleName = context_1 && context_1.id;
    function createInitialState() {
        return {
            players: [],
            bombHolderUserId: null,
            timerMs: DEFAULT_BOMB_TIMER_MS,
            roundActive: false,
            lastUpdated: Date.now(),
        };
    }
    function decodeState(state) {
        if (!state || state.length === 0) {
            return createInitialState();
        }
        try {
            return JSON.parse(state);
        }
        catch (error) {
            return createInitialState();
        }
    }
    function encodeState(state) {
        return JSON.stringify(state);
    }
    function broadcastMatchState(logger, dispatcher, state) {
        try {
            dispatcher.broadcastMessage(1, JSON.stringify({ type: "matchState", state: state }));
        }
        catch (error) {
            logger.error("Failed to broadcast state: " + String(error));
        }
    }
    function findPlayerIndex(state, userId, sessionId) {
        return state.players.findIndex(function (player) { return player.userId === userId && player.sessionId === sessionId; });
    }
    function findPlayerById(state, userId) {
        var _a;
        return (_a = state.players.find(function (player) { return player.userId === userId; })) !== null && _a !== void 0 ? _a : null;
    }
    function startRoundIfNeeded(logger, dispatcher, state) {
        if (!state.roundActive && state.players.length >= 2) {
            var randomPlayer = state.players[Math.floor(Math.random() * state.players.length)];
            state.bombHolderUserId = randomPlayer.userId;
            state.timerMs = DEFAULT_BOMB_TIMER_MS;
            state.roundActive = true;
            state.lastUpdated = Date.now();
            broadcastMatchState(logger, dispatcher, state);
        }
        return state;
    }
    function explodeBomb(logger, dispatcher, state) {
        var _a;
        state.roundActive = false;
        var loser = findPlayerById(state, (_a = state.bombHolderUserId) !== null && _a !== void 0 ? _a : "");
        var message = {
            type: "bombExploded",
            loser: loser ? { userId: loser.userId, username: loser.username } : null,
        };
        try {
            dispatcher.broadcastMessage(2, JSON.stringify(message));
        }
        catch (error) {
            logger.error("Failed to broadcast bomb explode: " + String(error));
        }
        return state;
    }
    function applyPassBomb(logger, dispatcher, state, senderId, targetUserId) {
        var sender = findPlayerById(state, senderId);
        var target = findPlayerById(state, targetUserId);
        if (!state.roundActive) {
            return state;
        }
        if (!sender || state.bombHolderUserId !== senderId) {
            return state;
        }
        if (!target || target.userId === senderId) {
            return state;
        }
        state.bombHolderUserId = target.userId;
        state.timerMs = DEFAULT_BOMB_TIMER_MS;
        state.lastUpdated = Date.now();
        broadcastMatchState(logger, dispatcher, state);
        return state;
    }
    function matchInit(ctx, logger, nk, params) {
        var state = createInitialState();
        return { state: encodeState(state), tickRate: 1 };
    }
    exports_1("matchInit", matchInit);
    function matchJoinAttempt(ctx, logger, nk, dispatcher, tick, presence, metadata, state) {
        var matchState = decodeState(state);
        if (findPlayerById(matchState, presence.userId)) {
            return { state: state, accept: false, rejectMessage: "Player is already in the match." };
        }
        return { state: state, accept: true };
    }
    exports_1("matchJoinAttempt", matchJoinAttempt);
    function matchJoin(ctx, logger, nk, dispatcher, tick, presence, metadata, state) {
        var _a;
        var matchState = decodeState(state);
        matchState.players.push({
            userId: presence.userId,
            sessionId: presence.sessionId,
            username: (_a = presence.username) !== null && _a !== void 0 ? _a : null,
            connected: true,
        });
        startRoundIfNeeded(logger, dispatcher, matchState);
        return { state: encodeState(matchState) };
    }
    exports_1("matchJoin", matchJoin);
    function matchLeave(ctx, logger, nk, dispatcher, tick, presence, state) {
        var matchState = decodeState(state);
        var index = findPlayerIndex(matchState, presence.userId, presence.sessionId);
        if (index >= 0) {
            matchState.players[index].connected = false;
        }
        return { state: encodeState(matchState) };
    }
    exports_1("matchLeave", matchLeave);
    function matchLoop(ctx, logger, nk, dispatcher, tick, state) {
        var matchState = decodeState(state);
        if (!matchState.roundActive) {
            return { state: encodeState(matchState) };
        }
        matchState.timerMs -= tick * 1000;
        if (matchState.timerMs <= 0) {
            explodeBomb(logger, dispatcher, matchState);
        }
        matchState.lastUpdated = Date.now();
        return { state: encodeState(matchState) };
    }
    exports_1("matchLoop", matchLoop);
    function matchReceive(ctx, logger, nk, dispatcher, tick, data, presence, state) {
        var matchState = decodeState(state);
        try {
            var payload = JSON.parse(data);
            if (payload.type === "passBomb" && typeof payload.targetUserId === "string") {
                applyPassBomb(logger, dispatcher, matchState, presence.userId, payload.targetUserId);
            }
        }
        catch (error) {
            logger.error("Invalid match receive payload: " + String(error));
        }
        return { state: encodeState(matchState) };
    }
    exports_1("matchReceive", matchReceive);
    function matchTerminate(ctx, logger, nk, dispatcher, tick, state, graceSeconds) {
        var matchState = decodeState(state);
        logger.info("Match terminated. Player count: " + matchState.players.length);
    }
    exports_1("matchTerminate", matchTerminate);
    return {
        setters: [],
        execute: function () {
            DEFAULT_BOMB_TIMER_MS = 10000;
        }
    };
});
System.register("main", ["./Healthcheck", "Match"], function (exports_2, context_2) {
    "use strict";
    var Healthcheck_1, Match_1;
    var __moduleName = context_2 && context_2.id;
    function InitModule(ctx, logger, nk, initializer) {
        initializer.registerRpc("rpcHealthcheck", Healthcheck_1.rpcHealthcheck);
        initializer.registerMatch("bomb_realtime_match", {
            init: Match_1.matchInit,
            joinAttempt: Match_1.matchJoinAttempt,
            join: Match_1.matchJoin,
            leave: Match_1.matchLeave,
            loop: Match_1.matchLoop,
            receive: Match_1.matchReceive,
            terminate: Match_1.matchTerminate,
        });
        logger.info("Initializing module");
    }
    return {
        setters: [
            function (Healthcheck_1_1) {
                Healthcheck_1 = Healthcheck_1_1;
            },
            function (Match_1_1) {
                Match_1 = Match_1_1;
            }
        ],
        execute: function () {
        }
    };
});
