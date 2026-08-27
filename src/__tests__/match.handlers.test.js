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
  const labelUpdates = [];
  return {
    broadcasts,
    kicked,
    labelUpdates,
    broadcastMessage: (opcode, data) => broadcasts.push({ opcode, data }),
    broadcastMessageDeferred: (opcode, data) => broadcasts.push({ opcode, data, deferred: true }),
    matchKick: (presences) => presences.forEach((p) => kicked.push(p.userId)),
    matchLabelUpdate: (label) => labelUpdates.push(label),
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
// Mirrors strToAB above so tests can decode payloads exactly like the real Nakama
// runtime's nk.binaryToString — needed as of Feature 2.2 (handleUseCard is the first
// handler to decode message.data via JSON.parse(nk.binaryToString(...))).
function abToStr(buf) {
  const view = new Uint8Array(buf);
  let s = "";
  for (let i = 0; i < view.length; i++) s += String.fromCharCode(view[i]);
  return s;
}
const NK = { binaryToString: abToStr };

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
  check("rpcFindOrCreateMatch registered", typeof RPCS["rpcFindOrCreateMatch"] === "function");

  const res = init();
  eq("matchInit tickRate", res.tickRate, 5);
  eq("tick rate constant is 5", context.TICK_RATE, 5);
  eq("matchInit label", res.label, "lobby");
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

// --- K. matchLoop ignores still-unhandled opcodes (authority) ----------------
// As of 1.3, opcode 10 (rollDice) is a handled route (see EE–KK). As of 2.2, opcode 11
// (useCard) is also handled (see the Feature 2.2 authority group) — it silently rejects
// this lobby-phase message via handleUseCard's own phase check, not via this default
// branch, so it no longer belongs in this "unhandled -> warn" list. The remaining
// inbound opcodes are still unhandled: 12 (endTurn, reserved) and any garbage opcode.
// Each must warn and cause no state change / no broadcast.
group("K. matchLoop: still-unhandled opcodes cause NO state change (authority)");
{
  let s = init().state;
  s = join(s, [presence("u1")]);
  s = join(s, [presence("u2")]);
  const before = snap(s);
  const disp = makeDispatcher();
  const logger = makeLogger();
  const msgs = [
    message(12, presence("u1"), { type: "endTurn" }),
    message(99, presence("u2"), { type: "garbage" }),
  ];
  const r = loop(s, msgs, 7, disp, logger);
  check("loop returns object (match alive)", r !== null);
  eq("state identical after unhandled opcodes", snap(r.state), before);
  eq("no broadcasts for unhandled opcodes", disp.broadcasts.length, 0);
  eq("each unhandled message logged at warn", logger.logs.filter((l) => l.level === "warn").length, 2);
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
  eq("no label update yet (still lobby)", disp.labelUpdates, []);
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
    eq(n + "p: label updated to playing on start", disp.labelUpdates, ["playing"]);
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
// Feature 1.3 — dice roll & movement
// =============================================================================

// Build a started (phase "playing") match with the given seat ids, all readied.
function startedMatch(ids) {
  let s = init().state;
  ids.forEach((u) => { s = join(s, [presence(u)]); });
  ids.forEach((u) => { s = applyReady(s, u); });
  return s;
}
function rollMsg(userId, payload) {
  return message(context.OP_ROLL_DICE, presence(userId), payload || { type: "rollDice" });
}
function applyRoll(state, userId, disp, logger, payload) {
  const r = loop(state, [rollMsg(userId, payload)], 1, disp, logger);
  return r ? r.state : state;
}
function diceResultPayload(disp) {
  const b = disp.broadcasts.find((x) => x.opcode === 4);
  return b ? JSON.parse(b.data) : null;
}
function otherPlayer(state, userId) {
  return state.turnOrderUserIds.find((u) => u !== userId);
}

// --- AA. Pure movement helper ------------------------------------------------
group("AA. computeDestination wraps clockwise at BOARD_SIZE");
{
  eq("0 + 5 -> 5", context.computeDestination(0, 5), 5);
  eq("38 + 4 -> 2 (wrap)", context.computeDestination(38, 4), 2);
  eq("39 + 1 -> 0 (wrap to start)", context.computeDestination(39, 1), 0);
  eq("35 + 6 -> 1 (wrap)", context.computeDestination(35, 6), 1);
  eq("34 + 6 -> 0 (lands exactly on 0)", context.computeDestination(34, 6), 0);
  eq("0 + 6 -> 6", context.computeDestination(0, 6), 6);
  eq("BOARD_SIZE compiled to 40", context.BOARD_SIZE, 40);
}

// --- BB. Pure turn rotation --------------------------------------------------
// Updated for 1.6: nextTurnUserId now takes the state (it must read isAlive) and skips
// eliminated players; the order itself is never mutated.
// Updated for 1.8: eligibility also requires connected, and a frozen-but-otherwise-
// eligible candidate has its turn CONSUMED (isFrozen cleared in place) as it is skipped.
group("BB. nextTurnUserId: next eligible in order, wraps, skips dead/disconnected, consumes frozen, null when none");
{
  // Minimal states: nextTurnUserId reads turnOrderUserIds + players[].userId/isAlive/
  // connected/isFrozen. connected defaults true, isFrozen defaults false unless listed.
  const st = (order, dead, disconnected, frozen) => ({
    turnOrderUserIds: order,
    players: order.map((u) => ({
      userId: u,
      isAlive: !(dead || []).includes(u),
      connected: !(disconnected || []).includes(u),
      isFrozen: (frozen || []).includes(u),
    })),
  });

  // --- Pre-existing dead/wrap coverage, now against connected:true/isFrozen:false state ---
  eq("[a,b,c] a -> b", context.nextTurnUserId(st(["a", "b", "c"]), "a"), "b");
  eq("[a,b,c] b -> c", context.nextTurnUserId(st(["a", "b", "c"]), "b"), "c");
  eq("[a,b,c] c -> a (wrap)", context.nextTurnUserId(st(["a", "b", "c"]), "c"), "a");
  eq("[a,b] a -> b", context.nextTurnUserId(st(["a", "b"]), "a"), "b");
  eq("[a,b] b -> a (wrap)", context.nextTurnUserId(st(["a", "b"]), "b"), "a");
  eq("absent user -> null", context.nextTurnUserId(st(["a", "b"]), "zzz"), null);
  eq("[a,b†,c] a -> c (skips dead b)", context.nextTurnUserId(st(["a", "b", "c"], ["b"]), "a"), "c");
  eq("[a,b†,c] c -> a (wraps over dead b)", context.nextTurnUserId(st(["a", "b", "c"], ["b"]), "c"), "a");
  eq("[a,b†,c†] a -> a (sole survivor gets their own turn back)",
    context.nextTurnUserId(st(["a", "b", "c"], ["b", "c"]), "a"), "a");
  eq("[a†,b] a -> b (a dead current player still finds a successor)",
    context.nextTurnUserId(st(["a", "b"], ["a"]), "a"), "b");
  eq("[a†,b†] nobody alive -> null", context.nextTurnUserId(st(["a", "b"], ["a", "b"]), "a"), null);

  // --- 1.8: disconnected skip (no mutation) ---
  {
    const s = st(["a", "b", "c"], [], ["b"]);
    eq("[a,b(discon),c] a -> c (skips disconnected b)", context.nextTurnUserId(s, "a"), "c");
    eq("disconnected b left untouched", s.players[1].connected, false);
  }
  eq("[a,b(discon)†,c] nobody eligible but a wraps back to self",
    context.nextTurnUserId(st(["a", "b"], [], ["b"]), "a"), "a");
  eq("[a†,b(discon)] all ineligible -> null", context.nextTurnUserId(st(["a", "b"], ["a"], ["b"]), "a"), null);

  // --- 1.8: frozen consumption — cleared in place, scan continues past them ---
  {
    const s = st(["a", "b", "c"], [], [], ["b"]);
    eq("[a,b(frozen),c] a -> c (b's turn consumed, not returned)", context.nextTurnUserId(s, "a"), "c");
    eq("consumed b has isFrozen cleared", s.players[1].isFrozen, false);
  }
  {
    // Both b and c frozen: scan consumes both in this same lap and wraps back to a.
    const s = st(["a", "b", "c"], [], [], ["b", "c"]);
    eq("[a,b(frozen),c(frozen)] a -> a (wraps after consuming both)", context.nextTurnUserId(s, "a"), "a");
    eq("b unfrozen after being consumed", s.players[1].isFrozen, false);
    eq("c unfrozen after being consumed", s.players[2].isFrozen, false);
  }

  // --- 1.8: frozen + disconnected combos ---
  {
    // b is frozen AND disconnected: skip is via the disconnected branch, no consumption.
    const s = st(["a", "b", "c"], [], ["b"], ["b"]);
    eq("[a,b(frozen+discon),c] a -> c", context.nextTurnUserId(s, "a"), "c");
    eq("disconnected+frozen b: flag untouched (never reached the frozen branch)", s.players[1].isFrozen, true);
  }
  {
    // c dead, b frozen: consume b, then skip dead c, wrap to a.
    const s = st(["a", "b", "c"], ["c"], [], ["b"]);
    eq("[a,b(frozen),c†] a -> a (consumes b, skips dead c, wraps)", context.nextTurnUserId(s, "a"), "a");
    eq("b unfrozen", s.players[1].isFrozen, false);
  }
}

// --- CC. rollDie range (statistical) ----------------------------------------
group("CC. rollDie: integer in [1,6], all six faces observed");
{
  const seen = {};
  let allInRange = true, allInt = true;
  const N = 3000;
  for (let i = 0; i < N; i++) {
    const v = context.rollDie();
    if (v < 1 || v > 6) allInRange = false;
    if (v !== Math.floor(v)) allInt = false;
    seen[v] = (seen[v] || 0) + 1;
  }
  check("all rolls within [1,6] over " + N + " samples", allInRange);
  check("all rolls are integers", allInt);
  check("all six faces observed", [1, 2, 3, 4, 5, 6].every((f) => seen[f] > 0), JSON.stringify(seen));
}

// --- DD. rollDice happy path -------------------------------------------------
group("DD. rollDice: moves roller, advances turn, broadcasts 4 -> 1 -> 3 -> 1");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId;
  const other = otherPlayer(s, roller);
  const rollerStart = playerById(s, roller).currentTile;
  const otherStart = playerById(s, other).currentTile;
  const disp = makeDispatcher();
  s = applyRoll(s, roller, disp);

  const dr = diceResultPayload(disp);
  check("diceResult (opcode 4) present", dr !== null);
  eq("diceResult type", dr && dr.type, "diceResult");
  eq("diceResult playerId is the roller", dr && dr.playerId, roller);
  check("dice value in [1,6]", dr && dr.value >= 1 && dr.value <= 6, "got " + (dr && dr.value));
  eq("broadcast sequence is 4,1,3,1", broadcastOpcodes(disp), [4, 1, 3, 1]);
  eq("roller moved by the rolled value",
    playerById(s, roller).currentTile, context.computeDestination(rollerStart, dr.value));
  eq("the other player did NOT move", playerById(s, other).currentTile, otherStart);
  eq("turn advanced to the other player", s.currentTurnUserId, other);
  eq("turnChanged payload matches new current", (turnChangedPayload(disp) || {}).currentPlayerId, other);
  // Feature 1.4: a rolled 6 arms the bomb to the roller; any other value leaves it inert.
  if (dr.value === 6) {
    eq("rolled 6 -> bomb armed to roller", s.bomb.currentHolderUserId, roller);
    eq("rolled 6 -> bomb active", s.bomb.isActive, true);
    check("rolled 6 -> counter in [60,120]", s.bomb.counterValue >= 60 && s.bomb.counterValue <= 120, "counter=" + s.bomb.counterValue);
    eq("rolled 6 -> roller hasBomb", playerById(s, roller).hasBomb, true);
  } else {
    eq("non-6 -> bomb still inert", s.bomb, { currentHolderUserId: null, counterValue: 0, isActive: false });
  }
  const wire = lastBroadcastState(disp);
  eq("final matchState shows roller's new tile", playerById(wire, roller).currentTile, playerById(s, roller).currentTile);
  eq("final matchState shows the advanced turn", wire.currentTurnUserId, other);
}

// --- EE. Authority: not your turn -------------------------------------------
group("EE. Authority: a non-turn player's rollDice is rejected (no change, no broadcast)");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId;
  const other = otherPlayer(s, roller);
  const before = snap(s);
  const disp = makeDispatcher();
  const r = loop(s, [rollMsg(other)], 1, disp);
  check("loop stays alive", r !== null);
  eq("state identical after non-turn roll", snap(r.state), before);
  eq("no broadcasts on rejection", disp.broadcasts.length, 0);
}

// --- FF. Authority: wrong phase ---------------------------------------------
group("FF. Authority: rollDice ignored outside the playing phase");
{
  let s = init().state;
  s = join(s, [presence("u1")]);
  s = join(s, [presence("u2")]); // still lobby
  const beforeLobby = snap(s);
  const disp = makeDispatcher();
  const r = loop(s, [rollMsg("u1")], 1, disp);
  eq("lobby: state unchanged", snap(r.state), beforeLobby);
  eq("lobby: no broadcasts", disp.broadcasts.length, 0);

  let s2 = startedMatch(["u1", "u2"]);
  s2.phase = "ended";
  const before2 = snap(s2);
  const disp2 = makeDispatcher();
  const r2 = loop(s2, [rollMsg(s2.currentTurnUserId)], 1, disp2);
  eq("ended: state unchanged", snap(r2.state), before2);
  eq("ended: no broadcasts", disp2.broadcasts.length, 0);
}

// --- GG. Authority: eliminated sender ---------------------------------------
group("GG. Authority: an eliminated current player cannot roll");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId;
  playerById(s, roller).isAlive = false; // force-eliminate (nothing does this in 1.3)
  const before = snap(s);
  const disp = makeDispatcher();
  const r = loop(s, [rollMsg(roller)], 1, disp);
  eq("dead roller: state unchanged", snap(r.state), before);
  eq("dead roller: no broadcasts", disp.broadcasts.length, 0);
}

// --- HH. Authority: client-supplied dice value ignored -----------------------
group("HH. Authority: a client-sent dice value is ignored (server RNG only)");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId;
  const start = playerById(s, roller).currentTile;
  const disp = makeDispatcher();
  // Malicious payload attempts to force a huge / negative / crafted move.
  s = applyRoll(s, roller, disp, undefined, { type: "rollDice", value: 999, roll: -5, steps: 40 });
  const dr = diceResultPayload(disp);
  check("server value still in [1,6]", dr && dr.value >= 1 && dr.value <= 6, "got " + (dr && dr.value));
  eq("moved by the server value, not the client's 999",
    playerById(s, roller).currentTile, context.computeDestination(start, dr.value));
}

