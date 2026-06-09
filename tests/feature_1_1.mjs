// Live integration + authority tests for Feature 1.1 (Match Initialization).
// Connects real Nakama clients to the local Docker server and asserts the
// authoritative match-state behaviour. Run with: npm run test:1.1
//
// Covers (per Docs/TESTING_STRATEGY.md):
//   Integration : create match; 2/3/4 clients join and appear in each other's state
//   Authority   : 5th join rejected (capacity); duplicate join by a connected user
//                 rejected; unknown opcodes (10/11/12) ignored with no state change;
//                 disconnected slot still counts toward capacity
//   Isolation   : two matches keep separate rosters / state
//   Network     : leave retains the slot; same-socket reconnect; fresh-session
//                 reconnect; match terminates when the last player leaves;
//                 empty (never-joined) match is reaped after the grace period

import { createRequire } from "module";
const require = createRequire(import.meta.url);
const { Client } = require("@heroiclabs/nakama-js");

const HOST = "127.0.0.1";
const PORT = "7350";
const USE_SSL = false;
const SERVER_KEY = "defaultkey";

const OP_MATCH_STATE = 1;
const OP_ROLL_DICE = 10;
const OP_USE_CARD = 11;
const OP_END_TURN = 12;

// Must match EMPTY_MATCH_GRACE_TICKS on the server (Types.ts), at tickRate 1/sec.
const EMPTY_MATCH_GRACE_SEC = 30;

