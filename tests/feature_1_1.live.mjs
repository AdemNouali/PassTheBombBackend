// Feature 1.1 — LIVE integration test against a running Nakama (Docker).
// Lobby join/capacity/authority + (phase-aware) lobby-disconnect behaviour.
// Reconnect-to-same-match and termination are PLAYING-phase concerns and live in
// feature_1_2.live.mjs now that a match can actually start.
//
// Usage:  node tests/feature_1_1.live.mjs   (Nakama must be up on :7350)

import { HTTP, authDevice, connect, rpc, joinMatch, sendData, waitForState, playerOf, makeAsserter, sleep, OP } from "./nakamaClient.mjs";

const A = makeAsserter();
const open = [];

async function main() {
  const stamp = Date.now();
  const dev = (n) => "ptb-1_1-live-" + stamp + "-" + n; // unique per run -> no account collisions

  A.group("S0. Health");
  {
    const h = await fetch(HTTP + "/healthcheck");
    A.check("GET /healthcheck is 200", h.status === 200, "got " + h.status);
  }

  A.group("S1. Auth, rpcHealthcheck, create & join (host A)");
  const aAuth = await authDevice(dev("A"));
  const host = await connect(aAuth.token, "A"); open.push(host);
  {
    const payload = await rpc(host, "rpcHealthcheck");
    A.check("rpcHealthcheck success:true", payload && JSON.parse(payload).success === true);
  }
  const matchId = JSON.parse(await rpc(host, "rpcCreateMatch")).matchId;
  A.check("rpcCreateMatch returned a matchId", typeof matchId === "string" && matchId.length > 0, matchId);
  await joinMatch(host, matchId);
  {
    const s = await waitForState(host, (s) => s.players.length === 1 && playerOf(s, host.userId));
    A.check("host sees itself in state", !!playerOf(s, host.userId));
    A.check("phase is lobby", s.phase === "lobby");
    const p = playerOf(s, host.userId);
    A.check("host connected/alive/tile0/not-ready", p.connected === true && p.isAlive === true && p.currentTile === 0 && p.ready === false);
  }

  A.group("S2. Second player B joins -> both see 2");
  const bAuth = await authDevice(dev("B"));
  const B = await connect(bAuth.token, "B"); open.push(B);
  await joinMatch(B, matchId);
  {
    const sB = await waitForState(B, (s) => s.players.length === 2);
    const sA = await waitForState(host, (s) => s.players.length === 2);
    A.check("B sees 2 players", sB.players.length === 2);
    A.check("A received an updated broadcast with 2 players", sA.players.length === 2);
    A.check("both A and B present in B's view", !!playerOf(sB, host.userId) && !!playerOf(sB, B.userId));
  }

  A.group("S3. Duplicate active session (same userId, new session) rejected");
  {
    const aAuth2 = await authDevice(dev("A")); // same deviceId -> same userId
    const A2 = await connect(aAuth2.token, "A2"); open.push(A2);
    let err = null;
    try { await joinMatch(A2, matchId); } catch (e) { err = e.message; }
    A.check("second active session rejected", err !== null, "join unexpectedly succeeded");
    A.check("reject reason is 'Already in match'", !!err && /Already in match/i.test(err), err || "");
    try { A2.ws.close(); } catch {}
  }

  A.group("S4. Fill to 4 players");
  const cAuth = await authDevice(dev("C")); const C = await connect(cAuth.token, "C"); open.push(C);
  const dAuth = await authDevice(dev("D")); const D = await connect(dAuth.token, "D"); open.push(D);
  await joinMatch(C, matchId);
  await joinMatch(D, matchId);
  {
    const s = await waitForState(D, (s) => s.players.length === 4);
    A.check("4 players in match", s.players.length === 4);
    A.check("all 4 connected", s.players.every((p) => p.connected === true));
    await waitForState(host, (s) => s.players.length === 4);
    A.check("host A also sees 4", true);
  }

  A.group("S5. Capacity: 5th player rejected (match full)");
  {
    const eAuth = await authDevice(dev("E")); const E = await connect(eAuth.token, "E"); open.push(E);
    let err = null;
    try { await joinMatch(E, matchId); } catch (e) { err = e.message; }
    A.check("5th join rejected", err !== null, "join unexpectedly succeeded");
    A.check("reject reason mentions full", !!err && /full/i.test(err), err || "");
    try { E.ws.close(); } catch {}
  }

  A.group("S6. Authority: no-op opcodes (10/11/12) cause NO broadcast");
  {
    const before = B.states.length;
    sendData(host, matchId, OP.ROLL_DICE, { type: "rollDice" });
    sendData(host, matchId, OP.USE_CARD, { type: "useCard", cardType: "freeze", targetId: B.userId });
    sendData(host, matchId, OP.END_TURN, { type: "endTurn" });
    await sleep(1800); // > one 1Hz tick
    A.check("B received no new matchState after no-op opcodes", B.states.length === before, "grew by " + (B.states.length - before));
  }

  A.group("S7. Phase-aware LOBBY disconnect removes the slot; rejoin is fresh");
  {
    // C drops while still in the lobby -> removed entirely (nothing to reconnect to pre-game).
    C.ws.close();
    const sGone = await waitForState(B, (s) => s.players.length === 3 && !playerOf(s, C.userId), 8000);
    A.check("B sees roster shrink to 3 (C removed)", sGone.players.length === 3 && !playerOf(sGone, C.userId));

    // C comes back: a lobby return is just a fresh join (new slot, ready reset).
    const cAuth2 = await authDevice(dev("C")); // same userId
    const C2 = await connect(cAuth2.token, "C2"); open.push(C2);
    let err = null;
    try { await joinMatch(C2, matchId); } catch (e) { err = e.message; }
    A.check("lobby rejoin accepted as fresh join", err === null, err || "");
    const sBack = await waitForState(B, (s) => s.players.length === 4 && !!playerOf(s, C.userId), 8000);
    A.check("roster back to 4 with C present & connected", sBack.players.length === 4 && playerOf(sBack, C.userId).connected === true);
  }
}

main().then(() => finish()).catch((e) => { console.error("\nFATAL: " + (e && e.stack ? e.stack : e)); finish(1); });

function finish(forceCode) {
  open.forEach((c) => { try { c.ws.close(); } catch {} });
  const fails = A.summary("LIVE 1.1 RESULT");
  const code = forceCode != null ? forceCode : (fails > 0 ? 1 : 0);
  if (code === 0) console.log("ALL LIVE 1.1 SCENARIOS PASSED");
  setTimeout(() => process.exit(code), 200);
}