// --- II. Double roll in a single turn ---------------------------------------
group("II. Double roll: the second roll is rejected because the turn already advanced");
{
  // Two rolls from the same player in ONE matchLoop batch.
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId;
  const other = otherPlayer(s, roller);
  const start = playerById(s, roller).currentTile;
  const disp = makeDispatcher();
  s = loop(s, [rollMsg(roller), rollMsg(roller)], 1, disp).state;
  eq("exactly one diceResult despite two roll messages",
    disp.broadcasts.filter((b) => b.opcode === 4).length, 1);
  const dr = diceResultPayload(disp);
  eq("roller moved exactly once", playerById(s, roller).currentTile, context.computeDestination(start, dr.value));
  eq("turn advanced exactly once (now the other player)", s.currentTurnUserId, other);

  // Same guarantee across separate ticks.
  let s2 = startedMatch(["a", "b"]);
  const roller2 = s2.currentTurnUserId;
  s2 = applyRoll(s2, roller2, makeDispatcher()); // first roll -> advances the turn
  const afterFirst = snap(s2);
  const disp3 = makeDispatcher();
  s2 = applyRoll(s2, roller2, disp3); // same player rolls again next tick -> not their turn
  eq("second-tick reroll: no diceResult", disp3.broadcasts.filter((b) => b.opcode === 4).length, 0);
  eq("second-tick reroll: state unchanged from after first roll", snap(s2), afterFirst);
}

// --- JJ. Full-round rotation (3 players) ------------------------------------
group("JJ. Turn rotation cycles through turnOrder and wraps (3 players)");
{
  let s = startedMatch(["u1", "u2", "u3"]);
  const order = s.turnOrderUserIds.slice();
  eq("starts on order[0]", s.currentTurnUserId, order[0]);
  s = applyRoll(s, order[0], makeDispatcher());
  eq("order[0] rolls -> order[1]", s.currentTurnUserId, order[1]);
  s = applyRoll(s, order[1], makeDispatcher());
  eq("order[1] rolls -> order[2]", s.currentTurnUserId, order[2]);
  s = applyRoll(s, order[2], makeDispatcher());
  eq("order[2] rolls -> wraps to order[0]", s.currentTurnUserId, order[0]);
  check("all players still alive & connected", s.players.every((p) => p.isAlive && p.connected));
  // Feature 1.5: any of the three rolls could be a 6 that arms the bomb, and later rolls in the
  // round then decrement it — possibly below the 60 arming floor, down toward 0. So the counter
  // is only bounded to [0,120] here. JJ's focus is turn rotation; the dedicated 1.4/1.5 groups
  // (PP–onward) rigorously verify arming and decrement.
  check("counter stays within [0,120] across the round (armed then possibly decremented)",
    s.bomb.counterValue >= 0 && s.bomb.counterValue <= 120,
    "counter=" + s.bomb.counterValue);
}

// --- KK. Handler-level wrapping past tile 39 ---------------------------------
group("KK. rollDice movement wraps past tile 39 through the handler");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId;
  playerById(s, roller).currentTile = 39; // any 1..6 roll wraps past 0
  const disp = makeDispatcher();
  s = applyRoll(s, roller, disp);
  const dr = diceResultPayload(disp);
  eq("wrapped tile == value - 1", playerById(s, roller).currentTile, dr.value - 1);
  check("wrapped below the starting tile 39", playerById(s, roller).currentTile < 39);
}

// --- LL. Robustness: broadcast failure still leaves a fully-advanced state ----
group("LL. Robustness: a broadcast failure still commits the move AND the turn advance");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId;
  const other = otherPlayer(s, roller);
  const start = playerById(s, roller).currentTile;
  // A dispatcher that throws on the very first broadcast (the diceResult).
  const throwingDisp = {
    broadcasts: [], kicked: [],
    broadcastMessage: () => { throw new Error("broadcast boom"); },
    broadcastMessageDeferred: () => {},
    matchKick: () => {},
    matchLabelUpdate: () => {},
  };
  let threw = false, r = null;
  try { r = HANDLERS.matchLoop(CTX, makeLogger(), NK, throwingDisp, 1, s, [rollMsg(roller)]); }
  catch (e) { threw = true; }
  check("matchLoop swallows the broadcast error (no throw)", !threw && r !== null);
  const st = r.state;
  check("roller still moved despite the broadcast failure", playerById(st, roller).currentTile !== start);
  eq("turn still advanced despite the broadcast failure", st.currentTurnUserId, other);

  // The crux: the roller can NOT move again on the next tick (no double move).
  const rollerTile = playerById(st, roller).currentTile;
  const disp2 = makeDispatcher();
  const st2 = loop(st, [rollMsg(roller)], 2, disp2).state;
  eq("roller cannot move again after the failed-broadcast turn", playerById(st2, roller).currentTile, rollerTile);
  eq("no diceResult on the rejected re-roll", disp2.broadcasts.filter((b) => b.opcode === 4).length, 0);
}

// --- MM. Authority: a non-participant (ghost) roll is ignored -----------------
group("MM. Authority: a non-participant (ghost) rollDice is ignored");
{
  let s = startedMatch(["u1", "u2"]);
  const before = snap(s);
  const disp = makeDispatcher();
  const r = loop(s, [rollMsg("ghost-xyz")], 1, disp);
  eq("ghost roll: state unchanged", snap(r.state), before);
  eq("ghost roll: no broadcasts", disp.broadcasts.length, 0);
}

// --- NN. Robustness: a roller missing from turnOrder still moves; turn guarded -
group("NN. Robustness: roller absent from a corrupt turnOrder still moves; turn left unchanged");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId;
  const start = playerById(s, roller).currentTile;
  s.turnOrderUserIds = []; // corrupt/empty order (cannot happen in a normal start)
  const disp = makeDispatcher();
  const logger = makeLogger();
  s = loop(s, [rollMsg(roller)], 1, disp, logger).state;
  eq("roller still moved", playerById(s, roller).currentTile, context.computeDestination(start, diceResultPayload(disp).value));
  eq("turn left unchanged (still the roller)", s.currentTurnUserId, roller);
  eq("broadcasts are 4,1 only (no turnChanged)", broadcastOpcodes(disp), [4, 1]);
  check("a warning was logged for the corrupt order", logger.logs.some((l) => l.level === "warn"));
}

// --- OO. Same-tick ordering: each roll validates against the LIVE turn --------
group("OO. Same-tick ordering: sequential rolls each validate against the live turn");
{
  // [A(current), B] in one batch -> both execute; turn wraps back to A (2 players).
  let s = startedMatch(["u1", "u2"]);
  const a = s.currentTurnUserId;
  const b = otherPlayer(s, a);
  const aStart = playerById(s, a).currentTile;
  const bStart = playerById(s, b).currentTile;
  const disp = makeDispatcher();
  s = loop(s, [rollMsg(a), rollMsg(b)], 1, disp).state;
  eq("two diceResults (both rolls executed in order)", disp.broadcasts.filter((x) => x.opcode === 4).length, 2);
  check("A moved", playerById(s, a).currentTile !== aStart);
  check("B moved", playerById(s, b).currentTile !== bStart);
  eq("turn wrapped back to A", s.currentTurnUserId, a);

  // [B, A(current)] in one batch -> B rejected (not its turn yet), then A executes.
  let s2 = startedMatch(["p", "q"]);
  const cur = s2.currentTurnUserId;
  const nonCur = otherPlayer(s2, cur);
  const nonCurStart = playerById(s2, nonCur).currentTile;
  const disp2 = makeDispatcher();
  s2 = loop(s2, [rollMsg(nonCur), rollMsg(cur)], 1, disp2).state;
  eq("only one diceResult (the out-of-turn roll was ignored)", disp2.broadcasts.filter((x) => x.opcode === 4).length, 1);
  eq("the out-of-turn player did not move", playerById(s2, nonCur).currentTile, nonCurStart);
  eq("turn advanced to the (previously non-current) player", s2.currentTurnUserId, nonCur);
}

// =============================================================================
// Feature 1.4 — bomb initialization (first 6 arms the bomb)
// =============================================================================

// --- PP. rollBombCounter range (statistical) --------------------------------
group("PP. rollBombCounter: integer in [60,120], endpoints reachable");
{
  eq("BOMB_COUNTER_MIN compiled to 60", context.BOMB_COUNTER_MIN, 60);
  eq("BOMB_COUNTER_MAX compiled to 120", context.BOMB_COUNTER_MAX, 120);
  eq("BOMB_ARM_ROLL compiled to 6", context.BOMB_ARM_ROLL, 6);
  const seen = {};
  let allInRange = true, allInt = true;
  const N = 20000;
  for (let i = 0; i < N; i++) {
    const v = context.rollBombCounter();
    if (v < 60 || v > 120) allInRange = false;
    if (v !== Math.floor(v)) allInt = false;
    seen[v] = (seen[v] || 0) + 1;
  }
  check("all counters within [60,120] over " + N + " samples", allInRange);
  check("all counters are integers", allInt);
  check("min endpoint 60 observed", seen[60] > 0);
  check("max endpoint 120 observed", seen[120] > 0);
  check("a mid value (90) observed", seen[90] > 0);
}

// --- QQ. armBomb mutation (deterministic) -----------------------------------
group("QQ. armBomb sets holder + bomb fields exactly, given an explicit counter");
{
  let s = startedMatch(["u1", "u2"]);
  context.armBomb(s, "u2", 87); // explicit counter -> exact assertion (RNG lives in rollBombCounter)
  eq("holder set to u2", s.bomb.currentHolderUserId, "u2");
  eq("counter set exactly", s.bomb.counterValue, 87);
  eq("bomb active", s.bomb.isActive, true);
  eq("u2 hasBomb true", playerById(s, "u2").hasBomb, true);
  eq("u1 hasBomb still false", playerById(s, "u1").hasBomb, false);
  eq("exactly one holder flagged", s.players.filter((p) => p.hasBomb).length, 1);

  // Defensive: arming an unknown holder is a no-op (no throw, no mutation).
  let s2 = startedMatch(["a", "b"]);
  const before = snap(s2);
  let threw = false;
  try { context.armBomb(s2, "ghost", 100); } catch (e) { threw = true; }
  check("armBomb on unknown holder does not throw", !threw);
  eq("armBomb on unknown holder leaves state unchanged", snap(s2), before);
}

// --- RR. Full bomb lifecycle through the real handler (property test) ---------
// Updated for 1.6: the run no longer stops at "saw a post-arm 6" — it tracks the armed
// counter roll by roll until the detonation, then verifies the explosion resolved exactly.
group("RR. First 6 arms; counter falls per roll; the run ends in a correct detonation");
{
  let s = startedMatch(["u1", "u2"]);
  check("bomb starts inert", !s.bomb.isActive && s.bomb.currentHolderUserId === null && s.bomb.counterValue === 0);
  check("no player holds a bomb at start", s.players.every((p) => p.hasBomb === false));

  const N = 400; // P(no 6 in 400 rolls) ~ 1e-32; once armed, <=120 further rolls must detonate
  let armedAtRoll = -1, armedHolder = null, armedCounter = -1;
  let expectedCounter = -1;
  let exploded = false;
  let invariantOk = true;
  let explosionOk = true;

  for (let k = 0; k < N && !exploded; k++) {
    const roller = s.currentTurnUserId;
    const wasActive = s.bomb.isActive;
    const moverStart = playerById(s, roller).currentTile;
    const disp = makeDispatcher();
    s = applyRoll(s, roller, disp);
    const dr = diceResultPayload(disp);

    if (!wasActive) {
      if (dr.value === 6) {
        // The arming roll — sets a fresh counter and does NOT decrement it.
        armedAtRoll = k;
        armedHolder = roller;
        armedCounter = s.bomb.counterValue;
        expectedCounter = armedCounter;
        if (s.bomb.currentHolderUserId !== roller) invariantOk = false;
        if (s.bomb.isActive !== true) invariantOk = false;
        if (!(armedCounter >= 60 && armedCounter <= 120)) invariantOk = false;
        if (playerById(s, roller).hasBomb !== true) invariantOk = false;
        if (s.players.filter((p) => p.hasBomb).length !== 1) invariantOk = false;
      } else {
        // Still pre-bomb: must remain fully inert.
        if (s.bomb.isActive || s.bomb.currentHolderUserId !== null || s.bomb.counterValue !== 0) invariantOk = false;
        if (s.players.some((p) => p.hasBomb)) invariantOk = false;
      }
    } else if (expectedCounter > dr.value) {
      // Ordinary decrementing roll: full distance walked, counter falls by the value. The
      // HOLDER may legitimately change here (Feature 1.7: the mover's path can cross the
      // current holder's tile) — exact transfer correctness is covered exhaustively by the
      // deterministic III-OOO groups, so this property run only checks what must ALWAYS
      // hold regardless of who's currently holding it: exactly one consistent holder, and
      // the counter/movement math is unaffected by whether a transfer happened this step.
      expectedCounter -= dr.value;
      const holderNow = s.bomb.currentHolderUserId;
      if (s.bomb.counterValue !== expectedCounter) invariantOk = false;
      if (s.players.filter((p) => p.hasBomb).length !== 1) invariantOk = false;
      if (holderNow === null || playerById(s, holderNow).hasBomb !== true) invariantOk = false;
      if (playerById(s, roller).currentTile !== context.computeDestination(moverStart, dr.value)) invariantOk = false;
    } else {
      // expectedCounter <= value: this roll detonates on step `expectedCounter` (1.6).
      // preHolder (captured before this roll) is NOT a safe predictor of who's eliminated:
      // Feature 1.7 means THIS SAME roll's own steps can transfer the bomb on an earlier
      // step, before the fatal one, so the true final holder can differ from preHolder.
      // Exact transfer semantics are covered exhaustively by the deterministic III-OOO
      // groups; this property run instead checks SELF-CONSISTENCY — the broadcast payload
      // must accurately describe the resulting state, whoever actually ended up holding it.
      exploded = true;
      const stepsWalked = expectedCounter;
      const boom = disp.broadcasts.find((b) => b.opcode === 2);
      const payload = boom ? JSON.parse(boom.data) : null;
      if (!payload || payload.type !== "bombExploded") explosionOk = false;
      if (payload && payload.eliminatedPlayerIds.length === 0) explosionOk = false;
      if (payload) {
        for (let e = 0; e < payload.eliminatedPlayerIds.length; e++) {
          const p = playerById(s, payload.eliminatedPlayerIds[e]);
          if (!p || p.isAlive !== false || p.currentTile !== payload.explosionTile) explosionOk = false;
        }
      }
      if (s.bomb.isActive !== false || s.bomb.currentHolderUserId !== null || s.bomb.counterValue !== 0) explosionOk = false;
      if (s.players.some((p) => p.hasBomb)) explosionOk = false;
      // The mover's own tile is unaffected by any transfer (transfers never move anyone),
      // so this stays independently predictable regardless of what happened to the bomb.
      if (playerById(s, roller).currentTile !== context.computeDestination(moverStart, stepsWalked)) explosionOk = false;
    }
  }

  check("bomb was armed within " + N + " rolls", armedAtRoll >= 0);
  check("the run ended in a detonation", exploded);
  check("every arming / decrement / no-re-arm invariant held on every roll", invariantOk);
  check("the detonation resolved exactly (payload, halt, elimination, deactivation)", explosionOk);
  check("armed counter was in [60,120]", armedCounter >= 60 && armedCounter <= 120, "counter=" + armedCounter);
}

