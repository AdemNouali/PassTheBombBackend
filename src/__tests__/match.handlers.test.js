// Feature 1.1 — Match Initialization: handler scenario harness.
//
// Loads the ACTUAL compiled bundle (the exact artifact Nakama's goja runtime
// executes) inside a Node `vm` context, captures the handlers registered through
// InitModule's mock `initializer`, then drives every match-lifecycle scenario
// with faithful Nakama mocks (logger / dispatcher / presences / messages).
//
// No Nakama, Docker, or network needed — this exercises the real handler logic
// in isolation. Usage:  node src/__tests__/match.handlers.test.js [bundlePath]
// Defaults to ../../builds/index.js when no path is given.

"use strict";

const fs = require("fs");
const vm = require("vm");
const path = require("path");

// --- Bundle loading ----------------------------------------------------------

const bundlePath = process.argv[2]
  ? path.resolve(process.argv[2])
  : path.join(__dirname, "..", "..", "builds", "index.js");

const code = fs.readFileSync(bundlePath, "utf8");
const context = vm.createContext({});
new vm.Script(code, { filename: bundlePath }).runInContext(context);

if (typeof context.InitModule !== "function") {
  console.error("FATAL: bundle did not define a global InitModule");
  process.exit(2);
}

// Capture the registered match handlers + RPCs by running InitModule with mocks.
let HANDLERS = null;
let MATCH_NAME = null;
const RPCS = {};
const initializer = {
  registerRpc: (name, fn) => { RPCS[name] = fn; },
  registerMatch: (name, h) => { MATCH_NAME = name; HANDLERS = h; },
  // Unused-by-1.1 initializer surface (present so a stray call never crashes).
  registerRpcWithOpts: () => {},
  registerMatchmakerMatched: () => {},
};
context.InitModule({}, makeLogger(), {}, initializer);

if (!HANDLERS) {
  console.error("FATAL: InitModule did not register a match handler");
  process.exit(2);
}

// --- Mocks -------------------------------------------------------------------

function makeLogger() {
  const logs = [];
  const at = (level) => (...args) => logs.push({ level, msg: args.join(" ") });
  return { logs, info: at("info"), warn: at("warn"), error: at("error"), debug: at("debug") };
}

function makeDispatcher() {
  const broadcasts = [];
  const kicked = [];
  return {
    broadcasts,
    kicked,
    broadcastMessage: (opcode, data) => broadcasts.push({ opcode, data }),
    broadcastMessageDeferred: (opcode, data) => broadcasts.push({ opcode, data, deferred: true }),
    matchKick: (presences) => presences.forEach((p) => kicked.push(p.userId)),
    matchLabelUpdate: () => {},
  };
}

function presence(userId, sessionId, username) {
  return {
    userId,
    sessionId: sessionId || userId + "-sess",
    username: username === undefined ? userId + "-name" : username,
    node: "nakama-node-1",
  };
}

function strToAB(s) {
  const buf = new ArrayBuffer(s.length);
  const view = new Uint8Array(buf);
  for (let i = 0; i < s.length; i++) view[i] = s.charCodeAt(i);
  return buf;
}

function message(opCode, sender, obj) {
  return {
    sender,
    persistence: false,
    status: "",
    opCode,
    data: strToAB(JSON.stringify(obj || {})),
    reliable: true,
    receiveTimeMs: 0,
  };
}

// --- Handler drivers (thread state exactly like Nakama does) ------------------

const CTX = {};
const NK = {};

function init(logger) {
  return HANDLERS.matchInit(CTX, logger || makeLogger(), NK, {});
}
function attempt(state, p, disp, logger, meta) {
  return HANDLERS.matchJoinAttempt(CTX, logger || makeLogger(), NK, disp || makeDispatcher(), 0, state, p, meta || {});
}
function join(state, presences, disp, logger) {
  return HANDLERS.matchJoin(CTX, logger || makeLogger(), NK, disp || makeDispatcher(), 0, state, presences).state;
}
function leave(state, presences, disp, logger) {
  return HANDLERS.matchLeave(CTX, logger || makeLogger(), NK, disp || makeDispatcher(), 0, state, presences).state;
}
function loop(state, messages, tick, disp, logger) {
  return HANDLERS.matchLoop(CTX, logger || makeLogger(), NK, disp || makeDispatcher(), tick || 0, state, messages || []);
}

// --- Assertions --------------------------------------------------------------

let PASS = 0;
let FAIL = 0;
const FAILURES = [];
let GROUP = "";