const results = [];
function check(name, cond, detail = "") {
  const pass = !!cond;
  results.push({ name, pass });
  console.log(`${pass ? "PASS" : "FAIL"} | ${name}${detail ? "  ::  " + detail : ""}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitFor(predicate, timeoutMs = 5000, interval = 50) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return true; // await supports both sync and async predicates
    await sleep(interval);
  }
  return false;
}

function decodeData(data) {
  const text = typeof data === "string" ? data : new TextDecoder().decode(data);
  return JSON.parse(text);
}

// HTTP-only client (no socket) used to create matches and list them; survives
// socket disconnects so it can be used during the termination checks.
async function makeApi(label) {
  const client = new Client(SERVER_KEY, HOST, PORT, USE_SSL);
  const session = await client.authenticateDevice("passthebomb-test-" + label, true);
  return { client, session };
}

async function createMatch(api) {
  const r = await api.client.rpc(api.session, "rpcCreateMatch", {});
  let p = r.payload;
  if (typeof p === "string") p = JSON.parse(p);
  return p.matchId;
}

async function connectPlayer(label) {
  const client = new Client(SERVER_KEY, HOST, PORT, USE_SSL);
  const session = await client.authenticateDevice("passthebomb-test-" + label, true);
  const socket = client.createSocket(USE_SSL, false);
  const p = { label, client, session, socket, userId: session.user_id, states: [], latest: null };
  socket.onmatchdata = (md) => {
    if (Number(md.op_code) === OP_MATCH_STATE) {
      const msg = decodeData(md.data);
      p.latest = msg.state;
      p.states.push(msg.state);
    }
  };
  await socket.connect(session, false);
  return p;
}

const playerCountIs = (p, n) => () => p.latest !== null && p.latest.players.length === n;
const findInState = (state, userId) => state.players.find((pl) => pl.userId === userId);

async function expectJoinRejected(socket, matchId) {
  try {
    await socket.joinMatch(matchId);
    return null; // unexpectedly accepted
  } catch (err) {
    return (err && (err.message || JSON.stringify(err))) || "rejected";
  }
}

async function main() {
  const api = await makeApi("api");
  const open = []; // sockets to clean up
  try {
    // ============ Integration: create + sequential joins ==================
    const matchId = await createMatch(api);
    check("rpcCreateMatch returns a matchId", !!matchId, matchId);

    const a = await connectPlayer("A"); open.push(a);
    await a.socket.joinMatch(matchId);
    check("Host A sees matchState after joining (1 player)", await waitFor(playerCountIs(a, 1)));

    const b = await connectPlayer("B"); open.push(b);
    await b.socket.joinMatch(matchId);
    check("2 players join — A and B both see 2 players",
      (await waitFor(playerCountIs(a, 2))) && (await waitFor(playerCountIs(b, 2))));

    const c = await connectPlayer("C"); open.push(c);
    await c.socket.joinMatch(matchId);
    check("3 players join — all three see 3 players",
      (await waitFor(playerCountIs(a, 3))) && (await waitFor(playerCountIs(b, 3))) && (await waitFor(playerCountIs(c, 3))));

    const d = await connectPlayer("D"); open.push(d);
    await d.socket.joinMatch(matchId);
    check("4 players join — all four see 4 players",
      (await waitFor(playerCountIs(a, 4))) && (await waitFor(playerCountIs(b, 4))) &&
      (await waitFor(playerCountIs(c, 4))) && (await waitFor(playerCountIs(d, 4))));

    const st = a.latest;
    check("All four userIds present in state", [a, b, c, d].every((pp) => !!findInState(st, pp.userId)));
    check("Each player initial fields correct (connected/alive/tile0/noBomb/noCards)",
      st.players.every((pl) =>
        pl.connected === true && pl.isAlive === true && pl.currentTile === 0 &&
        pl.hasBomb === false && pl.isFrozen === false && Array.isArray(pl.handCards) && pl.handCards.length === 0));
    check("phase is 'lobby'", st.phase === "lobby", st.phase);
    check("bomb inactive, no holder, counter 0",
      st.bomb && st.bomb.isActive === false && st.bomb.currentHolderUserId === null && st.bomb.counterValue === 0);
    check("no turn order assigned yet (1.1 scope)",
      st.currentTurnUserId === null && Array.isArray(st.turnOrderUserIds) && st.turnOrderUserIds.length === 0);

    // ============ Authority: capacity (5th distinct player) ===============
    const e = await connectPlayer("E"); open.push(e);
    const fullMsg = await expectJoinRejected(e.socket, matchId);
    check("5th distinct player rejected (MAX_PLAYERS=4)", !!fullMsg, fullMsg || "(accepted!)");
    check("Reject reason is 'Match is full'", typeof fullMsg === "string" && fullMsg.includes("Match is full"), fullMsg);
    check("State still shows exactly 4 players after rejected join", a.latest.players.length === 4);

    // ============ Authority: duplicate join by a CONNECTED user ===========
    const aDup = await connectPlayer("A"); open.push(aDup); // same device/userId as A, 2nd socket
    const dupMsg = await expectJoinRejected(aDup.socket, matchId);
    check("Duplicate join by already-connected user rejected", !!dupMsg, dupMsg || "(accepted!)");
    check("Reject reason is 'Already in match'", typeof dupMsg === "string" && dupMsg.includes("Already in match"), dupMsg);
    check("Still exactly 4 players after duplicate-join attempt", a.latest.players.length === 4);

    // ============ Authority: unknown opcodes ignored (10, 11, 12) =========
    const broadcastsBefore = a.states.length;
    await b.socket.sendMatchState(matchId, OP_ROLL_DICE, JSON.stringify({ type: "rollDice" }));
    await b.socket.sendMatchState(matchId, OP_USE_CARD, JSON.stringify({ type: "useCard", cardType: "freeze", targetId: c.userId }));
    await b.socket.sendMatchState(matchId, OP_END_TURN, JSON.stringify({ type: "endTurn" }));
    await sleep(1500); // several server ticks
    check("Unknown opcodes 10/11/12 trigger no state broadcast", a.states.length === broadcastsBefore,
      `broadcasts before=${broadcastsBefore} after=${a.states.length}`);
    check("State unchanged after invalid messages (still 4 connected players)",
      a.latest.players.length === 4 && a.latest.players.every((pl) => pl.connected === true));

    // ============ Isolation: a second match has its own roster ============
    const matchId2 = await createMatch(api);
    check("Second match id differs from first", matchId2 !== matchId, matchId2);
    const iso = await connectPlayer("ISO"); open.push(iso);
    await iso.socket.joinMatch(matchId2);
    check("Match 2 has exactly 1 player after one join", await waitFor(playerCountIs(iso, 1)));
    check("Match 2 roster is isolated (no match-1 players leaked in)",
      iso.latest.players.length === 1 && iso.latest.players[0].userId === iso.userId &&
      ![a, b, c, d].some((pp) => findInState(iso.latest, pp.userId)));
    check("Match 1 still intact (4 players) after match 2 created", a.latest.players.length === 4);

    // ============ Authority: concurrent join burst cannot exceed capacity =
    const capMatch = await createMatch(api);
    const capObs = await connectPlayer("Cap0"); open.push(capObs); // stable observer, joins first
    await capObs.socket.joinMatch(capMatch);
    await waitFor(playerCountIs(capObs, 1));
    const rushers = [];
    for (let i = 1; i <= 5; i++) { const r = await connectPlayer("Cap" + i); open.push(r); rushers.push(r); }
    // Fire all 5 joins at once so they land in the same server tick.
    await Promise.all(rushers.map((r) => r.socket.joinMatch(capMatch).catch(() => {})));
    await sleep(1800); // let the join batch + any over-capacity kicks settle
    check("Concurrent join burst never exceeds MAX_PLAYERS (exactly 4)",
      capObs.latest.players.length === 4, "players=" + capObs.latest.players.length);
    check("No duplicate userIds after concurrent burst",
      new Set(capObs.latest.players.map((p) => p.userId)).size === capObs.latest.players.length);
    for (const r of rushers) { try { r.socket.disconnect(true); } catch (_) {} }
    try { capObs.socket.disconnect(true); } catch (_) {}

    // ============ Isolation: MANY matches created at the same time =========
    // Create several matches concurrently, populate each with a DISTINCT roster
    // of a DISTINCT size, joining them all at once, then verify every match
    // holds exactly its own players/data and nothing bleeds across matches.
    const sizes = [1, 2, 3, 4]; // match m gets sizes[m] distinct players
    const createdIds = await Promise.all(sizes.map(() => createMatch(api)));
    check("Concurrent createMatch returns N distinct match ids",
      new Set(createdIds).size === sizes.length, createdIds.join(", "));

    const perMatch = [];
    for (let m = 0; m < sizes.length; m++) {
      const ps = [];
      for (let j = 0; j < sizes[m]; j++) { const p = await connectPlayer("M" + m + "P" + j); open.push(p); ps.push(p); }
      perMatch.push({ matchId: createdIds[m], players: ps });
    }

    // Fire EVERY join across ALL matches simultaneously.
    const allJoins = [];
    for (const mm of perMatch) for (const p of mm.players) allJoins.push(p.socket.joinMatch(mm.matchId).catch(() => {}));
    await Promise.all(allJoins);
    await sleep(1800);

    // Each match must hold exactly its own roster (correct size + exact userIds,
    // no foreign players), checked from the perspective of one of its members.
    let isoOk = true, isoDetail = "";
    for (let m = 0; m < perMatch.length; m++) {
      const mm = perMatch[m];
      const expected = new Set(mm.players.map((p) => p.userId));
      const got = new Set((mm.players[0].latest ? mm.players[0].latest.players : []).map((p) => p.userId));
      const sizeOk = mm.players[0].latest && mm.players[0].latest.players.length === sizes[m];
      const setOk = got.size === expected.size && [...expected].every((id) => got.has(id));
      const noForeign = [...got].every((id) => expected.has(id));
      if (!sizeOk || !setOk || !noForeign) {
        isoOk = false;
        isoDetail = `match ${m} expected size ${sizes[m]}, got ${mm.players[0].latest ? mm.players[0].latest.players.length : "none"}`;
        break;
      }
    }
    check("Each concurrent match holds exactly its own roster (size + ids, no bleed)", isoOk, isoDetail);

    // Cross-view: every individual player sees ONLY its own match's roster.
    let crossOk = true;
    for (const mm of perMatch) {
      const expected = new Set(mm.players.map((x) => x.userId));
      for (const p of mm.players) {
        const ids = new Set((p.latest ? p.latest.players : []).map((x) => x.userId));
        if (ids.size !== expected.size || ![...expected].every((id) => ids.has(id))) { crossOk = false; break; }
      }
      if (!crossOk) break;
    }
    check("Every player sees only their own match's data (no cross-match leak)", crossOk);

    for (const mm of perMatch) for (const p of mm.players) { try { p.socket.disconnect(true); } catch (_) {} }

    // ============ Network: leave retains slot; capacity still counts it ====
    await d.socket.leaveMatch(matchId);
    check("After D leaves, slot retained with connected:false",
      await waitFor(() => { const pl = findInState(a.latest, d.userId); return pl && pl.connected === false; }));
    check("Still 4 player slots after leave (not removed)", a.latest.players.length === 4);

    const frank = await connectPlayer("Frank"); open.push(frank); // new distinct user
    const stillFullMsg = await expectJoinRejected(frank.socket, matchId);
    check("New player rejected while a disconnected slot is retained (slot counts)",
      typeof stillFullMsg === "string" && stillFullMsg.includes("Match is full"), stillFullMsg || "(accepted!)");

    // ============ Network: same-socket reconnect =========================
    await d.socket.joinMatch(matchId);
    check("D reconnects (same socket) — slot re-activated to connected:true",
      await waitFor(() => { const pl = findInState(a.latest, d.userId); return pl && pl.connected === true; }));
    check("Still exactly 4 players after same-socket reconnect (no duplicate)", a.latest.players.length === 4);

    // ============ Network: fresh-session reconnect =======================
    d.socket.disconnect(true); // drop the socket entirely
    check("After D's socket drops, slot goes connected:false again",
      await waitFor(() => { const pl = findInState(a.latest, d.userId); return pl && pl.connected === false; }));
    const d2 = await connectPlayer("D"); open.push(d2); // brand new socket + session, same userId
    await d2.socket.joinMatch(matchId);
    check("D reconnects on a FRESH session — slot re-activated to connected:true",
      await waitFor(() => { const pl = findInState(a.latest, d2.userId); return pl && pl.connected === true; }));
    check("Still exactly 4 players after fresh-session reconnect (no duplicate)",
      a.latest.players.length === 4 && a.latest.players.filter((pl) => pl.userId === d2.userId).length === 1);

    // ============ Network: match terminates when last player leaves =======
    // Verified behaviourally: after everyone disconnects, the match should be
    // reaped (all-disconnected path) so a fresh join attempt fails. (listMatches
    // can't be used here — it does not return 0-player authoritative matches.)
    for (const p of [a, b, c, d2]) { try { p.socket.disconnect(true); } catch (_) {} }
    try { iso.socket.disconnect(true); } catch (_) {} // match 2 cleanup
    await sleep(2500); // allow the all-disconnected termination tick
    const term1 = await connectPlayer("Term1"); open.push(term1);
    const term1Msg = await expectJoinRejected(term1.socket, matchId);
    check("Match 1 terminates after all players disconnect (join now fails)", !!term1Msg, term1Msg || "(still alive!)");

    // ============ Lifecycle: empty (never-joined) match is reaped =========
    // Alive before grace: a freshly created, unjoined match is joinable.
    const ghostAlive = await createMatch(api);
    const ghostProbeA = await connectPlayer("GhostA"); open.push(ghostProbeA);
    let joinedAlive = false;
    try { await ghostProbeA.socket.joinMatch(ghostAlive); joinedAlive = true; } catch (_) {}
    check("Freshly-created match is alive/joinable before grace", joinedAlive);
    try { ghostProbeA.socket.disconnect(true); } catch (_) {}

    // Reaped after grace: a never-joined match should be gone (join fails).
    const ghostReap = await createMatch(api);
    console.log(`...waiting ~${EMPTY_MATCH_GRACE_SEC + 6}s for the empty-match grace to elapse...`);
    await sleep((EMPTY_MATCH_GRACE_SEC + 6) * 1000);
    const ghostProbeR = await connectPlayer("GhostR"); open.push(ghostProbeR);
    const reapMsg = await expectJoinRejected(ghostProbeR.socket, ghostReap);
    check("Empty (never-joined) match reaped after grace (join now fails)", !!reapMsg, reapMsg || "(still joinable — leak!)");
  } finally {
    for (const p of open) { try { p.socket.disconnect(true); } catch (_) {} }
  }

  // ============ Summary ======================================================
  const passed = results.filter((r) => r.pass).length;
  const total = results.length;
  console.log("\n==================== SUMMARY ====================");
  console.log(`${passed}/${total} checks passed`);
  const failed = results.filter((r) => !r.pass);
  if (failed.length) { console.log("FAILED:"); for (const f of failed) console.log("  - " + f.name); }
  console.log("================================================");
  process.exit(failed.length === 0 ? 0 : 1);
}

main().catch((err) => {
  console.error("FATAL test error:", err);
  process.exit(2);
});