// --- SS. Guard: no re-arm while active; the run ends in a detonation -----------
// Updated for 1.6: the counter no longer rests at 0 — the roll that lands it there
// detonates the bomb (holder eliminated, bomb deactivated), ending the run.
group("SS. Armed bomb: no re-arm while active; detonates exactly when the counter runs out");
{
  // Pre-arm to a fixed holder/counter, then roll until detonation. Since Feature 1.7 the
  // HOLDER may legitimately change mid-run if paths cross (transfer correctness is covered
  // exhaustively by the deterministic III-OOO groups) — this run tracks the holder as it
  // evolves rather than assuming it's pinned to the original. 90 rolls guarantee the
  // min-possible sum (all 1s = 90) exceeds the starting 77, so the detonation is reached
  // deterministically.
  let s = startedMatch(["u1", "u2"]);
  context.armBomb(s, "u2", 77);
  let currentHolder = "u2";
  let expected = 77;
  let guardOk = true;
  let exploded = false;
  for (let k = 0; k < 90 && !exploded; k++) {
    const roller = s.currentTurnUserId;
    const disp = makeDispatcher();
    s = applyRoll(s, roller, disp);
    const v = diceResultPayload(disp).value;
    if (expected > v) {
      expected -= v;
      currentHolder = s.bomb.currentHolderUserId;
      if (s.bomb.counterValue !== expected) guardOk = false;
      if (!s.bomb.isActive) guardOk = false;
      if (currentHolder === null || playerById(s, currentHolder).hasBomb !== true) guardOk = false;
      if (s.players.filter((p) => p.hasBomb).length !== 1) guardOk = false;
    } else {
      // This roll detonates (1.6): exactly one opcode-2, the actual holder dead, bomb down.
      // `currentHolder` (only updated above on non-detonating rolls) can be stale by one
      // roll if THIS roll's own steps transferred the bomb before the fatal step (1.7) — so
      // derive who really died from the post-roll state instead of trusting the tracked var.
      exploded = true;
      currentHolder = s.players.find((p) => !p.isAlive).userId;
      if (disp.broadcasts.filter((b) => b.opcode === 2).length !== 1) guardOk = false;
      if (s.bomb.isActive !== false || s.bomb.currentHolderUserId !== null) guardOk = false;
      if (s.bomb.counterValue !== 0) guardOk = false;
      if (playerById(s, currentHolder).isAlive !== false) guardOk = false;
      if (playerById(s, currentHolder).hasBomb !== false) guardOk = false;
    }
  }
  check("counter tracked exactly on every pre-detonation roll, exactly one consistent holder throughout (incl. any 6s)", guardOk);
  check("the 77-step countdown ended in a detonation within 90 rolls", exploded);

  // A rejected roll (out-of-turn) must not arm the bomb.
  let s2 = startedMatch(["u1", "u2"]);
  const nonTurn = otherPlayer(s2, s2.currentTurnUserId);
  const before = snap(s2);
  const disp = makeDispatcher();
  const r = loop(s2, [rollMsg(nonTurn)], 1, disp);
  eq("out-of-turn roll: bomb still inert", r.state.bomb, { currentHolderUserId: null, counterValue: 0, isActive: false });
  eq("out-of-turn roll: whole state unchanged", snap(r.state), before);
  eq("out-of-turn roll: no broadcasts", disp.broadcasts.length, 0);
}

// --- TT. Deterministic arming via forced RNG (first-6, guard, crash-safety, anti-spoof) ---
// A real 6 can't be forced through the normal path, so we install a controllable Math.random
// INSIDE the vm context (context.Math isn't reflected out to the sandbox — only globals the
// code assigns are — so the stub is installed via runInContext and driven through the shared
// __rng object). Outside a withRandom(...) block it delegates to the real RNG, so every earlier
// group is unaffected. 0.9 -> die 6, counter 114; 0.0 -> die 1.
vm.runInContext(
  "var __realRandom = Math.random;" +
  "var __rng = { queue: [], fallback: 0.9, stubbed: false };" +
  "Math.random = function () {" +
  "  if (!__rng.stubbed) return __realRandom();" +
  "  return __rng.queue.length ? __rng.queue.shift() : __rng.fallback;" +
  "};",
  context, { filename: "rng-stub.js" },
);
function withRandom(queue, fallback, fn) {
  context.__rng.queue = queue.slice();
  context.__rng.fallback = fallback;
  context.__rng.stubbed = true;
  try { return fn(); } finally { context.__rng.stubbed = false; context.__rng.queue = []; }
}

group("TT. Deterministic arming: forced 6 arms; guard, crash-safety and anti-spoof hold");
{
  // Sanity: the stub actually reaches the bundled RNG helpers.
  withRandom([], 0.9, () => eq("forced 0.9 -> rollDie 6", context.rollDie(), 6));
  withRandom([], 0.0, () => eq("forced 0.0 -> rollDie 1", context.rollDie(), 1));
  withRandom([], 0.9, () => eq("forced 0.9 -> rollBombCounter 114", context.rollBombCounter(), 114));

  // (a) A forced 6 on the FIRST roll arms the bomb to that roller with the forced counter.
  {
    let s = startedMatch(["u1", "u2"]);
    const roller = s.currentTurnUserId;
    const start = playerById(s, roller).currentTile;
    const disp = makeDispatcher();
    withRandom([0.9, 0.5], 0.9, () => { s = applyRoll(s, roller, disp); }); // die 6, counter 90
    eq("forced first 6 -> diceResult value 6", diceResultPayload(disp).value, 6);
    eq("forced first 6 -> roller moved 6", playerById(s, roller).currentTile, context.computeDestination(start, 6));
    eq("forced first 6 -> bomb active", s.bomb.isActive, true);
    eq("forced first 6 -> holder is roller", s.bomb.currentHolderUserId, roller);
    eq("forced first 6 -> counter is the forced 90", s.bomb.counterValue, 90);
    eq("forced first 6 -> roller hasBomb", playerById(s, roller).hasBomb, true);
    eq("forced first 6 -> exactly one holder", s.players.filter((p) => p.hasBomb).length, 1);
  }

  // (b) Forced non-6, repeatedly, never arms.
  {
    let s = startedMatch(["u1", "u2"]);
    let armedEver = false;
    for (let k = 0; k < 10; k++) {
      const roller = s.currentTurnUserId;
      withRandom([], 0.0, () => { s = applyRoll(s, roller, makeDispatcher()); }); // always rolls 1
      if (s.bomb.isActive) armedEver = true;
    }
    check("ten forced 1s never arm the bomb", !armedEver);
    eq("bomb still inert after ten non-6 rolls", s.bomb, { currentHolderUserId: null, counterValue: 0, isActive: false });
  }

  // (c) A forced 6 AFTER the bomb is already active never re-arms (guard holds under a real 6),
  //     but Feature 1.5 still decrements the counter by the tiles moved: 77 - 6 = 71.
  {
    let s = startedMatch(["u1", "u2"]);
    const roller = s.currentTurnUserId;         // the current-turn player (randomised)
    const holder = otherPlayer(s, roller);      // pre-arm the OTHER (non-current) player
    context.armBomb(s, holder, 77);
    withRandom([0.9, 0.1], 0.9, () => { s = applyRoll(s, roller, makeDispatcher()); }); // roller forced to roll 6
    eq("forced post-arm 6 -> holder unchanged (no re-arm)", s.bomb.currentHolderUserId, holder);
    eq("forced post-arm 6 -> counter decremented 77 -> 71", s.bomb.counterValue, 71);
    eq("forced post-arm 6 -> current roller did NOT get the bomb", playerById(s, roller).hasBomb, false);
    eq("forced post-arm 6 -> still exactly one holder", s.players.filter((p) => p.hasBomb).length, 1);
  }

  // (d) Anti-spoof: a crafted client value:6 while the SERVER is forced to a non-6 must NOT arm.
  {
    let s = startedMatch(["u1", "u2"]);
    const roller = s.currentTurnUserId;
    const disp = makeDispatcher();
    withRandom([], 0.0, () => { // server always rolls 1, ignoring the payload
      s = applyRoll(s, roller, disp, undefined, { type: "rollDice", value: 6, roll: 6, steps: 6 });
    });
    eq("spoofed value:6 -> server diceResult is 1, not 6", diceResultPayload(disp).value, 1);
    eq("spoofed value:6 -> bomb NOT armed (server rolled 1)", s.bomb.isActive, false);
    eq("spoofed value:6 -> no holder", s.bomb.currentHolderUserId, null);
    eq("spoofed value:6 -> no player flagged", s.players.filter((p) => p.hasBomb).length, 0);
  }

  // (e) Crash-safety: a forced 6 arms, but the very first broadcast throws — the arm is still
  //     committed and the roller cannot re-roll / re-arm on the next tick.
  {
    let s = startedMatch(["u1", "u2"]);
    const roller = s.currentTurnUserId;
    const other = otherPlayer(s, roller);
    const throwingDisp = {
      broadcasts: [], kicked: [],
      broadcastMessage: () => { throw new Error("broadcast boom"); },
      broadcastMessageDeferred: () => {},
      matchKick: () => {}, matchLabelUpdate: () => {},
    };
    let threw = false, r = null;
    withRandom([0.9, 0.5], 0.9, () => {
      try { r = HANDLERS.matchLoop(CTX, makeLogger(), NK, throwingDisp, 1, s, [rollMsg(roller)]); }
      catch (e) { threw = true; }
    });
    check("arming roll: matchLoop swallows the broadcast error", !threw && r !== null);
    const st = r.state;
    eq("arm committed despite broadcast failure (active)", st.bomb.isActive, true);
    eq("arm committed despite broadcast failure (holder)", st.bomb.currentHolderUserId, roller);
    eq("arm committed despite broadcast failure (counter 90)", st.bomb.counterValue, 90);
    eq("turn advanced despite broadcast failure", st.currentTurnUserId, other);
    // Same roller retries next tick -> rejected (no double-arm, no re-roll, no state change).
    const disp2 = makeDispatcher();
    const before = snap(st);
    const st2 = loop(st, [rollMsg(roller)], 2, disp2).state;
    eq("retry after failed-broadcast arm: state unchanged", snap(st2), before);
    eq("retry after failed-broadcast arm: no broadcasts", disp2.broadcasts.length, 0);
  }

  check("Math.random un-stubbed after forced-RNG tests", context.__rng.stubbed === false);
}

// --- UU. Bomb state is per-match and survives the holder's reconnect ----------
group("UU. Bomb state is per-match and survives the holder's reconnect");
{
  let a = startedMatch(["a1", "a2"]);
  let b = startedMatch(["b1", "b2"]);
  const aRoller = a.currentTurnUserId;
  withRandom([], 0.9, () => { a = applyRoll(a, aRoller, makeDispatcher()); }); // die 6, counter 114
  check("match A armed", a.bomb.isActive && a.bomb.currentHolderUserId === aRoller);
  eq("match B bomb still inert (no cross-match bleed)", b.bomb, { currentHolderUserId: null, counterValue: 0, isActive: false });
  check("match B: no holder flagged", b.players.every((p) => p.hasBomb === false));

  // Holder disconnects (playing -> retain slot) then reconnects: hasBomb + bomb preserved.
  const holder = a.bomb.currentHolderUserId;
  a = leave(a, [presence(holder)]);
  eq("holder retained but disconnected", playerById(a, holder).connected, false);
  eq("hasBomb preserved while disconnected", playerById(a, holder).hasBomb, true);
  const aRe = attempt(a, presence(holder, holder + "-new"));
  eq("holder reconnect accepted", aRe.accept, true);
  a = join(a, [presence(holder, holder + "-new")]);
  eq("holder reconnected", playerById(a, holder).connected, true);
  eq("hasBomb still true after reconnect", playerById(a, holder).hasBomb, true);
  eq("bomb holder unchanged after reconnect", a.bomb.currentHolderUserId, holder);
  eq("bomb counter unchanged after reconnect", a.bomb.counterValue, 114);
}

// =============================================================================
// Feature 1.5 — bomb counter decrement (counter falls by the tiles moved, clamped at 0)
// =============================================================================

// --- VV. explodeBomb mutation (deterministic) ---------------------------------
// Updated for 1.6: decrementBombCounter is gone (the per-step walk decrements inline);
// this slot now unit-tests the explosion resolution exactly.
group("VV. explodeBomb: eliminates every alive player on the holder's tile; deactivates the bomb");
{
  eq("BOMB_COUNTER_FLOOR compiled to 0", context.BOMB_COUNTER_FLOOR, 0);

  // Solo holder on their tile: only the holder dies.
  {
    let s = startedMatch(["u1", "u2"]); // spawns 0 and 10 — never co-tiled
    context.armBomb(s, "u2", 1);
    s.bomb.counterValue = 0; // simulate the caller's final per-step decrement
    const holderTile = playerById(s, "u2").currentTile;
    const r = context.explodeBomb(s);
    eq("returns the holder's tile", r.explosionTile, holderTile);
    eq("eliminates exactly the holder", r.eliminatedPlayerIds, ["u2"]);
    eq("holder isAlive false", playerById(s, "u2").isAlive, false);
    eq("holder hasBomb cleared", playerById(s, "u2").hasBomb, false);
    eq("the other player is untouched", playerById(s, "u1").isAlive, true);
    eq("bomb fully deactivated", s.bomb, { currentHolderUserId: null, counterValue: 0, isActive: false });
  }

  // Everyone alive on the tile dies; an already-dead co-tiled player is not re-eliminated.
  {
    let s = startedMatch(["a", "b", "c", "d"]);
    context.armBomb(s, "a", 1);
    s.bomb.counterValue = 0;
    playerById(s, "b").currentTile = playerById(s, "a").currentTile; // alive, co-tiled -> dies
    playerById(s, "c").currentTile = playerById(s, "a").currentTile; // dead, co-tiled -> ignored
    playerById(s, "c").isAlive = false;
    const r = context.explodeBomb(s);
    eq("eliminates the holder and the alive co-tiled player only",
      r.eliminatedPlayerIds.slice().sort(), ["a", "b"]);
    eq("the already-dead player is not re-listed", r.eliminatedPlayerIds.indexOf("c"), -1);
    eq("a player on a different tile is unaffected", playerById(s, "d").isAlive, true);
  }

  // Corrupt states: no holder / unknown holder -> null, nothing mutated.
  {
    let s = startedMatch(["u1", "u2"]);
    const before = snap(s);
    eq("no holder -> null", context.explodeBomb(s), null);
    eq("no holder -> state untouched", snap(s), before);
    s.bomb.currentHolderUserId = "ghost";
    s.bomb.isActive = true;
    eq("unknown holder -> null", context.explodeBomb(s), null);
  }
}