function group(name) { GROUP = name; console.log("\n== " + name + " =="); }

function check(name, cond, detail) {
  if (cond) {
    PASS++;
    console.log("  ✓ " + name);
  } else {
    FAIL++;
    const line = "[" + GROUP + "] " + name + (detail ? " — " + detail : "");
    FAILURES.push(line);
    console.log("  ✗ " + name + (detail ? "  (" + detail + ")" : ""));
  }
}

function eq(name, actual, expected) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  check(name, a === e, "expected " + e + " got " + a);
}

function snap(o) { return JSON.parse(JSON.stringify(o)); }

function fullStateBroadcasts(disp) { return disp.broadcasts.filter((b) => b.opcode === 1); }
function lastBroadcastState(disp) {
  const fs1 = fullStateBroadcasts(disp);
  if (fs1.length === 0) return null;
  return JSON.parse(fs1[fs1.length - 1].data).state;
}
function playerById(state, userId) { return state.players.find((p) => p.userId === userId) || null; }

// =============================================================================
// Scenarios
// =============================================================================

// --- A. Registration & init --------------------------------------------------
group("A. Registration & matchInit");
{
  eq("registered match name is bomb_realtime_match", MATCH_NAME, "bomb_realtime_match");
  const expectedHandlers = ["matchInit", "matchJoinAttempt", "matchJoin", "matchLeave", "matchLoop", "matchTerminate", "matchSignal"];
  expectedHandlers.forEach((h) => check("handler present: " + h, typeof HANDLERS[h] === "function"));
  check("rpcHealthcheck registered", typeof RPCS["rpcHealthcheck"] === "function");
  check("rpcCreateMatch registered", typeof RPCS["rpcCreateMatch"] === "function");

  const res = init();
  eq("matchInit tickRate", res.tickRate, 5);
  eq("tick rate constant is 5", context.TICK_RATE, 5);
  eq("matchInit label", res.label, "");
  const s = res.state;
  eq("init players empty", s.players, []);
  eq("init phase lobby", s.phase, "lobby");
  eq("init bomb inactive", s.bomb, { currentHolderUserId: null, counterValue: 0, isActive: false });
  eq("init currentTurnUserId null", s.currentTurnUserId, null);
  eq("init turnOrder empty", s.turnOrderUserIds, []);
  eq("init winnerId null", s.winnerId, null);
  eq("init isDraw false", s.isDraw, false);
  check("init lastUpdated is number", typeof s.lastUpdated === "number");
}

// --- B. Single join ----------------------------------------------------------
group("B. Single player join");
{
  let s = init().state;
  const p1 = presence("u1", "u1-s1", "Alice");
  const a = attempt(s, p1);
  eq("attempt accepted", a.accept, true);

  const disp = makeDispatcher();
  s = join(s, [p1], disp);
  eq("players length 1", s.players.length, 1);
  const pl = playerById(s, "u1");
  check("player exists", pl !== null);
  eq("userId", pl.userId, "u1");
  eq("sessionId", pl.sessionId, "u1-s1");
  eq("username", pl.username, "Alice");
  eq("connected", pl.connected, true);
  eq("isAlive", pl.isAlive, true);
  eq("hasBomb", pl.hasBomb, false);
  eq("isFrozen", pl.isFrozen, false);
  eq("currentTile", pl.currentTile, 0);
  eq("handCards empty", pl.handCards, []);
  eq("characterName null", pl.characterName, null);

  const fsb = fullStateBroadcasts(disp);
  eq("exactly one matchState broadcast", fsb.length, 1);
  const wire = JSON.parse(fsb[0].data);
  eq("broadcast wire type", wire.type, "matchState");
  eq("broadcast contains player", wire.state.players.length, 1);
}

// --- C. 2/3/4 players join sequentially --------------------------------------
group("C. 2/3/4 players join");
{
  let s = init().state;
  const ps = [presence("u1"), presence("u2"), presence("u3"), presence("u4")];
  for (let i = 0; i < ps.length; i++) {
    const a = attempt(s, ps[i]);
    eq("attempt " + (i + 1) + " accepted", a.accept, true);
    const disp = makeDispatcher();
    s = join(s, [ps[i]], disp);
    eq("players length == " + (i + 1), s.players.length, i + 1);
    eq("join " + (i + 1) + " broadcasts matchState once", fullStateBroadcasts(disp).length, 1);
  }
  eq("all four userIds present", s.players.map((p) => p.userId), ["u1", "u2", "u3", "u4"]);
  eq("all connected", s.players.every((p) => p.connected), true);
}

