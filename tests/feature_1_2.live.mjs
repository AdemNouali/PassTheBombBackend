// Feature 1.2 — LIVE integration test against a running Nakama (Docker).
// Match start (ready -> playing), random turn order, spawn tiles, and the
// PLAYING-phase reconnect + all-disconnected termination behaviours.
//
// Usage:  node tests/feature_1_2.live.mjs   (Nakama must be up on :7350)

import { authDevice, connect, rpc, joinMatch, sendData, waitForState, dataMessages, playerOf, makeAsserter, sleep, OP } from "./nakamaClient.mjs";

const A = makeAsserter();
const open = [];

async function main() {
  const stamp = Date.now();
  const dev = (n) => "ptb-1_2-live-" + stamp + "-" + n;

  // Auth `names` clients, host (names[0]) creates the match, everyone joins, and
  // we wait until each client sees the full roster.
  async function joinAll(names) {
    const clients = [];
    for (const nm of names) {
      const a = await authDevice(dev(nm));
      const c = await connect(a.token, nm);
      open.push(c); clients.push(c);
    }
    const matchId = JSON.parse(await rpc(clients[0], "rpcCreateMatch")).matchId;
    for (const c of clients) await joinMatch(c, matchId);
    for (const c of clients) await waitForState(c, (s) => s.players.length === clients.length);
    return { matchId, clients };
  }
  const readyAll = (clients, matchId) => clients.forEach((c) => sendData(c, matchId, OP.READY, { type: "ready" }));

  A.group("L0. Two players ready -> match starts (turn order + spawn + turnChanged)");
  {
    const { matchId, clients } = await joinAll(["g0-A", "g0-B"]);
    const [c1, c2] = clients;
    readyAll(clients, matchId);
    const s1 = await waitForState(c1, (s) => s.phase === "playing");
    const s2 = await waitForState(c2, (s) => s.phase === "playing");
    A.check("both clients see phase playing", s1.phase === "playing" && s2.phase === "playing");
    A.check("currentTurn is set and is one of the players",
      !!s1.currentTurnUserId && [c1.userId, c2.userId].indexOf(s1.currentTurnUserId) !== -1);
    A.check("turnOrder is a permutation of the 2 players",
      JSON.stringify([...s1.turnOrderUserIds].sort()) === JSON.stringify([c1.userId, c2.userId].sort()));
    A.check("spawn tiles by join order (0, 10)",
      playerOf(s1, c1.userId).currentTile === 0 && playerOf(s1, c2.userId).currentTile === 10);
    const tc1 = dataMessages(c1, OP.TURN_CHANGED).pop();
    const tc2 = dataMessages(c2, OP.TURN_CHANGED).pop();
    A.check("c1 received turnChanged matching currentTurn", !!tc1 && tc1.type === "turnChanged" && tc1.currentPlayerId === s1.currentTurnUserId);
    A.check("c2 received turnChanged matching currentTurn", !!tc2 && tc2.currentPlayerId === s1.currentTurnUserId);
    A.check("bomb still inactive (deferred to 1.4)", s1.bomb.isActive === false && s1.bomb.currentHolderUserId === null);

    // Authority: a ready AFTER start is ignored (no new broadcast).
    const before = c2.states.length;
    sendData(c1, matchId, OP.READY, { type: "ready" });
    await sleep(1500);
    A.check("post-start ready causes no new broadcast", c2.states.length === before, "grew by " + (c2.states.length - before));
  }

  A.group("L1. Four players ready -> spawn 0/10/20/30, full random turn order");
  {
    const { matchId, clients } = await joinAll(["g1-A", "g1-B", "g1-C", "g1-D"]);
    readyAll(clients, matchId);
    // Wait for EVERY client to observe the started state. The server sends turnChanged (3)
    // before matchState (1) on each socket, so once a client has the playing state its
    // turnChanged has already arrived — making the turnChanged check below race-free.
    const states = [];
    for (const c of clients) states.push(await waitForState(c, (st) => st.phase === "playing"));
    const s = states[3];
    A.check("phase playing", s.phase === "playing");
    const tiles = clients.map((c) => playerOf(s, c.userId).currentTile);
    A.check("spawn tiles 0/10/20/30 by join order", JSON.stringify(tiles) === JSON.stringify([0, 10, 20, 30]));
    A.check("turnOrder is a permutation of all 4",
      JSON.stringify([...s.turnOrderUserIds].sort()) === JSON.stringify(clients.map((c) => c.userId).sort()));
    let allGotTc = true;
    for (const c of clients) { const tc = dataMessages(c, OP.TURN_CHANGED).pop(); if (!tc || tc.currentPlayerId !== s.currentTurnUserId) allGotTc = false; }
    A.check("all 4 clients received a matching turnChanged", allGotTc);
  }

  A.group("L2. Reconnect to the SAME match in PLAYING preserves the slot");
  {
    const { matchId, clients } = await joinAll(["g2-A", "g2-B"]);
    const [c1, c2] = clients;
    readyAll(clients, matchId);
    const started = await waitForState(c2, (s) => s.phase === "playing");
    const turn0 = started.currentTurnUserId;
    const c1Tile = playerOf(started, c1.userId).currentTile;

    c1.ws.close(); // drop mid-game
    const sDown = await waitForState(c2, (s) => { const p = playerOf(s, c1.userId); return p && p.connected === false; }, 8000);
    A.check("dropped slot retained (connected:false)", !!playerOf(sDown, c1.userId) && playerOf(sDown, c1.userId).connected === false);
    A.check("still 2 players while playing (not removed)", sDown.players.length === 2);

    const reAuth = await authDevice(dev("g2-A")); // same userId, new session
    A.check("reconnect uses same userId", reAuth.userId === c1.userId);
    const c1re = await connect(reAuth.token, "g2-A-re"); open.push(c1re);
    let err = null; try { await joinMatch(c1re, matchId); } catch (e) { err = e.message; }
    A.check("playing-phase reconnect accepted", err === null, err || "");
    const sBack = await waitForState(c2, (s) => { const p = playerOf(s, c1.userId); return p && p.connected === true; }, 8000);
    A.check("reconnected (connected:true), no duplicate (still 2)", sBack.players.length === 2 && playerOf(sBack, c1.userId).connected === true);
    A.check("turn preserved across reconnect", sBack.currentTurnUserId === turn0);
    A.check("spawn tile preserved across reconnect", playerOf(sBack, c1.userId).currentTile === c1Tile);
  }

  A.group("L3. PLAYING all-disconnected -> match terminates (probe-join fails)");
  {
    const { matchId, clients } = await joinAll(["g3-A", "g3-B"]);
    readyAll(clients, matchId);
    await waitForState(clients[1], (s) => s.phase === "playing");
    clients.forEach((c) => { try { c.ws.close(); } catch {} });
    await sleep(3500); // leaves + next tick -> all-disconnected -> terminate
    const fAuth = await authDevice(dev("g3-F")); const F = await connect(fAuth.token, "g3-F"); open.push(F);
    let err = null; try { await joinMatch(F, matchId); } catch (e) { err = e.message; }
    A.check("probe-join into terminated match fails", err !== null, "join unexpectedly succeeded");
    console.log("    (info) probe-join error: " + (err || "<none>"));
  }

  A.group("L4. Leaving the lobby holdout completes the ready set and starts");
  {
    const { matchId, clients } = await joinAll(["g4-A", "g4-B", "g4-C"]);
    const [a, b, c] = clients;
    sendData(a, matchId, OP.READY, { type: "ready" });
    sendData(b, matchId, OP.READY, { type: "ready" });
    const sReady = await waitForState(b, (s) => playerOf(s, a.userId).ready && playerOf(s, b.userId).ready);
    A.check("not started while non-ready holdout is present", sReady.phase === "lobby");
    c.ws.close(); // holdout leaves the lobby -> removed -> remaining are all ready
    const s = await waitForState(b, (st) => st.phase === "playing", 8000);
    A.check("match started after holdout left", s.phase === "playing");
    A.check("started with the 2 remaining (holdout gone)", s.players.length === 2 && !playerOf(s, c.userId));
  }

  A.group("L5. New player cannot join after the match has started");
  {
    const { matchId, clients } = await joinAll(["g5-A", "g5-B"]);
    readyAll(clients, matchId);
    await waitForState(clients[1], (s) => s.phase === "playing");
    const lateAuth = await authDevice(dev("g5-LATE"));
    const late = await connect(lateAuth.token, "g5-LATE"); open.push(late);
    let err = null; try { await joinMatch(late, matchId); } catch (e) { err = e.message; }
    A.check("late join rejected after start", err !== null, "join unexpectedly succeeded");
    A.check("reject reason mentions already started", !!err && /started/i.test(err), err || "");
  }

  A.group("L6. Two concurrent matches stay isolated (no cross-match bleed)");
  {
    const m1 = await joinAll(["g6-A", "g6-B"]);
    const m2 = await joinAll(["g6-C", "g6-D", "g6-E"]);
    A.check("the two matches have distinct ids", m1.matchId !== m2.matchId);
    const m1ids = m1.clients.map((c) => c.userId);
    const m2ids = m2.clients.map((c) => c.userId);

    readyAll(m1.clients, m1.matchId); // start m1 only
    const s1 = await waitForState(m1.clients[1], (s) => s.phase === "playing");
    const s2 = await waitForState(m2.clients[0], (s) => s.players.length === 3);
    A.check("m1 started with exactly its 2 players", s1.phase === "playing" && s1.players.length === 2);
    A.check("m1 contains only its own users", s1.players.every((p) => m1ids.includes(p.userId)));
    A.check("m2 unaffected: still lobby with its 3", s2.phase === "lobby" && s2.players.length === 3);
    A.check("m2 contains only its own users", s2.players.every((p) => m2ids.includes(p.userId)));

    readyAll(m2.clients, m2.matchId); // now start m2
    const s2b = await waitForState(m2.clients[2], (s) => s.phase === "playing");
    A.check("m2 started with its 3 players", s2b.phase === "playing" && s2b.players.length === 3);
    const s1latest = m1.clients[1].states[m1.clients[1].states.length - 1];
    A.check("m1 still exactly 2 players (no bleed from m2)", s1latest.players.length === 2 && s1latest.players.every((p) => m1ids.includes(p.userId)));
  }
}

main().then(() => finish()).catch((e) => { console.error("\nFATAL: " + (e && e.stack ? e.stack : e)); finish(1); });

function finish(forceCode) {
  open.forEach((c) => { try { c.ws.close(); } catch {} });
  const fails = A.summary("LIVE 1.2 RESULT");
  const code = forceCode != null ? forceCode : (fails > 0 ? 1 : 0);
  if (code === 0) console.log("ALL LIVE 1.2 SCENARIOS PASSED");
  setTimeout(() => process.exit(code), 200);
}