// --- WW. Active bomb decrements by the tiles moved, for ANY mover -------------
group("WW. An active bomb decrements by the tiles moved; the mover need not be the holder");
{
  // (a) The holder rolls: counter falls by the rolled value and the broadcast reflects it.
  {
    let s = startedMatch(["u1", "u2"]);
    const roller = s.currentTurnUserId;
    const start = playerById(s, roller).currentTile;
    context.armBomb(s, roller, 100); // roller holds a live bomb at 100
    const disp = makeDispatcher();
    withRandom([], 0.5, () => { s = applyRoll(s, roller, disp); }); // forced die 4
    eq("forced die value 4", diceResultPayload(disp).value, 4);
    eq("roller moved 4 tiles", playerById(s, roller).currentTile, context.computeDestination(start, 4));
    eq("counter decremented 100 -> 96", s.bomb.counterValue, 96);
    eq("bomb still active", s.bomb.isActive, true);
    eq("holder unchanged", s.bomb.currentHolderUserId, roller);
    eq("broadcast matchState carries the decremented counter", lastBroadcastState(disp).bomb.counterValue, 96);
  }

  // (b) A NON-holder rolls: the shared counter still decrements; no transfer happens here
  //     because the mover's path never crosses the holder's tile (spawns are 10 apart, this
  //     roll only covers 5) — see the dedicated Feature 1.7 groups (III-OOO) for transfers.
  {
    let s = startedMatch(["u1", "u2"]);
    const roller = s.currentTurnUserId;
    const holder = otherPlayer(s, roller); // the other player holds the bomb
    context.armBomb(s, holder, 80);
    const disp = makeDispatcher();
    withRandom([], 0.7, () => { s = applyRoll(s, roller, disp); }); // forced die 5
    eq("forced die value 5", diceResultPayload(disp).value, 5);
    eq("counter decremented by the mover's 5 -> 75", s.bomb.counterValue, 75);
    eq("holder unchanged (paths don't cross, so 1.7's transfer never fires here)", s.bomb.currentHolderUserId, holder);
    eq("the mover did NOT receive the bomb", playerById(s, roller).hasBomb, false);
    eq("the holder still holds it", playerById(s, holder).hasBomb, true);
    eq("still exactly one holder", s.players.filter((p) => p.hasBomb).length, 1);
  }
}

// --- XX. Detonation through the real handler: mid-move halt --------------------
// Updated for 1.6: a roll exceeding the counter no longer clamps-and-continues — it
// detonates the bomb the instant the counter lands on 0 and cancels the remaining steps.
group("XX. A roll exceeding the counter detonates mid-move: halt, elimination, opcode 2");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId;
  const other = otherPlayer(s, roller);
  const start = playerById(s, roller).currentTile;
  context.armBomb(s, roller, 3); // only 3 remain; the roller holds it
  const disp = makeDispatcher();
  withRandom([], 0.9, () => { s = applyRoll(s, roller, disp); }); // forced die 6 (> 3)
  eq("forced die value 6", diceResultPayload(disp).value, 6);
  eq("mover halted after exactly 3 steps (remaining 3 cancelled)",
    playerById(s, roller).currentTile, context.computeDestination(start, 3));
  eq("counter rests at 0", s.bomb.counterValue, 0);
  eq("bomb deactivated", s.bomb.isActive, false);
  eq("holder cleared", s.bomb.currentHolderUserId, null);
  eq("the holder was eliminated", playerById(s, roller).isAlive, false);
  eq("holder's hasBomb cleared", playerById(s, roller).hasBomb, false);
  eq("the other player survived", playerById(s, other).isAlive, true);
  const boom = disp.broadcasts.find((b) => b.opcode === 2);
  check("bombExploded (opcode 2) broadcast present", !!boom);
  const payload = boom ? JSON.parse(boom.data) : null;
  eq("payload type bombExploded", payload && payload.type, "bombExploded");
  eq("payload explosionTile = the tile the holder halted on", payload && payload.explosionTile,
    context.computeDestination(start, 3));
  eq("payload eliminated = [holder]", payload && payload.eliminatedPlayerIds, [roller]);
  // Feature 1.9: exactly 1 survivor ends the match — no turnChanged, no re-arm to compute.
  eq("broadcast sequence is 4,2,1 (no turnChanged — match ended)", broadcastOpcodes(disp), [4, 2, 1]);
  eq("match ended", s.phase, "ended");
  eq("the survivor is declared winner", s.winnerId, other);
  eq("the detonating 6 did NOT re-arm on the same roll", s.bomb.isActive, false);
}

// --- YY. Arming roll does not decrement; the next roll does -------------------
group("YY. The arming roll keeps the fresh counter intact; the following roll decrements it");
{
  let s = startedMatch(["u1", "u2"]);
  const armer = s.currentTurnUserId;
  const disp = makeDispatcher();
  withRandom([0.9, 0.5], 0.9, () => { s = applyRoll(s, armer, disp); }); // die 6 arms, fresh counter 90
  eq("arming roll value 6", diceResultPayload(disp).value, 6);
  eq("arming roll sets the fresh counter and does NOT eat the 6", s.bomb.counterValue, 90);
  eq("armer holds the bomb", s.bomb.currentHolderUserId, armer);

  const next = s.currentTurnUserId;
  eq("turn advanced to the other player", next, otherPlayer(s, armer));
  const disp2 = makeDispatcher();
  withRandom([], 0.4, () => { s = applyRoll(s, next, disp2); }); // forced die 3
  eq("next roll value 3", diceResultPayload(disp2).value, 3);
  eq("the subsequent roll decremented 90 -> 87", s.bomb.counterValue, 87);
  eq("holder still the armer (paths don't cross, so 1.7's transfer never fires here)", s.bomb.currentHolderUserId, armer);
}

// --- ZZ. Decrement robustness: once-per-turn, crash-safe, cumulative ----------
group("ZZ. Decrement is once-per-turn, committed before broadcasts, and cumulative");
{
  // (a) A double-roll in ONE turn decrements the counter exactly once (2nd roll rejected).
  {
    let s = startedMatch(["u1", "u2"]);
    const roller = s.currentTurnUserId;
    const other = otherPlayer(s, roller);
    context.armBomb(s, roller, 100);
    const disp = makeDispatcher();
    withRandom([0.5], 0.5, () => {
      s = loop(s, [rollMsg(roller), rollMsg(roller)], 1, disp).state; // die 4; 2nd rejected pre-RNG
    });
    eq("exactly one diceResult", disp.broadcasts.filter((b) => b.opcode === 4).length, 1);
    eq("diceResult value 4", diceResultPayload(disp).value, 4);
    eq("counter decremented only once 100 -> 96", s.bomb.counterValue, 96);
    eq("turn advanced exactly once", s.currentTurnUserId, other);
  }

  // (b) Crash-safety: the decrement is committed before broadcasts, so a broadcast failure can
  //     never leave an un-decremented state or allow a re-roll to double-decrement next tick.
  {
    let s = startedMatch(["u1", "u2"]);
    const roller = s.currentTurnUserId;
    const other = otherPlayer(s, roller);
    context.armBomb(s, roller, 50);
    const throwingDisp = {
      broadcasts: [], kicked: [],
      broadcastMessage: () => { throw new Error("broadcast boom"); },
      broadcastMessageDeferred: () => {},
      matchKick: () => {}, matchLabelUpdate: () => {},
    };
    let threw = false, r = null;
    withRandom([0.7], 0.7, () => {
      try { r = HANDLERS.matchLoop(CTX, makeLogger(), NK, throwingDisp, 1, s, [rollMsg(roller)]); } // die 5
      catch (e) { threw = true; }
    });
    check("matchLoop swallowed the broadcast error", !threw && r !== null);
    const st = r.state;
    eq("counter decremented despite the broadcast failure 50 -> 45", st.bomb.counterValue, 45);
    eq("turn advanced despite the broadcast failure", st.currentTurnUserId, other);
    const before = snap(st);
    const disp2 = makeDispatcher();
    const st2 = loop(st, [rollMsg(roller)], 2, disp2).state; // same roller retries -> rejected
    eq("retry rejected: whole state unchanged (no double decrement)", snap(st2), before);
    eq("retry rejected: counter still 45", st2.bomb.counterValue, 45);
  }

  // (c) Cumulative decrement across several turns, tracking every mover (2-player alternation).
  // Since Feature 1.7, crossing paths over 5 rolls can legitimately transfer the bomb — that
  // was never a guarantee of 1.5's decrement rule, just incidental before transfers existed.
  // What 1.5 actually guarantees (decrement is correct and cumulative regardless of who holds
  // or moves it) is still asserted; "who holds it" is no longer pinned to the original holder.
  {
    let s = startedMatch(["u1", "u2"]);
    const first = s.currentTurnUserId;
    context.armBomb(s, first, 100);
    let expected = 100;
    const forced = [0.5, 0.4, 0.7, 0.2, 0.9]; // dice 4,3,5,2,6 (sum 20)
    for (let i = 0; i < forced.length; i++) {
      const roller = s.currentTurnUserId;
      const disp = makeDispatcher();
      withRandom([forced[i]], forced[i], () => { s = applyRoll(s, roller, disp); });
      expected -= diceResultPayload(disp).value;
    }
    eq("five rolls summing to 20 decrement 100 -> 80", s.bomb.counterValue, 80);
    eq("tracked expectation matches the state", s.bomb.counterValue, expected);
    eq("bomb remained active throughout", s.bomb.isActive, true);
    eq("exactly one holder throughout (1.7 transfers, if any, stay consistent)",
      s.players.filter((p) => p.hasBomb).length, 1);
    eq("hasBomb flag agrees with bomb.currentHolderUserId", playerById(s, s.bomb.currentHolderUserId).hasBomb, true);
  }
}

// =============================================================================
// Feature 1.6 — bomb explosion & elimination (per-step detonation, dead-skip turns)
// =============================================================================

// --- AAA. Boundary: roll exactly equal to the counter --------------------------
group("AAA. A roll exactly equal to the counter walks the full distance, then detonates");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId;
  const other = otherPlayer(s, roller);
  const start = playerById(s, roller).currentTile;
  context.armBomb(s, roller, 4);
  const disp = makeDispatcher();
  withRandom([], 0.5, () => { s = applyRoll(s, roller, disp); }); // forced die 4 (== counter)
  eq("forced die value 4", diceResultPayload(disp).value, 4);
  eq("mover walked the FULL 4 tiles (no steps cancelled)",
    playerById(s, roller).currentTile, context.computeDestination(start, 4));
  eq("bomb detonated on the final step", s.bomb.isActive, false);
  eq("holder eliminated", playerById(s, roller).isAlive, false);
  // Feature 1.9: exactly 1 survivor ends the match instead of handing back a turn.
  eq("match ended", s.phase, "ended");
  eq("the survivor is declared winner", s.winnerId, other);
  eq("no draw", s.isDraw, false);
  eq("broadcast sequence is 4,2,1 (no turnChanged — match ended)", broadcastOpcodes(disp), [4, 2, 1]);
  const before = snap(s);
  const disp2 = makeDispatcher();
  const r = loop(s, [rollMsg(other)], 2, disp2);
  eq("post-win roll rejected, even from the winner (state unchanged)", snap(r.state), before);
  eq("post-win: no broadcasts", disp2.broadcasts.length, 0);
}

// --- BBB. Mover != holder: remote detonation halts the mover -------------------
group("BBB. A non-holder's roll detonates the static holder; the mover halts and survives");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId;
  const holder = otherPlayer(s, roller);
  const rollerStart = playerById(s, roller).currentTile;
  const holderTile = playerById(s, holder).currentTile;
  context.armBomb(s, holder, 2); // 2 steps remain; the OTHER (non-moving) player holds it
  const disp = makeDispatcher();
  withRandom([], 0.9, () => { s = applyRoll(s, roller, disp); }); // forced die 6 (> 2)
  eq("mover halted after exactly 2 steps", playerById(s, roller).currentTile,
    context.computeDestination(rollerStart, 2));
  eq("mover survives (not on the holder's tile)", playerById(s, roller).isAlive, true);
  eq("the static holder was eliminated", playerById(s, holder).isAlive, false);
  const payload = JSON.parse(disp.broadcasts.find((b) => b.opcode === 2).data);
  eq("explosionTile is the HOLDER's tile, not the mover's", payload.explosionTile, holderTile);
  eq("eliminated = [holder]", payload.eliminatedPlayerIds, [holder]);
  eq("the mover's detonating 6 did not re-arm (bomb stays down)", s.bomb.isActive, false);
  // Feature 1.9: 2-player match, the roller is now the sole survivor — the match ends
  // instead of handing the turn back.
  eq("match ended", s.phase, "ended");
  eq("the surviving roller is declared winner", s.winnerId, roller);
  eq("no draw", s.isDraw, false);
  const before = snap(s);
  const disp2 = makeDispatcher();
  const r = loop(s, [rollMsg(roller)], 2, disp2);
  eq("post-win roll rejected, even from the winner (state unchanged)", snap(r.state), before);
  eq("post-win: no broadcasts", disp2.broadcasts.length, 0);
}

// --- CCC. Mover reaches the holder's tile on the fatal step: both die ----------
group("CCC. Detonation on the step the mover lands on the holder's tile eliminates both");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId;
  const holder = otherPlayer(s, roller);
  const holderTile = playerById(s, holder).currentTile;
  // Mover 2 tiles behind the holder + 2 steps left on the counter: step 2 lands the mover
  // ON the holder's tile exactly as the counter hits 0.
  playerById(s, roller).currentTile = (holderTile + 40 - 2) % 40;
  context.armBomb(s, holder, 2);
  const disp = makeDispatcher();
  withRandom([], 0.7, () => { s = applyRoll(s, roller, disp); }); // forced die 5 (> 2)
  eq("mover halted on the holder's tile", playerById(s, roller).currentTile, holderTile);
  eq("both players eliminated", s.players.filter((p) => !p.isAlive).length, 2);
  const payload = JSON.parse(disp.broadcasts.find((b) => b.opcode === 2).data);
  eq("eliminated contains both players", payload.eliminatedPlayerIds.slice().sort(),
    [roller, holder].sort());
  // Total wipe (0 alive): no eligible next turn — no turnChanged, turn left unchanged.
  eq("broadcast sequence is 4,2,1 (no turnChanged on a total wipe)", broadcastOpcodes(disp), [4, 2, 1]);
  eq("turn left unchanged (nobody survives to take one)", s.currentTurnUserId, roller);
  // Feature 1.9: 0 survivors resolves as a draw.
  eq("match ended in a draw", s.phase, "ended");
  eq("isDraw set", s.isDraw, true);
  eq("no winner", s.winnerId, null);
  // Nobody can roll any more; the state is inert but the match must not crash.
  const before = snap(s);
  const disp2 = makeDispatcher();
  const r = loop(s, [rollMsg(roller), rollMsg(holder)], 2, disp2);
  check("post-wipe rolls are handled without crashing", r !== null);
  eq("post-wipe state unchanged (dead rollers rejected)", snap(r.state), before);
  eq("post-wipe: no broadcasts", disp2.broadcasts.length, 0);
}