// --- D. Capacity: join attempt when full -------------------------------------
group("D. Capacity reject at matchJoinAttempt (match full)");
{
  let s = init().state;
  ["u1", "u2", "u3", "u4"].forEach((u) => { s = join(s, [presence(u)]); });
  const a = attempt(s, presence("u5"));
  eq("5th attempt rejected", a.accept, false);
  eq("reject reason", a.rejectMessage, "Match is full");
  eq("state unchanged (still 4)", a.state.players.length, 4);
}

// --- E. Capacity race: burst join in matchJoin -------------------------------
group("E. Capacity hard-guard inside matchJoin (burst race)");
{
  // 4 already present, a 5th slips through to matchJoin -> must be kicked.
  let s = init().state;
  ["u1", "u2", "u3", "u4"].forEach((u) => { s = join(s, [presence(u)]); });
  const disp = makeDispatcher();
  s = join(s, [presence("u5")], disp);
  eq("still 4 players", s.players.length, 4);
  eq("u5 kicked", disp.kicked, ["u5"]);
  check("u5 not in state", playerById(s, "u5") === null);

  // 3 present, batch of [u4,u5] -> u4 added (4th), u5 kicked.
  let s2 = init().state;
  ["u1", "u2", "u3"].forEach((u) => { s2 = join(s2, [presence(u)]); });
  const disp2 = makeDispatcher();
  s2 = join(s2, [presence("u4"), presence("u5")], disp2);
  eq("batch fills to exactly 4", s2.players.length, 4);
  eq("only u5 kicked from batch", disp2.kicked, ["u5"]);
  check("u4 present", playerById(s2, "u4") !== null);
  check("u5 absent", playerById(s2, "u5") === null);
}

// --- F. Reject join after match started (non-member) -------------------------
group("F. Reject new player when match already started");
{
  let s = init().state;
  s = join(s, [presence("u1")]);
  s = join(s, [presence("u2")]);
  // Simulate a later-phase transition (Feature 1.2+) to exercise the guard now.
  s.phase = "playing";
  const a = attempt(s, presence("u3"));
  eq("new player rejected mid-match", a.accept, false);
  eq("reason match started", a.rejectMessage, "Match already started");
}

// --- G. Duplicate active session reject ---------------------------------------
group("G. Reject duplicate join from an already-connected member");
{
  let s = init().state;
  s = join(s, [presence("u1", "u1-s1")]);
  const a = attempt(s, presence("u1", "u1-s2")); // same userId, still connected
  eq("duplicate active rejected", a.accept, false);
  eq("reason already in match", a.rejectMessage, "Already in match");
}

// --- H. Leave retains slot (in-progress match) -------------------------------
group("H. matchLeave in PLAYING marks disconnected and retains the slot");
{
  let s = init().state;
  s = join(s, [presence("u1")]);
  s = join(s, [presence("u2")]);
  s.phase = "playing"; // phase-aware: retention applies only to in-progress matches
  const disp = makeDispatcher();
  const r = HANDLERS.matchLeave(CTX, makeLogger(), NK, disp, 5, s, [presence("u1")]);
  check("matchLeave returns an object (not null)", r !== null && typeof r === "object");
  s = r.state;
  eq("slot retained (still 2 players)", s.players.length, 2);
  eq("u1 marked disconnected", playerById(s, "u1").connected, false);
  eq("u2 still connected", playerById(s, "u2").connected, true);
  eq("leave broadcasts matchState", fullStateBroadcasts(disp).length, 1);
}

// --- I. RECONNECT to the same match (the core requirement) -------------------
group("I. Disconnect -> reconnect to SAME match preserves the slot");
{
  let s = init().state;
  s = join(s, [presence("u1", "u1-old", "Alice")]);
  s = join(s, [presence("u2", "u2-s", "Bob")]);

  // Match is in progress; simulate progress on u1's slot to prove the SAME slot is reused.
  s.phase = "playing"; // phase-aware leave retains the slot only while playing
  playerById(s, "u1").currentTile = 17;
  playerById(s, "u1").isAlive = true;
  playerById(s, "u1").handCards = ["freeze"];

  // u1 drops.
  s = leave(s, [presence("u1", "u1-old", "Alice")]);
  eq("u1 disconnected after leave", playerById(s, "u1").connected, false);

  // u1 reconnects with a brand-new session id (new socket, same device/userId).
  const aRe = attempt(s, presence("u1", "u1-NEW", "Alice"));
  eq("reconnect attempt accepted", aRe.accept, true);
  check("reconnect attempt carries no reject message", aRe.rejectMessage === undefined);

  const disp = makeDispatcher();
  s = join(s, [presence("u1", "u1-NEW", "Alice")], disp);

  eq("no duplicate slot created (still 2 players)", s.players.length, 2);
  const re = playerById(s, "u1");
  eq("reconnected slot connected again", re.connected, true);
  eq("session id updated to new socket", re.sessionId, "u1-NEW");
  eq("retained tile preserved across reconnect", re.currentTile, 17);
  eq("retained hand preserved across reconnect", re.handCards, ["freeze"]);
  eq("u2 untouched by u1 reconnect", playerById(s, "u2").connected, true);
  eq("reconnect broadcasts fresh matchState", fullStateBroadcasts(disp).length, 1);
  const wireState = lastBroadcastState(disp);
  eq("broadcast shows u1 reconnected", playerById(wireState, "u1").connected, true);
}

// --- J. Reconnect is allowed even when phase == playing ----------------------
group("J. Reconnect allowed while match is in progress");
{
  let s = init().state;
  s = join(s, [presence("u1")]);
  s = join(s, [presence("u2")]);
  s.phase = "playing";              // mid-match
  s = leave(s, [presence("u1")]);   // u1 drops mid-match
  const a = attempt(s, presence("u1", "u1-new"));
  eq("mid-match reconnect accepted", a.accept, true);
  const after = join(s, [presence("u1", "u1-new")]);
  eq("still in playing phase", after.phase, "playing");
  eq("u1 reconnected", playerById(after, "u1").connected, true);
}

// --- K. matchLoop ignores all inbound opcodes in 1.1 (authority) -------------
group("K. matchLoop: unhandled opcodes cause NO state change (authority)");
{
  let s = init().state;
  s = join(s, [presence("u1")]);
  s = join(s, [presence("u2")]);
  const before = snap(s);
  const disp = makeDispatcher();
  const logger = makeLogger();
  const msgs = [
    message(10, presence("u1"), { type: "rollDice" }),
    message(11, presence("u1"), { type: "useCard", cardType: "freeze", targetId: "u2" }),
    message(12, presence("u1"), { type: "endTurn" }),
    message(99, presence("u2"), { type: "garbage" }),
  ];
  const r = loop(s, msgs, 7, disp, logger);
  check("loop returns object (match alive)", r !== null);
  eq("state identical after unhandled opcodes", snap(r.state), before);
  eq("no broadcasts for unhandled opcodes", disp.broadcasts.length, 0);
  eq("each unhandled message logged at warn", logger.logs.filter((l) => l.level === "warn").length, 4);
}

// --- L. matchLoop termination (phase-aware) ----------------------------------
group("L. Termination: playing all-disconnected vs lobby emptied by leaves");
{
  // PLAYING, both disconnect -> slots retained, none connected -> terminate now.
  let s = init().state;
  s = join(s, [presence("u1")]);
  s = join(s, [presence("u2")]);
  s.phase = "playing";
  s = leave(s, [presence("u1")]);
  s = leave(s, [presence("u2")]);
  eq("both slots retained while playing", s.players.length, 2);
  check("playing all-disconnected -> loop returns null", loop(s, [], 9) === null);

  // PLAYING, one still connected -> stays alive.
  let s3 = init().state;
  s3 = join(s3, [presence("u1")]);
  s3 = join(s3, [presence("u2")]);
  s3.phase = "playing";
  s3 = leave(s3, [presence("u1")]);
  const r3 = loop(s3, [], 9);
  check("one connected -> loop stays alive", r3 !== null && r3.state.players.length === 2);

  // LOBBY emptied by leaves -> 0 players -> empty-match grace path (not immediate null).
  let s2 = init().state;
  s2 = join(s2, [presence("u1")]);
  s2 = leave(s2, [presence("u1")]); // lobby leave REMOVES the slot
  eq("lobby leave removed the slot", s2.players.length, 0);
  check("emptied lobby -> alive during grace (tick 3)", loop(s2, [], 3) !== null);
  check("emptied lobby -> reaped after grace", loop(s2, [], context.EMPTY_MATCH_GRACE_TICKS) === null);
}