// --- DDD. Rotation skips eliminated players; the order is immutable ------------
group("DDD. Turn rotation skips eliminated players (3 players); turnOrder unchanged");
{
  let s = startedMatch(["u1", "u2", "u3"]);
  const order = s.turnOrderUserIds.slice();
  const cur = s.currentTurnUserId;
  const skipped = order[(order.indexOf(cur) + 1) % 3];
  const expected = order[(order.indexOf(cur) + 2) % 3];
  playerById(s, skipped).isAlive = false; // a prior elimination
  const disp = makeDispatcher();
  s = applyRoll(s, cur, disp);
  eq("the dead player's turn was skipped", s.currentTurnUserId, expected);
  eq("turnOrderUserIds unchanged (immutable seating)", s.turnOrderUserIds, order);
  // The dead player trying to roll out of nowhere stays rejected.
  const before = snap(s);
  const disp2 = makeDispatcher();
  const r = loop(s, [rollMsg(skipped)], 2, disp2);
  eq("the dead player's own roll is rejected (state unchanged)", snap(r.state), before);
  eq("no broadcasts for the dead player's roll", disp2.broadcasts.length, 0);
}

// --- EEE. Re-arm rule: the NEXT 6 after an explosion arms a fresh bomb ---------
group("EEE. After an explosion the next rolled 6 arms a fresh bomb (the standing re-arm rule)");
{
  let s = startedMatch(["u1", "u2", "u3"]);
  const cur = s.currentTurnUserId;
  const holder = s.turnOrderUserIds[(s.turnOrderUserIds.indexOf(cur) + 1) % 3];
  context.armBomb(s, holder, 1); // one step left — the next roll detonates immediately
  withRandom([], 0.4, () => { s = applyRoll(s, cur, makeDispatcher()); }); // die 3 -> detonates on step 1
  eq("holder eliminated by the detonation", playerById(s, holder).isAlive, false);
  eq("bomb down after the explosion", s.bomb.isActive, false);
  eq("two survivors remain", s.players.filter((p) => p.isAlive).length, 2);

  // The next roll is a forced 6: no bomb was active at roll time, so the 1.4 path re-arms.
  const roller2 = s.currentTurnUserId;
  const disp2 = makeDispatcher();
  withRandom([0.9, 0.5], 0.9, () => { s = applyRoll(s, roller2, disp2); }); // die 6, counter 90
  eq("the next 6 re-armed the bomb (the standing re-arm rule)", s.bomb.isActive, true);
  eq("the new holder is that roller", s.bomb.currentHolderUserId, roller2);
  eq("fresh counter (forced 90), untouched by its own arming move", s.bomb.counterValue, 90);
  eq("exactly one holder flagged", s.players.filter((p) => p.hasBomb).length, 1);
}

// --- FFF. Crash-safety: a broadcast failure never loses an explosion -----------
group("FFF. Explosion commits before broadcasts; a dispatcher failure cannot double-detonate");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId;
  const other = otherPlayer(s, roller);
  context.armBomb(s, roller, 2);
  const throwingDisp = {
    broadcasts: [], kicked: [],
    broadcastMessage: () => { throw new Error("broadcast boom"); },
    broadcastMessageDeferred: () => {},
    matchKick: () => {}, matchLabelUpdate: () => {},
  };
  let threw = false, r = null;
  withRandom([], 0.9, () => { // forced die 6 -> detonates on step 2
    try { r = HANDLERS.matchLoop(CTX, makeLogger(), NK, throwingDisp, 1, s, [rollMsg(roller)]); }
    catch (e) { threw = true; }
  });
  check("matchLoop swallowed the broadcast error", !threw && r !== null);
  const st = r.state;
  eq("explosion committed despite the failure (bomb down)", st.bomb.isActive, false);
  eq("holder eliminated despite the failure", playerById(st, roller).isAlive, false);
  // Feature 1.9: the sole survivor ends the match despite the broadcast failure — the win
  // resolution is part of the same pre-broadcast commit as the explosion itself.
  eq("match ended despite the failure", st.phase, "ended");
  eq("the survivor is declared winner despite the failure", st.winnerId, other);
  // Retry next tick: rejected both because the roller is dead AND the match has ended.
  const before = snap(st);
  const disp2 = makeDispatcher();
  const st2 = loop(st, [rollMsg(roller)], 2, disp2).state;
  eq("retry rejected: state unchanged (no double detonation)", snap(st2), before);
  eq("retry rejected: no broadcasts", disp2.broadcasts.length, 0);
}

// --- GGG. An eliminated player who reconnects is still eliminated --------------
group("GGG. Elimination survives a disconnect -> reconnect round-trip");
{
  let s = startedMatch(["u1", "u2", "u3"]);
  const cur = s.currentTurnUserId;
  const holder = s.turnOrderUserIds[(s.turnOrderUserIds.indexOf(cur) + 1) % 3];
  context.armBomb(s, holder, 1);
  withRandom([], 0.0, () => { s = applyRoll(s, cur, makeDispatcher()); }); // die 1 -> detonates
  eq("holder eliminated", playerById(s, holder).isAlive, false);
  s = leave(s, [presence(holder)]);
  eq("dead player disconnects: slot retained", playerById(s, holder).connected, false);
  const att = attempt(s, presence(holder, holder + "-new"));
  eq("dead player's reconnect is accepted", att.accept, true);
  s = join(s, [presence(holder, holder + "-new")]);
  eq("reconnected", playerById(s, holder).connected, true);
  eq("still eliminated after the reconnect", playerById(s, holder).isAlive, false);
  eq("still no bomb holder", s.bomb.currentHolderUserId, null);
  eq("hasBomb still cleared", playerById(s, holder).hasBomb, false);
}

// =============================================================================
// Feature 1.7 — bomb transfer rules (per-step, unified Rules 1-3; join-order tie-break)
// =============================================================================

// --- HHH. transferBomb: pure mutation ------------------------------------------
group("HHH. transferBomb: pure mutation flips both hasBomb flags and the holder id together");
{
  let s = startedMatch(["u1", "u2"]);
  context.armBomb(s, "u1", 50);
  context.transferBomb(s, playerById(s, "u1"), playerById(s, "u2"));
  eq("from.hasBomb cleared", playerById(s, "u1").hasBomb, false);
  eq("to.hasBomb set", playerById(s, "u2").hasBomb, true);
  eq("bomb.currentHolderUserId updated", s.bomb.currentHolderUserId, "u2");
  eq("counter untouched by transfer", s.bomb.counterValue, 50);
}

// --- III. Rule 1: holder passes another player ---------------------------------
group("III. Rule 1: holder passes another player -> bomb transfers to them");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId; // will be the holder
  const other = otherPlayer(s, roller);
  context.armBomb(s, roller, 50);
  const start = playerById(s, roller).currentTile;
  playerById(s, other).currentTile = context.computeDestination(start, 4);
  withRandom([], 0.5, () => { s = applyRoll(s, roller, makeDispatcher()); }); // forced die 4
  eq("mover lands exactly on the other player's tile", playerById(s, roller).currentTile, playerById(s, other).currentTile);
  eq("bomb transferred to the other player", s.bomb.currentHolderUserId, other);
  eq("old holder's hasBomb cleared", playerById(s, roller).hasBomb, false);
  eq("new holder's hasBomb set", playerById(s, other).hasBomb, true);
  eq("exactly one holder flagged", s.players.filter((p) => p.hasBomb).length, 1);
}

// --- JJJ. Rule 1 tie-break -------------------------------------------------------
group("JJJ. Rule 1 tie-break: 2+ others on the landed tile -> first alive by join order wins");
{
  // Same two candidate userIds (u2, u3) in both variants; only their JOIN ORDER differs,
  // proving the winner is driven by state.players array order, not identity or luck.
  // currentTurnUserId is force-set to u1 so the roller is deterministic across variants.
  function tieBreakCase(joinOrder, expectedWinner, expectedLoser) {
    let s = startedMatch(joinOrder);
    s.currentTurnUserId = "u1";
    context.armBomb(s, "u1", 50);
    const start = playerById(s, "u1").currentTile;
    const landing = context.computeDestination(start, 3);
    playerById(s, "u2").currentTile = landing;
    playerById(s, "u3").currentTile = landing;
    withRandom([], 0.4, () => { s = applyRoll(s, "u1", makeDispatcher()); }); // forced die 3
    const tag = "(" + joinOrder.join(",") + ") ";
    eq(tag + "mover lands on the shared tile", playerById(s, "u1").currentTile, landing);
    eq(tag + "join-order-first candidate wins", s.bomb.currentHolderUserId, expectedWinner);
    eq(tag + "join-order-second candidate does NOT receive it", playerById(s, expectedLoser).hasBomb, false);
  }
  tieBreakCase(["u1", "u2", "u3"], "u2", "u3");
  tieBreakCase(["u1", "u3", "u2"], "u3", "u2"); // flipped join order -> flipped winner
}

// --- KKK. Rule 1 skips the dead --------------------------------------------------
group("KKK. Rule 1 skips eliminated players when choosing a transfer target");
{
  let s = startedMatch(["u1", "u2", "u3"]);
  const roller = s.currentTurnUserId;
  context.armBomb(s, roller, 50);
  const others = ["u1", "u2", "u3"].filter((id) => id !== roller);
  const deadOne = others[0];
  const aliveOne = others[1];
  const start = playerById(s, roller).currentTile;
  const landing = context.computeDestination(start, 2);
  playerById(s, deadOne).currentTile = landing;
  playerById(s, deadOne).isAlive = false;
  playerById(s, aliveOne).currentTile = landing;
  withRandom([], 0.2, () => { s = applyRoll(s, roller, makeDispatcher()); }); // forced die 2
  eq("the dead co-tiled player is skipped", s.bomb.currentHolderUserId, aliveOne);
  eq("dead player's hasBomb never set", playerById(s, deadOne).hasBomb, false);
}

// --- LLL. Rule 2/3: non-holder receives the bomb --------------------------------
group("LLL. Rule 2/3: non-holder landing on the holder's tile receives the bomb");
{
  // (a) Intermediate step: holder sits ahead of the mover's final tile; transfer fires
  // mid-walk and movement continues to the full rolled distance (transfer doesn't halt it).
  {
    let s = startedMatch(["u1", "u2"]);
    const roller = s.currentTurnUserId;
    const holder = otherPlayer(s, roller);
    context.armBomb(s, holder, 50);
    const start = playerById(s, roller).currentTile;
    playerById(s, holder).currentTile = context.computeDestination(start, 2);
    withRandom([], 0.7, () => { s = applyRoll(s, roller, makeDispatcher()); }); // forced die 5
    eq("mover receives the bomb mid-walk", s.bomb.currentHolderUserId, roller);
    eq("mover still walks the full 5 tiles", playerById(s, roller).currentTile, context.computeDestination(start, 5));
    eq("former holder's hasBomb cleared", playerById(s, holder).hasBomb, false);
  }
  // (b) Final-step landing: the roll lands the mover EXACTLY on the holder's tile.
  {
    let s = startedMatch(["u1", "u2"]);
    const roller = s.currentTurnUserId;
    const holder = otherPlayer(s, roller);
    context.armBomb(s, holder, 50);
    const start = playerById(s, roller).currentTile;
    playerById(s, holder).currentTile = context.computeDestination(start, 3);
    withRandom([], 0.4, () => { s = applyRoll(s, roller, makeDispatcher()); }); // forced die 3
    eq("mover receives the bomb landing exactly on the holder", s.bomb.currentHolderUserId, roller);
    eq("mover and holder share the same tile", playerById(s, roller).currentTile, playerById(s, holder).currentTile);
  }
}

// --- MMM. Chained transfers within one roll -------------------------------------
group("MMM. A single roll can chain two transfers across its own steps");
{
  let s = startedMatch(["u1", "u2", "u3"]);
  const roller = s.currentTurnUserId;
  const others = ["u1", "u2", "u3"].filter((id) => id !== roller);
  const holderB = others[0];
  const holderC = others[1];
  context.armBomb(s, holderB, 50);
  const start = playerById(s, roller).currentTile;
  playerById(s, holderB).currentTile = context.computeDestination(start, 2); // roller receives it on step 2
  playerById(s, holderC).currentTile = context.computeDestination(start, 4); // roller gives it away on step 4
  withRandom([], 0.7, () => { s = applyRoll(s, roller, makeDispatcher()); }); // forced die 5, passes both
  eq("the bomb ends with the third player (chained through the mover)", s.bomb.currentHolderUserId, holderC);
  eq("the original holder no longer has it", playerById(s, holderB).hasBomb, false);
  eq("the mover no longer has it either (passed it along on a later step)", playerById(s, roller).hasBomb, false);
  eq("exactly one holder flagged", s.players.filter((p) => p.hasBomb).length, 1);
}

// --- NNN. No transfer while the bomb is inactive --------------------------------
group("NNN. No transfer occurs while the bomb is inactive");
{
  // (a) Pre-arm: nothing has ever been armed.
  {
    let s = startedMatch(["u1", "u2"]);
    const roller = s.currentTurnUserId;
    const other = otherPlayer(s, roller);
    const start = playerById(s, roller).currentTile;
    playerById(s, other).currentTile = context.computeDestination(start, 2);
    withRandom([], 0.2, () => { s = applyRoll(s, roller, makeDispatcher()); }); // forced die 2, lands on other
    eq("no holder assigned (bomb never armed)", s.bomb.currentHolderUserId, null);
    check("neither player flagged hasBomb", s.players.every((p) => !p.hasBomb));
  }
  // (b) Post-explosion breather: bomb just exploded; the next roll happens before any 6 re-arms.
  {
    let s = startedMatch(["u1", "u2", "u3"]);
    const cur = s.currentTurnUserId;
    const holder = s.turnOrderUserIds[(s.turnOrderUserIds.indexOf(cur) + 1) % 3];
    context.armBomb(s, holder, 1);
    withRandom([], 0.4, () => { s = applyRoll(s, cur, makeDispatcher()); }); // die 3, detonates step 1
    check("bomb is down after the explosion", !s.bomb.isActive);
    const mover = s.currentTurnUserId;
    const target = s.players.find((p) => p.isAlive && p.userId !== mover);
    const start = playerById(s, mover).currentTile;
    playerById(s, target.userId).currentTile = context.computeDestination(start, 2);
    withRandom([], 0.2, () => { s = applyRoll(s, mover, makeDispatcher()); }); // die 2, lands on target
    eq("still no holder during the breather", s.bomb.currentHolderUserId, null);
  }
}

// --- OOO. Transfer and detonation coinciding on the same step -------------------
// A transfer only fires when mover and target already share a tile, so a detonation
// on that SAME step always finds both of them co-located — meaning the elimination
// outcome is the same regardless of whether explodeBomb reads the pre- or post-transfer
// holder. This test confirms the pipeline (advance -> transfer -> decrement -> explode)
// behaves correctly in that coincidence, not that the ordering changes who dies.
group("OOO. A same-step transfer immediately followed by detonation eliminates both");
{
  let s = startedMatch(["u1", "u2"]);
  const roller = s.currentTurnUserId; // does NOT have the bomb
  const holder = otherPlayer(s, roller);
  const start = playerById(s, roller).currentTile;
  const distance = 3;
  playerById(s, holder).currentTile = context.computeDestination(start, distance);
  context.armBomb(s, holder, distance); // counter hits exactly 0 on the same step the mover lands
  const disp = makeDispatcher();
  withRandom([], 0.4, () => { s = applyRoll(s, roller, disp); }); // forced die 3 (== distance)
  eq("mover halted exactly on the (former) holder's tile",
    playerById(s, roller).currentTile, context.computeDestination(start, distance));
  eq("both players eliminated (co-located at the moment of detonation)",
    s.players.filter((p) => !p.isAlive).length, 2);
  const payload = JSON.parse(disp.broadcasts.find((b) => b.opcode === 2).data);
  eq("bombExploded eliminated both", payload.eliminatedPlayerIds.slice().sort(), [holder, roller].sort());
  eq("bomb fully deactivated", s.bomb.isActive, false);
  eq("no holder remains (nobody survives to hold anything)", s.bomb.currentHolderUserId, null);
  // Feature 1.9: 0 survivors resolves as a draw here too.
  eq("match ended in a draw", s.phase, "ended");
  eq("isDraw set", s.isDraw, true);
}