// --- M. Empty-match grace reaping --------------------------------------------
group("M. Empty match (never joined) reaped only after grace");
{
  const G = context.EMPTY_MATCH_GRACE_TICKS;
  const s = init().state; // 0 players
  check("grace equals 30s at this tick rate", G === 30 * context.TICK_RATE, "G=" + G);
  check("tick 0 -> alive", loop(s, [], 0) !== null);
  check("tick G-1 -> alive (just under grace)", loop(s, [], G - 1) !== null);
  check("tick G -> reaped (grace boundary)", loop(s, [], G) === null);
  check("tick G+1 -> reaped", loop(s, [], G + 1) === null);
}

// --- N. matchSignal -----------------------------------------------------------
group("N. matchSignal returns state unchanged");
{
  let s = init().state;
  s = join(s, [presence("u1")]);
  const before = snap(s);
  const r = HANDLERS.matchSignal(CTX, makeLogger(), NK, makeDispatcher(), 0, s, "force-end");
  check("signal returns object", r !== null && typeof r === "object");
  eq("signal leaves state unchanged", snap(r.state), before);
}

// --- O. matchTerminate --------------------------------------------------------
group("O. matchTerminate returns state and does not throw");
{
  let s = init().state;
  s = join(s, [presence("u1")]);
  s = join(s, [presence("u2")]);
  let threw = false;
  let r = null;
  try { r = HANDLERS.matchTerminate(CTX, makeLogger(), NK, makeDispatcher(), 0, s, 30); }
  catch (e) { threw = true; }
  check("terminate did not throw", !threw);
  check("terminate returned state", r !== null && r.state.players.length === 2);
}

// --- P. rpcCreateMatch --------------------------------------------------------
group("P. rpcCreateMatch");
{
  const okNk = { matchCreate: (name) => { okNk._name = name; return "match-abc-123"; } };
  const out = RPCS["rpcCreateMatch"](CTX, makeLogger(), okNk, "");
  const parsed = JSON.parse(out);
  eq("returns matchId json", parsed.matchId, "match-abc-123");
  eq("created the bomb_realtime_match type", okNk._name, "bomb_realtime_match");

  const badNk = { matchCreate: () => { throw new Error("boom"); } };
  let threw = false, msg = "";
  try { RPCS["rpcCreateMatch"](CTX, makeLogger(), badNk, ""); }
  catch (e) { threw = true; msg = String(e.message || e); }
  check("create failure throws", threw);
  check("failure surfaces a clean error", msg.indexOf("Failed to create match") !== -1);
}

// --- Q. matchLeave for a non-member presence ---------------------------------
group("Q. matchLeave for an unknown presence is a no-op (no crash)");
{
  let s = init().state;
  s = join(s, [presence("u1")]);
  const before = snap(s);
  let threw = false;
  try { s = leave(s, [presence("ghost")]); } catch (e) { threw = true; }
  check("no throw on unknown leaver", !threw);
  eq("members unchanged (ghost ignored)", s.players.map((p) => p.userId), before.players.map((p) => p.userId));
  eq("u1 still connected", playerById(s, "u1").connected, true);
}

// --- R. Broadcast payload is JSON-serialisable & complete --------------------
group("R. Broadcast payload integrity");
{
  let s = init().state;
  const disp = makeDispatcher();
  s = join(s, [presence("u1", "s1", "Alice")], disp);
  const raw = fullStateBroadcasts(disp)[0].data;
  check("broadcast data is a string", typeof raw === "string");
  let parsed = null, threw = false;
  try { parsed = JSON.parse(raw); } catch (e) { threw = true; }
  check("broadcast data parses as JSON", !threw);
  eq("payload type", parsed.type, "matchState");
  check("payload carries bomb/turn/phase fields",
    parsed.state && parsed.state.bomb && "phase" in parsed.state && "turnOrderUserIds" in parsed.state);
}

// =============================================================================
// Feature 1.2 — ready & match start
// =============================================================================

// Drive a `ready` (opcode 13) through matchLoop exactly as Nakama would; returns the
// resulting state (loop stays alive here since players are connected).
function applyReady(state, userId, disp, logger) {
  const r = loop(state, [message(context.OP_READY, presence(userId), { type: "ready" })], 1, disp, logger);
  return r ? r.state : state;
}
function broadcastOpcodes(disp) { return disp.broadcasts.map((b) => b.opcode); }
function turnChangedPayload(disp) {
  const b = disp.broadcasts.find((x) => x.opcode === 3);
  return b ? JSON.parse(b.data) : null;
}

// --- S. ready flag + partial-ready does not start ----------------------------
group("S. ready sets the flag and broadcasts; partial-ready does NOT start");
{
  check("OP_READY constant compiled to 13", context.OP_READY === 13, "got " + context.OP_READY);
  let s = init().state;
  s = join(s, [presence("u1")]);
  s = join(s, [presence("u2")]);
  const disp = makeDispatcher();
  s = applyReady(s, "u1", disp);
  eq("u1 marked ready", playerById(s, "u1").ready, true);
  eq("u2 not yet ready", playerById(s, "u2").ready, false);
  eq("ready broadcasts matchState (opcode 1)", fullStateBroadcasts(disp).length, 1);
  eq("not started yet (still lobby)", s.phase, "lobby");
  eq("no turn assigned yet", s.currentTurnUserId, null);
  eq("no turnChanged broadcast yet", disp.broadcasts.filter((b) => b.opcode === 3).length, 0);
}

// --- T. all-ready (2/3/4) starts: spawn tiles, random turn order -------------
group("T. All-ready (2/3/4) -> playing, spawn tiles, random turn order");
{
  [2, 3, 4].forEach((n) => {
    let s = init().state;
    const ids = [];
    for (let i = 0; i < n; i++) { ids.push("p" + i); s = join(s, [presence("p" + i)]); }
    for (let i = 0; i < n - 1; i++) s = applyReady(s, ids[i]); // ready all but last
    check(n + "p: still lobby before final ready", s.phase === "lobby");

    const disp = makeDispatcher();
    s = applyReady(s, ids[n - 1], disp); // final ready -> start
    check(n + "p: phase playing", s.phase === "playing");
    eq(n + "p: spawn tiles are i*10", s.players.map((p) => p.currentTile), ids.map((_, i) => (i * 10) % 40));

    const order = s.turnOrderUserIds;
    eq(n + "p: turnOrder length", order.length, n);
    check(n + "p: turnOrder is a permutation of players",
      JSON.stringify([...order].sort()) === JSON.stringify([...ids].sort()));
    check(n + "p: no duplicate in turnOrder", new Set(order).size === n);
    check(n + "p: currentTurn is order[0] and a real player",
      s.currentTurnUserId === order[0] && ids.indexOf(s.currentTurnUserId) !== -1);

    const ops = broadcastOpcodes(disp);
    check(n + "p: turnChanged(3) broadcast before matchState(1)",
      ops.indexOf(3) !== -1 && ops.indexOf(1) !== -1 && ops.indexOf(3) < ops.lastIndexOf(1));
    const tc = turnChangedPayload(disp);
    check(n + "p: turnChanged payload matches currentTurn",
      tc && tc.type === "turnChanged" && tc.currentPlayerId === s.currentTurnUserId);
    eq(n + "p: bomb still inactive/empty (deferred to 1.4)", s.bomb,
      { currentHolderUserId: null, counterValue: 0, isActive: false });
  });
}

// --- U. ready authority: non-member + post-start ignored ---------------------
group("U. Authority: ready ignored for non-member and after start");
{
  let s = init().state;
  s = join(s, [presence("u1")]);
  s = join(s, [presence("u2")]);
  const before = snap(s);
  const disp = makeDispatcher();
  const r = loop(s, [message(context.OP_READY, presence("ghost"), { type: "ready" })], 1, disp);
  check("non-member ready: loop alive", r !== null);
  eq("non-member ready: state unchanged", snap(r.state), before);
  eq("non-member ready: no broadcast", disp.broadcasts.length, 0);

  let s2 = init().state;
  s2 = join(s2, [presence("a")]);
  s2 = join(s2, [presence("b")]);
  s2 = applyReady(s2, "a");
  s2 = applyReady(s2, "b"); // -> playing
  check("match is playing", s2.phase === "playing");
  const order0 = JSON.stringify(s2.turnOrderUserIds);
  const turn0 = s2.currentTurnUserId;
  const disp2 = makeDispatcher();
  s2 = applyReady(s2, "a", disp2); // ready again after start
  eq("post-start ready: phase unchanged", s2.phase, "playing");
  eq("post-start ready: turn order unchanged", JSON.stringify(s2.turnOrderUserIds), order0);
  eq("post-start ready: currentTurn unchanged", s2.currentTurnUserId, turn0);
  eq("post-start ready: no broadcast", disp2.broadcasts.length, 0);
}