// --- PPP. Turn advancement (integration): frozen player's turn is consumed ---
group("PPP. Turn advancement (integration): a frozen player's turn is consumed and cleared");
{
  let s = startedMatch(["u1", "u2", "u3"]);
  const order = s.turnOrderUserIds;
  const roller = s.currentTurnUserId;
  const skipped = order[(order.indexOf(roller) + 1) % order.length];
  const landsOn = order[(order.indexOf(roller) + 2) % order.length];
  playerById(s, skipped).isFrozen = true;
  const disp = makeDispatcher();
  s = applyRoll(s, roller, disp);
  eq("turn skips the frozen player, lands two seats over", s.currentTurnUserId, landsOn);
  eq("skipped player's isFrozen cleared by the consumed turn", playerById(s, skipped).isFrozen, false);
  eq("turnChanged broadcasts the eligible player, not the consumed one",
    turnChangedPayload(disp).currentPlayerId, landsOn);
  const lastState = fullStateBroadcasts(disp).slice(-1)[0];
  const wireSkipped = JSON.parse(lastState.data).state.players.find((p) => p.userId === skipped);
  eq("final matchState broadcast reflects the cleared frozen flag", wireSkipped.isFrozen, false);
}

// --- QQQ. Turn advancement (integration): disconnected player is skipped ----
group("QQQ. Turn advancement (integration): a disconnected player is skipped without mutation");
{
  let s = startedMatch(["u1", "u2", "u3"]);
  const order = s.turnOrderUserIds;
  const roller = s.currentTurnUserId;
  const skipped = order[(order.indexOf(roller) + 1) % order.length];
  const landsOn = order[(order.indexOf(roller) + 2) % order.length];
  playerById(s, skipped).connected = false;
  const disp = makeDispatcher();
  s = applyRoll(s, roller, disp);
  eq("turn skips the disconnected player, lands two seats over", s.currentTurnUserId, landsOn);
  eq("skipped player remains disconnected (untouched)", playerById(s, skipped).connected, false);
  eq("turnChanged broadcasts the eligible player, not the disconnected one",
    turnChangedPayload(disp).currentPlayerId, landsOn);
}

// =============================================================================
// Feature 1.9 — win condition (resolveWinCondition; wired into handleRollDice)
// =============================================================================

group("RRR. resolveWinCondition: direct unit coverage — 2+ no-op, exactly 1 wins, 0 is a draw");
{
  const st = (aliveFlags) => ({
    players: aliveFlags.map((alive, i) => ({ userId: "u" + (i + 1), isAlive: alive })),
    phase: "playing", winnerId: null, isDraw: false,
  });

  {
    const s = st([true, true, true]);
    const ended = context.resolveWinCondition(s);
    eq("3 alive -> no-op return value", ended, false);
    eq("phase untouched", s.phase, "playing");
    eq("winnerId untouched", s.winnerId, null);
    eq("isDraw untouched", s.isDraw, false);
  }
  {
    const s = st([true, true, false]);
    const ended = context.resolveWinCondition(s);
    eq("2 alive -> no-op return value", ended, false);
    eq("phase untouched", s.phase, "playing");
  }
  {
    const s = st([true, false, false]);
    const ended = context.resolveWinCondition(s);
    eq("1 alive -> ended", ended, true);
    eq("phase ended", s.phase, "ended");
    eq("winnerId is the sole survivor", s.winnerId, "u1");
    eq("isDraw stays false on a win", s.isDraw, false);
  }
  {
    const s = st([false, false, false]);
    const ended = context.resolveWinCondition(s);
    eq("0 alive -> ended", ended, true);
    eq("phase ended", s.phase, "ended");
    eq("isDraw true", s.isDraw, true);
    eq("winnerId stays null on a draw", s.winnerId, null);
  }
}

// --- SSS. Win condition (integration): not special-cased to 2-player matches ---
group("SSS. Win condition (integration): a 3-player multi-elimination explosion can still end the match");
{
  let s = startedMatch(["u1", "u2", "u3"]);
  const roller = s.currentTurnUserId;
  const others = s.turnOrderUserIds.filter((u) => u !== roller);
  // Stack both non-rollers onto the same tile as the eventual explosion, then arm the bomb to
  // one of them with 1 step left — a single detonation eliminates both, leaving only the
  // roller, proving 1.9 isn't only reachable from a 2-player match.
  const explosionTile = playerById(s, others[0]).currentTile;
  playerById(s, others[1]).currentTile = explosionTile;
  context.armBomb(s, others[0], 1);
  const disp = makeDispatcher();
  withRandom([], 0.0, () => { s = applyRoll(s, roller, disp); }); // die 1 -> detonates on step 1
  eq("both non-rollers eliminated", others.every((u) => playerById(s, u).isAlive === false), true);
  eq("only the roller survives", s.players.filter((p) => p.isAlive).map((p) => p.userId), [roller]);
  eq("match ended even though it started with 3 players", s.phase, "ended");
  eq("the sole survivor is declared winner", s.winnerId, roller);
  eq("no draw", s.isDraw, false);
}

// =============================================================================
// Feature 2.1 — Card Data Model & Distribution
// =============================================================================

group("TTT. drawCardsToFillHand: direct unit coverage (pure, deterministic RNG)");
{
  eq("ALL_CARD_TYPES has all 5 types", context.ALL_CARD_TYPES.slice().sort(),
    ["freeze", "pull", "push", "skip", "timerIncrease"]);
  eq("MAX_HAND_CARDS compiled to 2", context.MAX_HAND_CARDS, 2);

  // Deterministic: forcing Math.random() -> 0 always picks index 0 of whatever's still
  // available, proving the second draw excludes the type the first draw just picked.
  {
    const p = { handCards: [] };
    withRandom([0.0, 0.0], 0.0, () => context.drawCardsToFillHand(p));
    eq("two forced-low draws from empty -> [freeze, push] (no duplicate)", p.handCards, ["freeze", "push"]);
  }
  // Forcing Math.random() -> just under 1 always picks the LAST available index.
  {
    const p = { handCards: [] };
    withRandom([0.999999, 0.999999], 0.999999, () => context.drawCardsToFillHand(p));
    eq("two forced-high draws from empty -> [skip, timerIncrease] (no duplicate)", p.handCards, ["skip", "timerIncrease"]);
  }
  // One free slot: only the empty slot is filled; the held card is excluded from the pool.
  {
    const p = { handCards: ["freeze"] };
    withRandom([0.0], 0.0, () => context.drawCardsToFillHand(p));
    eq("1 free slot, forced-low -> fills with the first non-held type (push)", p.handCards, ["freeze", "push"]);
  }
  // Full hand: no-op regardless of RNG.
  {
    const p = { handCards: ["pull", "skip"] };
    withRandom([0.0, 0.0], 0.0, () => context.drawCardsToFillHand(p));
    eq("full hand -> untouched", p.handCards, ["pull", "skip"]);
  }
  // Statistical: many independent empty-hand draws (real RNG) never produce a duplicate
  // within a hand, and every card type is eventually seen across the sample.
  {
    const seenTypes = {};
    let anyDuplicate = false;
    for (let i = 0; i < 300; i++) {
      const p = { handCards: [] };
      context.drawCardsToFillHand(p);
      if (p.handCards[0] === p.handCards[1]) anyDuplicate = true;
      p.handCards.forEach((c) => { seenTypes[c] = true; });
    }
    check("300 random full deals: never a duplicate within a hand", !anyDuplicate);
    eq("300 random full deals: every card type appears at least once",
      Object.keys(seenTypes).sort(), context.ALL_CARD_TYPES.slice().sort());
  }
}

group("UUU. startMatch integration: every player gets a full, duplicate-free starting hand");
{
  [2, 3, 4].forEach((n) => {
    const ids = []; for (let i = 1; i <= n; i++) ids.push("p" + i);
    const s = startedMatch(ids);
    ids.forEach((id) => {
      const p = playerById(s, id);
      eq(n + "p match: " + id + " hand size 2", p.handCards.length, 2);
      check(n + "p match: " + id + " hand has no duplicate", p.handCards[0] !== p.handCards[1]);
      check(n + "p match: " + id + " hand cards are valid CardTypes",
        p.handCards.every((c) => context.ALL_CARD_TYPES.indexOf(c) >= 0));
    });
  });
}

group("VVV. Turn-start top-off (integration): full hands are untouched; an emptied hand refills when that player's turn starts");
{
  // Full hands survive several rounds of rolling unchanged (drawCardsToFillHand no-ops).
  // Safe from bomb interference: at most 6 rolls * 6 steps = 36 steps, well under the
  // BOMB_COUNTER_MIN of 60, so no explosion (and thus no elimination) can occur here.
  {
    let s = startedMatch(["u1", "u2", "u3"]);
    const before = {};
    s.players.forEach((p) => { before[p.userId] = p.handCards.slice(); });
    for (let k = 0; k < 6; k++) {
      const roller = s.currentTurnUserId;
      s = applyRoll(s, roller, makeDispatcher());
    }
    s.players.forEach((p) => {
      eq("full hand for " + p.userId + " unchanged after 6 rolls", p.handCards, before[p.userId]);
    });
  }
  // Manually free both of the NEXT player's slots (stands in for a future card-use feature
  // consuming a hand — 2.1 only builds the draw side), then drive the current roller's turn
  // forward. The moment the freed player becomes currentTurnUserId their hand is topped back
  // off to 2 distinct cards, proving the handleRollDice wiring (not just the pure helper).
  {
    let s = startedMatch(["u1", "u2"]);
    const roller = s.currentTurnUserId;
    const next = otherPlayer(s, roller);
    playerById(s, next).handCards = [];
    withRandom([], 0.0, () => { s = applyRoll(s, roller, makeDispatcher()); }); // die 1, no bomb involvement
    eq("turn actually advanced to the emptied-hand player", s.currentTurnUserId, next);
    eq("emptied hand topped back off to 2 cards on turn start", playerById(s, next).handCards.length, 2);
    check("topped-off hand has no duplicate", playerById(s, next).handCards[0] !== playerById(s, next).handCards[1]);
  }
}

// =============================================================================
// Feature 2.2 — Freeze Card
// =============================================================================

function useCardMsg(userId, cardType, targetId) {
  return message(context.OP_USE_CARD, presence(userId), { type: "useCard", cardType: cardType, targetId: targetId });
}
function applyUseCard(state, userId, cardType, targetId, disp, logger) {
  const r = loop(state, [useCardMsg(userId, cardType, targetId)], 1, disp, logger);
  return r ? r.state : state;
}
function cardUsedPayload(disp) {
  const b = disp.broadcasts.find((x) => x.opcode === 5);
  return b ? JSON.parse(b.data) : null;
}

group("WWW. handleUseCard: freeze happy path (effect, hand, flag, broadcasts)");
{
  let s = startedMatch(["u1", "u2"]);
  const actor = s.currentTurnUserId;
  const target = otherPlayer(s, actor);
  playerById(s, actor).handCards = ["freeze", "push"];
  eq("baseline: hasUsedCardThisTurn starts false", playerById(s, actor).hasUsedCardThisTurn, false);
  const beforeUpdated = s.lastUpdated;

  const disp = makeDispatcher();
  s = applyUseCard(s, actor, "freeze", target, disp);

  eq("target isFrozen set", playerById(s, target).isFrozen, true);
  eq("freeze removed from actor's hand", playerById(s, actor).handCards, ["push"]);
  eq("actor hasUsedCardThisTurn set", playerById(s, actor).hasUsedCardThisTurn, true);
  check("lastUpdated advanced", s.lastUpdated >= beforeUpdated);

  const cu = cardUsedPayload(disp);
  check("cardUsed broadcast present", cu !== null);
  eq("cardUsed type", cu.type, "cardUsed");
  eq("cardUsed cardType", cu.cardType, "freeze");
  eq("cardUsed actorId", cu.actorId, actor);
  eq("cardUsed targetId", cu.targetId, target);

  const opcodes = disp.broadcasts.map((b) => b.opcode);
  eq("broadcast order: cardUsed(5) then matchState(1)", opcodes, [5, 1]);
}

group("XXX. One Power Card per turn (GDD §7): cap enforced and reset at next turn start");
{
  let s = startedMatch(["u1", "u2", "u3"]);
  const order = s.turnOrderUserIds.slice();
  const actor = s.currentTurnUserId; // === order[0]
  const target = otherPlayer(s, actor);
  playerById(s, actor).handCards = ["freeze", "timerIncrease"];

  s = applyUseCard(s, actor, "freeze", target, makeDispatcher());
  eq("first use succeeded", playerById(s, actor).hasUsedCardThisTurn, true);

  const before = snap(s);
  const disp2 = makeDispatcher();
  s = applyUseCard(s, actor, "timerIncrease", target, disp2);
  eq("second card use same turn: state unchanged", snap(s), before);
  eq("second card use same turn: no broadcasts", disp2.broadcasts.length, 0);

  // Cycle the full (deterministic) turn order back around to the actor — mirrors JJ's
  // plain rotation. 3 rolls of at most 6 steps each can't approach BOMB_COUNTER_MIN (60),
  // so no explosion/elimination risk here; RNG does not need to be forced.
  s = applyRoll(s, order[0], makeDispatcher());
  s = applyRoll(s, order[1], makeDispatcher());
  s = applyRoll(s, order[2], makeDispatcher());
  eq("wrapped back to actor's turn", s.currentTurnUserId, actor);
  eq("hasUsedCardThisTurn reset when the actor's turn starts again", playerById(s, actor).hasUsedCardThisTurn, false);
}