// --- V. lobby leave removes; leaving the holdout can start -------------------
group("V. Lobby leave removes slot; leaving the holdout can start the match");
{
  let s = init().state;
  ["a", "b", "c"].forEach((u) => { s = join(s, [presence(u)]); });
  s = leave(s, [presence("b")]); // lobby leave -> remove
  eq("lobby leave removed b", s.players.map((p) => p.userId), ["a", "c"]);

  let s2 = init().state;
  ["a", "b", "c"].forEach((u) => { s2 = join(s2, [presence(u)]); });
  s2 = applyReady(s2, "a");
  s2 = applyReady(s2, "b");
  check("not started (c not ready)", s2.phase === "lobby");
  const disp = makeDispatcher();
  s2 = leave(s2, [presence("c")], disp); // removing the holdout completes the ready set
  check("holdout leave started the match", s2.phase === "playing");
  eq("started with the 2 remaining", s2.players.map((p) => p.userId).sort(), ["a", "b"]);
  const ops = broadcastOpcodes(disp);
  check("start-on-leave: turnChanged before matchState",
    ops.indexOf(3) !== -1 && ops.indexOf(3) < ops.lastIndexOf(1));
}

// --- W. turn-order randomization (statistical) -------------------------------
group("W. Turn order randomization across many starts");
{
  const firsts = {};
  const RUNS = 300;
  let permutationOk = true;
  for (let k = 0; k < RUNS; k++) {
    let s = init().state;
    ["a", "b", "c", "d"].forEach((u) => { s = join(s, [presence(u)]); });
    ["a", "b", "c"].forEach((u) => { s = applyReady(s, u); });
    s = applyReady(s, "d"); // start
    firsts[s.currentTurnUserId] = (firsts[s.currentTurnUserId] || 0) + 1;
    if (new Set(s.turnOrderUserIds).size !== 4) permutationOk = false;
  }
  check("every run produced a 4-player permutation", permutationOk);
  check("all 4 seats observed as first player over " + RUNS + " runs",
    Object.keys(firsts).length === 4, JSON.stringify(firsts));
}

// --- X. Edge cases & robustness (1.2 hardening) ------------------------------
group("X. Edge cases: solo, idempotent re-ready, batch, late joiner, error-safety");
{
  // Solo ready -> no start (quorum is MIN_PLAYERS_TO_START).
  {
    let s = init().state;
    s = join(s, [presence("solo")]);
    const disp = makeDispatcher();
    s = applyReady(s, "solo", disp);
    check("solo ready does not start (quorum)", s.phase === "lobby");
    eq("solo player marked ready", playerById(s, "solo").ready, true);
    eq("solo ready broadcasts once", fullStateBroadcasts(disp).length, 1);
  }

  // Re-ready is idempotent: no second broadcast, no phase flip.
  {
    let s = init().state;
    s = join(s, [presence("a")]);
    s = join(s, [presence("b")]);
    const disp = makeDispatcher();
    s = applyReady(s, "a", disp);
    const after1 = disp.broadcasts.length;
    s = applyReady(s, "a", disp); // same player readies again
    eq("re-ready emits no extra broadcast", disp.broadcasts.length, after1);
    eq("re-ready leaves phase lobby", s.phase, "lobby");
  }

  // Two readies in a SINGLE matchLoop batch -> starts within that tick.
  {
    let s = init().state;
    s = join(s, [presence("a")]);
    s = join(s, [presence("b")]);
    const disp = makeDispatcher();
    const r = loop(s, [
      message(context.OP_READY, presence("a"), { type: "ready" }),
      message(context.OP_READY, presence("b"), { type: "ready" }),
    ], 1, disp);
    s = r.state;
    check("batch of readies starts the match", s.phase === "playing");
    const ops = broadcastOpcodes(disp);
    check("batch start: turnChanged(3) before final matchState(1)",
      ops.indexOf(3) !== -1 && ops.indexOf(3) < ops.lastIndexOf(1));
  }

  // A late joiner (ready=false) holds the start gate until they ready.
  {
    let s = init().state;
    s = join(s, [presence("a")]);
    s = applyReady(s, "a");        // solo ready -> no start
    s = join(s, [presence("b")]);  // 2 players now, b not ready
    check("late joiner holds the gate (still lobby)", s.phase === "lobby");
    eq("late joiner defaults to not-ready", playerById(s, "b").ready, false);
    s = applyReady(s, "b");        // all ready -> start
    check("starts once the late joiner readies", s.phase === "playing");
  }

  // matchLoop must never throw out, even if a broadcast fails mid-handler.
  {
    let s = init().state;
    s = join(s, [presence("a")]);
    s = join(s, [presence("b")]);
    const throwingDisp = {
      broadcasts: [], kicked: [],
      broadcastMessage: () => { throw new Error("broadcast boom"); },
      broadcastMessageDeferred: () => {},
      matchKick: () => {},
      matchLabelUpdate: () => {},
    };
    let threw = false; let r = null;
    try {
      r = HANDLERS.matchLoop(CTX, makeLogger(), NK, throwingDisp, 1, s,
        [message(context.OP_READY, presence("a"), { type: "ready" })]);
    } catch (e) { threw = true; }
    check("matchLoop swallows a broadcast error (no throw)", !threw && r !== null);
    check("mutation applied before the failed broadcast (a.ready)", !!r && playerById(r.state, "a").ready === true);
  }
}