group("YYY. Authority: useCard rejection matrix (no state change, no broadcast)");
{
  // Not the sender's turn.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const other = otherPlayer(s, actor);
    playerById(s, other).handCards = ["freeze"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, other, "freeze", actor, disp);
    eq("non-turn user: state unchanged", snap(s), before);
    eq("non-turn user: no broadcasts", disp.broadcasts.length, 0);
  }
  // Wrong phase: lobby.
  {
    let s = init().state;
    s = join(s, [presence("u1")]);
    s = join(s, [presence("u2")]);
    playerById(s, "u1").handCards = ["freeze"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, "u1", "freeze", "u2", disp);
    eq("lobby phase: state unchanged", snap(s), before);
    eq("lobby phase: no broadcasts", disp.broadcasts.length, 0);
  }
  // Wrong phase: ended.
  {
    let s = startedMatch(["u1", "u2"]);
    s.phase = "ended";
    const actor = s.currentTurnUserId;
    playerById(s, actor).handCards = ["freeze"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "freeze", otherPlayer(s, actor), disp);
    eq("ended phase: state unchanged", snap(s), before);
    eq("ended phase: no broadcasts", disp.broadcasts.length, 0);
  }
  // Eliminated sender.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["freeze"];
    playerById(s, actor).isAlive = false; // force-eliminate (nothing does this in 2.2)
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "freeze", target, disp);
    eq("dead sender: state unchanged", snap(s), before);
    eq("dead sender: no broadcasts", disp.broadcasts.length, 0);
  }
  // Sender does not hold the card.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["push", "pull"]; // no freeze
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "freeze", target, disp);
    eq("card not held: state unchanged", snap(s), before);
    eq("card not held: no broadcasts", disp.broadcasts.length, 0);
  }
  // Self-target.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    playerById(s, actor).handCards = ["freeze"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "freeze", actor, disp);
    eq("self-target: state unchanged", snap(s), before);
    eq("self-target: no broadcasts", disp.broadcasts.length, 0);
  }
  // Target does not exist.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    playerById(s, actor).handCards = ["freeze"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "freeze", "ghost-user", disp);
    eq("nonexistent target: state unchanged", snap(s), before);
    eq("nonexistent target: no broadcasts", disp.broadcasts.length, 0);
  }
  // Target already eliminated.
  {
    let s = startedMatch(["u1", "u2", "u3"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["freeze"];
    playerById(s, target).isAlive = false;
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "freeze", target, disp);
    eq("dead target: state unchanged", snap(s), before);
    eq("dead target: no broadcasts", disp.broadcasts.length, 0);
  }
  // Unimplemented card type (Feature 2.6 doesn't exist yet, but the pool can already
  // deal it — Feature 2.1's ALL_CARD_TYPES covers all 5). "push" was this test's example
  // through 2.2 (superseded by 2.3), then "pull" through 2.3 (superseded by 2.4), then
  // "timerIncrease" through 2.4 (superseded by 2.5) — "skip" takes its place now.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["skip"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "skip", target, disp);
    eq("unimplemented card type: state unchanged", snap(s), before);
    eq("unimplemented card type: no broadcasts", disp.broadcasts.length, 0);
  }
}

group("ZZZ. Integration: freeze actually skips the target's next turn end-to-end");
{
  let s = startedMatch(["u1", "u2"]);
  const actor = s.currentTurnUserId;
  const target = otherPlayer(s, actor);
  playerById(s, actor).handCards = ["freeze"];
  s = applyUseCard(s, actor, "freeze", target, makeDispatcher());
  eq("target frozen", playerById(s, target).isFrozen, true);
  eq("card use did not advance the turn", s.currentTurnUserId, actor);

  // Actor rolls to end their own turn. With only 2 players, nextTurnUserId would
  // normally hand off to `target` — but target is frozen, so their turn is consumed
  // silently (flag cleared, no roll/move) and it wraps straight back to actor (GDD §7).
  s = applyRoll(s, actor, makeDispatcher());
  eq("target's frozen turn was consumed; turn returns to actor", s.currentTurnUserId, actor);
  eq("target's isFrozen cleared by the consumed turn", playerById(s, target).isFrozen, false);
}

// =============================================================================
// Feature 2.3 — Push Card
// =============================================================================

group("AAAA. handleUseCard: push happy path (movement, hand, flag, broadcasts)");
{
  let s = startedMatch(["u1", "u2"]);
  const actor = s.currentTurnUserId;
  const target = otherPlayer(s, actor);
  playerById(s, actor).handCards = ["push", "freeze"];
  const startTile = playerById(s, target).currentTile;
  const actorStartTile = playerById(s, actor).currentTile;

  const disp = makeDispatcher();
  s = applyUseCard(s, actor, "push", target, disp);

  eq("target moved forward exactly PUSH_PULL_STEPS (wrapping)",
    playerById(s, target).currentTile, context.computeDestination(startTile, context.PUSH_PULL_STEPS));
  eq("push removed from actor's hand", playerById(s, actor).handCards, ["freeze"]);
  eq("actor hasUsedCardThisTurn set", playerById(s, actor).hasUsedCardThisTurn, true);
  eq("actor did not move", playerById(s, actor).currentTile, actorStartTile);

  const cu = cardUsedPayload(disp);
  check("cardUsed broadcast present", cu !== null);
  eq("cardUsed cardType", cu.cardType, "push");
  eq("cardUsed actorId", cu.actorId, actor);
  eq("cardUsed targetId", cu.targetId, target);

  eq("no diceResult (opcode 4) for a card-driven push", disp.broadcasts.filter((b) => b.opcode === 4).length, 0);
  eq("no bombExploded (opcode 2) — bomb was never armed here", disp.broadcasts.filter((b) => b.opcode === 2).length, 0);
  const opcodes = disp.broadcasts.map((b) => b.opcode);
  eq("broadcast order: cardUsed(5) then matchState(1)", opcodes, [5, 1]);
}

group("BBBB. Push never touches the counter and can never trigger an explosion (user ruling)");
{
  // Counter well below PUSH_PULL_STEPS: a dice-driven walk of 5 would detonate partway
  // through. Push must leave it completely untouched regardless.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["push"];
    context.armBomb(s, target, 3);
    const startTile = playerById(s, target).currentTile;
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "push", target, disp);

    eq("counter completely unchanged", s.bomb.counterValue, 3);
    eq("bomb still active", s.bomb.isActive, true);
    eq("target still the holder (never detonated)", s.bomb.currentHolderUserId, target);
    check("target still alive", playerById(s, target).isAlive);
    eq("target still walked the full distance", playerById(s, target).currentTile, context.computeDestination(startTile, context.PUSH_PULL_STEPS));
    eq("no bombExploded broadcast", disp.broadcasts.filter((b) => b.opcode === 2).length, 0);
  }
  // Synthetic edge case: counter already resting at the floor while still flagged active
  // (never reachable via real dice play post-1.6, but proves applyPush truly never calls
  // explodeBomb regardless of counter value, not just "usually doesn't need to").
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["push"];
    context.armBomb(s, target, 0);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "push", target, disp);
    eq("counter still exactly 0, not negative or reset", s.bomb.counterValue, 0);
    eq("bomb still flagged active (untouched)", s.bomb.isActive, true);
    check("target still alive", playerById(s, target).isAlive);
    eq("no bombExploded broadcast", disp.broadcasts.filter((b) => b.opcode === 2).length, 0);
  }
}

group("CCCC. Push still applies bomb transfer per step (both directions)");
{
  // Direction 1: target does NOT hold the bomb, gets pushed past the holder -> receives it.
  {
    let s = startedMatch(["u1", "u2", "u3"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    const holder = s.players.map((p) => p.userId).find((u) => u !== actor && u !== target);
    playerById(s, actor).handCards = ["push"];
    context.armBomb(s, holder, 90);
    const startTile = playerById(s, target).currentTile;
    playerById(s, holder).currentTile = context.computeDestination(startTile, 3); // within the 5-step push
    s = applyUseCard(s, actor, "push", target, makeDispatcher());

    eq("target received the bomb mid-push", s.bomb.currentHolderUserId, target);
    eq("target's hasBomb set", playerById(s, target).hasBomb, true);
    eq("former holder's hasBomb cleared", playerById(s, holder).hasBomb, false);
    eq("counter untouched by the transfer", s.bomb.counterValue, 90);
    eq("target still walked the full distance", playerById(s, target).currentTile, context.computeDestination(startTile, context.PUSH_PULL_STEPS));
  }
  // Direction 2: target HOLDS the bomb, gets pushed past another player -> gives it away.
  {
    let s = startedMatch(["u1", "u2", "u3"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    const bystander = s.players.map((p) => p.userId).find((u) => u !== actor && u !== target);
    playerById(s, actor).handCards = ["push"];
    context.armBomb(s, target, 90);
    const startTile = playerById(s, target).currentTile;
    playerById(s, bystander).currentTile = context.computeDestination(startTile, 3);
    s = applyUseCard(s, actor, "push", target, makeDispatcher());

    eq("bomb transferred away from the pushed holder", s.bomb.currentHolderUserId, bystander);
    eq("bystander's hasBomb set", playerById(s, bystander).hasBomb, true);
    eq("target's hasBomb cleared", playerById(s, target).hasBomb, false);
    eq("counter untouched by the transfer", s.bomb.counterValue, 90);
  }
  // Direction 3: a single push chains TWO transfers — target receives the bomb mid-walk,
  // then hands it off again to a third player later in the same push (mirrors MMM's
  // dice-chain coverage; code-review flagged this path as untested for applyPush).
  {
    let s = startedMatch(["u1", "u2", "u3", "u4"]);
    const actor = s.currentTurnUserId;
    const others = ["u1", "u2", "u3", "u4"].filter((id) => id !== actor);
    const target = others[0];
    const holderB = others[1];
    const holderC = others[2];
    playerById(s, actor).handCards = ["push"];
    context.armBomb(s, holderB, 90);
    const startTile = playerById(s, target).currentTile;
    playerById(s, holderB).currentTile = context.computeDestination(startTile, 2); // target receives it on step 2
    playerById(s, holderC).currentTile = context.computeDestination(startTile, 4); // target gives it away on step 4
    s = applyUseCard(s, actor, "push", target, makeDispatcher());

    eq("the bomb ends with the third player (chained through the pushed target)", s.bomb.currentHolderUserId, holderC);
    eq("the original holder no longer has it", playerById(s, holderB).hasBomb, false);
    eq("the pushed target no longer has it either (passed it along on a later step)", playerById(s, target).hasBomb, false);
    eq("exactly one holder flagged", s.players.filter((p) => p.hasBomb).length, 1);
    eq("counter untouched by either transfer", s.bomb.counterValue, 90);
  }
}

group("DDDD. Authority: push rejection matrix (no state change, no broadcast)");
{
  // Not the sender's turn.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const other = otherPlayer(s, actor);
    playerById(s, other).handCards = ["push"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, other, "push", actor, disp);
    eq("non-turn user: state unchanged", snap(s), before);
    eq("non-turn user: no broadcasts", disp.broadcasts.length, 0);
  }
  // Wrong phase: lobby.
  {
    let s = init().state;
    s = join(s, [presence("u1")]);
    s = join(s, [presence("u2")]);
    playerById(s, "u1").handCards = ["push"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, "u1", "push", "u2", disp);
    eq("lobby phase: state unchanged", snap(s), before);
    eq("lobby phase: no broadcasts", disp.broadcasts.length, 0);
  }
  // Wrong phase: ended.
  {
    let s = startedMatch(["u1", "u2"]);
    s.phase = "ended";
    const actor = s.currentTurnUserId;
    playerById(s, actor).handCards = ["push"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "push", otherPlayer(s, actor), disp);
    eq("ended phase: state unchanged", snap(s), before);
    eq("ended phase: no broadcasts", disp.broadcasts.length, 0);
  }
  // Eliminated sender.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["push"];
    playerById(s, actor).isAlive = false; // force-eliminate (nothing does this in 2.3)
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "push", target, disp);
    eq("dead sender: state unchanged", snap(s), before);
    eq("dead sender: no broadcasts", disp.broadcasts.length, 0);
  }
  // Sender does not hold the card.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["freeze", "pull"]; // no push
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "push", target, disp);
    eq("card not held: state unchanged", snap(s), before);
    eq("card not held: no broadcasts", disp.broadcasts.length, 0);
  }
  // Self-target.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    playerById(s, actor).handCards = ["push"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "push", actor, disp);
    eq("self-target: state unchanged", snap(s), before);
    eq("self-target: no broadcasts", disp.broadcasts.length, 0);
  }
  // Target does not exist.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    playerById(s, actor).handCards = ["push"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "push", "ghost-user", disp);
    eq("nonexistent target: state unchanged", snap(s), before);
    eq("nonexistent target: no broadcasts", disp.broadcasts.length, 0);
  }
  // Target already eliminated.
  {
    let s = startedMatch(["u1", "u2", "u3"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["push"];
    playerById(s, target).isAlive = false;
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "push", target, disp);
    eq("dead target: state unchanged", snap(s), before);
    eq("dead target: no broadcasts", disp.broadcasts.length, 0);
  }
  // One Power Card per turn: push after an earlier card use this turn is rejected.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["freeze", "push"];
    s = applyUseCard(s, actor, "freeze", target, makeDispatcher());
    eq("first use (freeze) succeeded", playerById(s, actor).hasUsedCardThisTurn, true);
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "push", target, disp);
    eq("push after the cap is hit: state unchanged", snap(s), before);
    eq("push after the cap is hit: no broadcasts", disp.broadcasts.length, 0);
  }
}

group("EEEE. Authority: a crafted 'steps' field is ignored — server always moves exactly PUSH_PULL_STEPS");
{
  let s = startedMatch(["u1", "u2"]);
  const actor = s.currentTurnUserId;
  const target = otherPlayer(s, actor);
  playerById(s, actor).handCards = ["push"];
  const startTile = playerById(s, target).currentTile;

  // Malicious payload attempts to force a much bigger jump than the card allows.
  const msg = message(context.OP_USE_CARD, presence(actor), { type: "useCard", cardType: "push", targetId: target, steps: 39, value: 39 });
  const disp = makeDispatcher();
  const r = loop(s, [msg], 1, disp);
  s = r ? r.state : s;

  eq("target moved by the server constant, not the client's 39",
    playerById(s, target).currentTile, context.computeDestination(startTile, context.PUSH_PULL_STEPS));
  check("card use still succeeded (extra fields are simply ignored, not rejected)",
    playerById(s, actor).handCards.indexOf("push") < 0);
}

// =============================================================================
// Feature 2.4 — Pull Card
// =============================================================================

group("FFFF. handleUseCard: pull happy path (movement backward + wrap, hand, flag, broadcasts)");
{
  let s = startedMatch(["u1", "u2"]);
  const actor = s.currentTurnUserId;
  const target = otherPlayer(s, actor);
  playerById(s, actor).handCards = ["pull", "freeze"];
  const startTile = playerById(s, target).currentTile;
  const actorStartTile = playerById(s, actor).currentTile;

  const disp = makeDispatcher();
  s = applyUseCard(s, actor, "pull", target, disp);

  eq("target moved backward exactly PUSH_PULL_STEPS (wrapping)",
    playerById(s, target).currentTile, context.computeDestination(startTile, -context.PUSH_PULL_STEPS));
  eq("pull removed from actor's hand", playerById(s, actor).handCards, ["freeze"]);
  eq("actor hasUsedCardThisTurn set", playerById(s, actor).hasUsedCardThisTurn, true);
  eq("actor did not move", playerById(s, actor).currentTile, actorStartTile);

  const cu = cardUsedPayload(disp);
  check("cardUsed broadcast present", cu !== null);
  eq("cardUsed cardType", cu.cardType, "pull");
  eq("cardUsed actorId", cu.actorId, actor);
  eq("cardUsed targetId", cu.targetId, target);

  eq("no diceResult (opcode 4) for a card-driven pull", disp.broadcasts.filter((b) => b.opcode === 4).length, 0);
  eq("no bombExploded (opcode 2) — bomb was never armed here", disp.broadcasts.filter((b) => b.opcode === 2).length, 0);
  const opcodes = disp.broadcasts.map((b) => b.opcode);
  eq("broadcast order: cardUsed(5) then matchState(1)", opcodes, [5, 1]);

  // Explicit backward wrap: tile 2 pulled 5 steps must land on 37, not go negative.
  let s2 = startedMatch(["u1", "u2"]);
  const actor2 = s2.currentTurnUserId;
  const target2 = otherPlayer(s2, actor2);
  playerById(s2, actor2).handCards = ["pull"];
  playerById(s2, target2).currentTile = 2;
  s2 = applyUseCard(s2, actor2, "pull", target2, makeDispatcher());
  eq("tile 2 pulled 5 -> wraps to 37", playerById(s2, target2).currentTile, 37);
}

group("GGGG. Pull never touches the counter and can never trigger an explosion (user ruling, extended 2026-08-21)");
{
  // Counter well below PUSH_PULL_STEPS: a dice-driven walk of 5 would detonate partway
  // through. Pull must leave it completely untouched regardless (same as Push).
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["pull"];
    context.armBomb(s, target, 3);
    const startTile = playerById(s, target).currentTile;
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "pull", target, disp);

    eq("counter completely unchanged", s.bomb.counterValue, 3);
    eq("bomb still active", s.bomb.isActive, true);
    eq("target still the holder (never detonated)", s.bomb.currentHolderUserId, target);
    check("target still alive", playerById(s, target).isAlive);
    eq("target still walked the full distance", playerById(s, target).currentTile, context.computeDestination(startTile, -context.PUSH_PULL_STEPS));
    eq("no bombExploded broadcast", disp.broadcasts.filter((b) => b.opcode === 2).length, 0);
  }
  // Synthetic edge case: counter already resting at the floor while still flagged active.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["pull"];
    context.armBomb(s, target, 0);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "pull", target, disp);
    eq("counter still exactly 0, not negative or reset", s.bomb.counterValue, 0);
    eq("bomb still flagged active (untouched)", s.bomb.isActive, true);
    check("target still alive", playerById(s, target).isAlive);
    eq("no bombExploded broadcast", disp.broadcasts.filter((b) => b.opcode === 2).length, 0);
  }
}

group("HHHH. Pull still applies bomb transfer per step (both directions, backward)");
{
  // Direction 1: target does NOT hold the bomb, gets pulled backward past the holder -> receives it.
  {
    let s = startedMatch(["u1", "u2", "u3"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    const holder = s.players.map((p) => p.userId).find((u) => u !== actor && u !== target);
    playerById(s, actor).handCards = ["pull"];
    context.armBomb(s, holder, 90);
    const startTile = playerById(s, target).currentTile;
    playerById(s, holder).currentTile = context.computeDestination(startTile, -3); // within the 5-step pull
    s = applyUseCard(s, actor, "pull", target, makeDispatcher());

    eq("target received the bomb mid-pull", s.bomb.currentHolderUserId, target);
    eq("target's hasBomb set", playerById(s, target).hasBomb, true);
    eq("former holder's hasBomb cleared", playerById(s, holder).hasBomb, false);
    eq("counter untouched by the transfer", s.bomb.counterValue, 90);
    eq("target still walked the full distance", playerById(s, target).currentTile, context.computeDestination(startTile, -context.PUSH_PULL_STEPS));
  }
  // Direction 2: target HOLDS the bomb, gets pulled backward past another player -> gives it away.
  {
    let s = startedMatch(["u1", "u2", "u3"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    const bystander = s.players.map((p) => p.userId).find((u) => u !== actor && u !== target);
    playerById(s, actor).handCards = ["pull"];
    context.armBomb(s, target, 90);
    const startTile = playerById(s, target).currentTile;
    playerById(s, bystander).currentTile = context.computeDestination(startTile, -3);
    s = applyUseCard(s, actor, "pull", target, makeDispatcher());

    eq("bomb transferred away from the pulled holder", s.bomb.currentHolderUserId, bystander);
    eq("bystander's hasBomb set", playerById(s, bystander).hasBomb, true);
    eq("target's hasBomb cleared", playerById(s, target).hasBomb, false);
    eq("counter untouched by the transfer", s.bomb.counterValue, 90);
  }
  // Direction 3: a single pull chains TWO transfers, mirroring Push's CCCC coverage.
  {
    let s = startedMatch(["u1", "u2", "u3", "u4"]);
    const actor = s.currentTurnUserId;
    const others = ["u1", "u2", "u3", "u4"].filter((id) => id !== actor);
    const target = others[0];
    const holderB = others[1];
    const holderC = others[2];
    playerById(s, actor).handCards = ["pull"];
    context.armBomb(s, holderB, 90);
    const startTile = playerById(s, target).currentTile;
    playerById(s, holderB).currentTile = context.computeDestination(startTile, -2); // target receives it on step 2
    playerById(s, holderC).currentTile = context.computeDestination(startTile, -4); // target gives it away on step 4
    s = applyUseCard(s, actor, "pull", target, makeDispatcher());

    eq("the bomb ends with the third player (chained through the pulled target)", s.bomb.currentHolderUserId, holderC);
    eq("the original holder no longer has it", playerById(s, holderB).hasBomb, false);
    eq("the pulled target no longer has it either (passed it along on a later step)", playerById(s, target).hasBomb, false);
    eq("exactly one holder flagged", s.players.filter((p) => p.hasBomb).length, 1);
    eq("counter untouched by either transfer", s.bomb.counterValue, 90);
  }
}

group("IIII. Authority: pull rejection matrix (no state change, no broadcast)");
{
  // Not the sender's turn.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const other = otherPlayer(s, actor);
    playerById(s, other).handCards = ["pull"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, other, "pull", actor, disp);
    eq("non-turn user: state unchanged", snap(s), before);
    eq("non-turn user: no broadcasts", disp.broadcasts.length, 0);
  }
  // Wrong phase: lobby.
  {
    let s = init().state;
    s = join(s, [presence("u1")]);
    s = join(s, [presence("u2")]);
    playerById(s, "u1").handCards = ["pull"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, "u1", "pull", "u2", disp);
    eq("lobby phase: state unchanged", snap(s), before);
    eq("lobby phase: no broadcasts", disp.broadcasts.length, 0);
  }
  // Wrong phase: ended.
  {
    let s = startedMatch(["u1", "u2"]);
    s.phase = "ended";
    const actor = s.currentTurnUserId;
    playerById(s, actor).handCards = ["pull"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "pull", otherPlayer(s, actor), disp);
    eq("ended phase: state unchanged", snap(s), before);
    eq("ended phase: no broadcasts", disp.broadcasts.length, 0);
  }
  // Eliminated sender.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["pull"];
    playerById(s, actor).isAlive = false; // force-eliminate (nothing does this in 2.4)
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "pull", target, disp);
    eq("dead sender: state unchanged", snap(s), before);
    eq("dead sender: no broadcasts", disp.broadcasts.length, 0);
  }
  // Sender does not hold the card.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["freeze", "push"]; // no pull
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "pull", target, disp);
    eq("card not held: state unchanged", snap(s), before);
    eq("card not held: no broadcasts", disp.broadcasts.length, 0);
  }
  // Self-target.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    playerById(s, actor).handCards = ["pull"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "pull", actor, disp);
    eq("self-target: state unchanged", snap(s), before);
    eq("self-target: no broadcasts", disp.broadcasts.length, 0);
  }
  // Target does not exist.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    playerById(s, actor).handCards = ["pull"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "pull", "ghost-user", disp);
    eq("nonexistent target: state unchanged", snap(s), before);
    eq("nonexistent target: no broadcasts", disp.broadcasts.length, 0);
  }
  // Target already eliminated.
  {
    let s = startedMatch(["u1", "u2", "u3"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["pull"];
    playerById(s, target).isAlive = false;
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "pull", target, disp);
    eq("dead target: state unchanged", snap(s), before);
    eq("dead target: no broadcasts", disp.broadcasts.length, 0);
  }
  // One Power Card per turn: pull after an earlier card use this turn is rejected.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["freeze", "pull"];
    s = applyUseCard(s, actor, "freeze", target, makeDispatcher());
    eq("first use (freeze) succeeded", playerById(s, actor).hasUsedCardThisTurn, true);
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "pull", target, disp);
    eq("pull after the cap is hit: state unchanged", snap(s), before);
    eq("pull after the cap is hit: no broadcasts", disp.broadcasts.length, 0);
  }
}

group("JJJJ. Authority: a crafted 'steps' field is ignored — server always moves exactly PUSH_PULL_STEPS (pull)");
{
  let s = startedMatch(["u1", "u2"]);
  const actor = s.currentTurnUserId;
  const target = otherPlayer(s, actor);
  playerById(s, actor).handCards = ["pull"];
  const startTile = playerById(s, target).currentTile;

  // Malicious payload attempts to force a much bigger jump than the card allows.
  const msg = message(context.OP_USE_CARD, presence(actor), { type: "useCard", cardType: "pull", targetId: target, steps: 39, value: 39 });
  const disp = makeDispatcher();
  const r = loop(s, [msg], 1, disp);
  s = r ? r.state : s;

  eq("target moved by the server constant, not the client's 39",
    playerById(s, target).currentTile, context.computeDestination(startTile, -context.PUSH_PULL_STEPS));
  check("card use still succeeded (extra fields are simply ignored, not rejected)",
    playerById(s, actor).handCards.indexOf("pull") < 0);
}

// =============================================================================
// Feature 2.5 — Timer Increase Card
// =============================================================================

group("KKKK. handleUseCard: timerIncrease happy path (counter, hand, flag, broadcasts)");
{
  let s = startedMatch(["u1", "u2"]);
  const actor = s.currentTurnUserId;
  playerById(s, actor).handCards = ["timerIncrease", "freeze"];
  context.armBomb(s, actor, 50);

  const disp = makeDispatcher();
  s = applyUseCard(s, actor, "timerIncrease", actor, disp);

  eq("counter increased by TIMER_INCREASE_AMOUNT", s.bomb.counterValue, 50 + context.TIMER_INCREASE_AMOUNT);
  eq("bomb still active", s.bomb.isActive, true);
  eq("timerIncrease removed from actor's hand", playerById(s, actor).handCards, ["freeze"]);
  eq("actor hasUsedCardThisTurn set", playerById(s, actor).hasUsedCardThisTurn, true);

  const cu = cardUsedPayload(disp);
  check("cardUsed broadcast present", cu !== null);
  eq("cardUsed cardType", cu.cardType, "timerIncrease");
  eq("cardUsed actorId", cu.actorId, actor);
  eq("cardUsed targetId (self)", cu.targetId, actor);

  eq("no diceResult (opcode 4) for a card-driven timerIncrease", disp.broadcasts.filter((b) => b.opcode === 4).length, 0);
  eq("no bombExploded (opcode 2) — increasing the counter can never detonate", disp.broadcasts.filter((b) => b.opcode === 2).length, 0);
  eq("broadcast order: cardUsed(5) then matchState(1)", disp.broadcasts.map((b) => b.opcode), [5, 1]);

  eq("TIMER_INCREASE_AMOUNT compiled to 10", context.TIMER_INCREASE_AMOUNT, 10);
}

group("LLLL. timerIncrease is a no-op on the counter when the bomb is inactive (still consumes the card)");
{
  let s = startedMatch(["u1", "u2"]);
  const actor = s.currentTurnUserId;
  playerById(s, actor).handCards = ["timerIncrease"];
  eq("baseline: bomb inert before the first 6", s.bomb, { currentHolderUserId: null, counterValue: 0, isActive: false });

  const disp = makeDispatcher();
  s = applyUseCard(s, actor, "timerIncrease", actor, disp);

  eq("counter still 0 (no bomb to increase)", s.bomb.counterValue, 0);
  eq("bomb still inactive", s.bomb.isActive, false);
  eq("card still consumed despite the no-op effect", playerById(s, actor).handCards, []);
  eq("actor hasUsedCardThisTurn still set", playerById(s, actor).hasUsedCardThisTurn, true);
  const cu = cardUsedPayload(disp);
  check("cardUsed broadcast still present", cu !== null);
  eq("broadcast order still cardUsed(5) then matchState(1)", disp.broadcasts.map((b) => b.opcode), [5, 1]);
}

group("MMMM. Authority: timerIncrease rejection matrix (no state change, no broadcast)");
{
  // Not the sender's turn.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const other = otherPlayer(s, actor);
    playerById(s, other).handCards = ["timerIncrease"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, other, "timerIncrease", other, disp);
    eq("non-turn user: state unchanged", snap(s), before);
    eq("non-turn user: no broadcasts", disp.broadcasts.length, 0);
  }
  // Wrong phase: lobby.
  {
    let s = init().state;
    s = join(s, [presence("u1")]);
    s = join(s, [presence("u2")]);
    playerById(s, "u1").handCards = ["timerIncrease"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, "u1", "timerIncrease", "u1", disp);
    eq("lobby phase: state unchanged", snap(s), before);
    eq("lobby phase: no broadcasts", disp.broadcasts.length, 0);
  }
  // Wrong phase: ended.
  {
    let s = startedMatch(["u1", "u2"]);
    s.phase = "ended";
    const actor = s.currentTurnUserId;
    playerById(s, actor).handCards = ["timerIncrease"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "timerIncrease", actor, disp);
    eq("ended phase: state unchanged", snap(s), before);
    eq("ended phase: no broadcasts", disp.broadcasts.length, 0);
  }
  // Eliminated sender.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    playerById(s, actor).handCards = ["timerIncrease"];
    playerById(s, actor).isAlive = false; // force-eliminate (nothing does this in 2.5)
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "timerIncrease", actor, disp);
    eq("dead sender: state unchanged", snap(s), before);
    eq("dead sender: no broadcasts", disp.broadcasts.length, 0);
  }
  // Sender does not hold the card.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    playerById(s, actor).handCards = ["freeze", "push"]; // no timerIncrease
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "timerIncrease", actor, disp);
    eq("card not held: state unchanged", snap(s), before);
    eq("card not held: no broadcasts", disp.broadcasts.length, 0);
  }
  // Other-player target: timerIncrease targets self only, unlike freeze/push/pull.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["timerIncrease"];
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "timerIncrease", target, disp);
    eq("other-player target: state unchanged", snap(s), before);
    eq("other-player target: no broadcasts", disp.broadcasts.length, 0);
  }
  // One Power Card per turn: timerIncrease after an earlier card use this turn is rejected.
  {
    let s = startedMatch(["u1", "u2"]);
    const actor = s.currentTurnUserId;
    const target = otherPlayer(s, actor);
    playerById(s, actor).handCards = ["freeze", "timerIncrease"];
    s = applyUseCard(s, actor, "freeze", target, makeDispatcher());
    eq("first use (freeze) succeeded", playerById(s, actor).hasUsedCardThisTurn, true);
    const before = snap(s);
    const disp = makeDispatcher();
    s = applyUseCard(s, actor, "timerIncrease", actor, disp);
    eq("timerIncrease after the cap is hit: state unchanged", snap(s), before);
    eq("timerIncrease after the cap is hit: no broadcasts", disp.broadcasts.length, 0);
  }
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