// --- Y. Multi-match isolation (no shared module state) -----------------------
group("Y. Two independent matches do not bleed into each other");
{
  let a = init().state;
  let b = init().state;
  a = join(a, [presence("a1")]); a = join(a, [presence("a2")]);
  b = join(b, [presence("b1")]); b = join(b, [presence("b2")]); b = join(b, [presence("b3")]);

  a = applyReady(a, "a1"); a = applyReady(a, "a2"); // start match A only
  check("A started", a.phase === "playing");
  check("B still lobby (unaffected by A's start)", b.phase === "lobby");
  eq("A keeps its own 2 players", a.players.map((p) => p.userId), ["a1", "a2"]);
  eq("B keeps its own 3 players", b.players.map((p) => p.userId), ["b1", "b2", "b3"]);

  b = leave(b, [presence("b2")]); // lobby leave in B
  eq("B roster updates", b.players.map((p) => p.userId), ["b1", "b3"]);
  eq("A roster untouched by B's leave", a.players.map((p) => p.userId), ["a1", "a2"]);
  check("turn order is per-match", a.turnOrderUserIds.length === 2 && b.turnOrderUserIds.length === 0);
  check("phase is per-match", a.phase === "playing" && b.phase === "lobby");
}

// --- Z. Lobby churn then start -> spawn tiles follow current seat order -------
group("Z. Lobby churn then start: spawn tiles follow current seat order");
{
  let s = init().state;
  ["a", "b", "c"].forEach((u) => { s = join(s, [presence(u)]); });
  s = leave(s, [presence("b")]); // lobby remove -> [a, c]
  s = join(s, [presence("d")]);   // -> [a, c, d]
  eq("seat order after churn", s.players.map((p) => p.userId), ["a", "c", "d"]);
  ["a", "c", "d"].forEach((u) => { s = applyReady(s, u); });
  check("started", s.phase === "playing");
  eq("spawn tiles by current seat index", s.players.map((p) => p.currentTile), [0, 10, 20]);
  eq("a@0", playerById(s, "a").currentTile, 0);
  eq("c@10", playerById(s, "c").currentTile, 10);
  eq("d@20", playerById(s, "d").currentTile, 20);
}

// --- Z2. Reconnect in playing preserves the ready flag -----------------------
group("Z2. Reconnect in PLAYING preserves the ready flag");
{
  let s = init().state;
  s = join(s, [presence("u1")]); s = join(s, [presence("u2")]);
  s = applyReady(s, "u1"); s = applyReady(s, "u2"); // -> playing, both ready
  check("playing", s.phase === "playing");
  eq("u1 ready before drop", playerById(s, "u1").ready, true);
  s = leave(s, [presence("u1")]); // playing -> retain, connected=false
  eq("u1 retained disconnected", playerById(s, "u1").connected, false);
  eq("u1 ready preserved while disconnected", playerById(s, "u1").ready, true);
  const aRe = attempt(s, presence("u1", "u1-new"));
  eq("reconnect accepted", aRe.accept, true);
  s = join(s, [presence("u1", "u1-new")]);
  eq("u1 reconnected", playerById(s, "u1").connected, true);
  eq("u1 ready still true after reconnect", playerById(s, "u1").ready, true);
  eq("u1 sessionId updated", playerById(s, "u1").sessionId, "u1-new");
}

// =============================================================================
// Summary
// =============================================================================
console.log("\n" + "=".repeat(60));
console.log("Bundle: " + bundlePath);
console.log("RESULT: " + PASS + " passed, " + FAIL + " failed, " + (PASS + FAIL) + " total");
if (FAIL > 0) {
  console.log("\nFAILURES:");
  FAILURES.forEach((f) => console.log("  - " + f));
  process.exit(1);
}
console.log("ALL SCENARIOS PASSED");
process.exit(0);
