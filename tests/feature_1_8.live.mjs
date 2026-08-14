// Feature 1.8 — LIVE integration test against a running Nakama (Docker).
// Turn advancement: a disconnected player's turn is skipped during real turn rotation,
// using an actual socket close (the only real trigger for connected:false — the deterministic
// harness can only hand-set it on state). Frozen-turn consumption (the other half of 1.8) is
// exercised exhaustively by the deterministic harness groups BB/PPP/QQQ instead: nothing
// client-facing can set isFrozen before the Freeze Card (Feature 2.2) ships, so there is no
// live trigger for it yet — this is a known, documented gap, not an oversight.
//
// Usage:  node tests/feature_1_8.live.mjs   (Nakama must be up on :7350 with the 1.8 bundle)

import { authDevice, connect, rpc, joinMatch, sendData, waitForState, dataMessages, playerOf, makeAsserter, sleep, OP } from "./nakamaClient.mjs";

const A = makeAsserter();
const open = [];

const latest = (c) => c.states[c.states.length - 1];
const clientOf = (clients, uid) => clients.find((c) => c.userId === uid);

async function main() {
  const stamp = Date.now();
  const dev = (n) => "ptb-1_8-live-" + stamp + "-" + n;

  async function startMatch(names) {
    const clients = [];
    for (const nm of names) {
      const a = await authDevice(dev(nm));
      const c = await connect(a.token, nm);
      open.push(c); clients.push(c);
    }
    const matchId = JSON.parse(await rpc(clients[0], "rpcCreateMatch")).matchId;
    for (const c of clients) await joinMatch(c, matchId);
    for (const c of clients) await waitForState(c, (s) => s.players.length === clients.length);
    clients.forEach((c) => sendData(c, matchId, OP.READY, { type: "ready" }));
    await waitForState(clients[0], (s) => s.phase === "playing");
    return { matchId, clients };
  }

  A.group("O0. A disconnected player's turn is skipped; rotation lands on the next connected player");
  {
    const { matchId, clients } = await startMatch(["o0-A", "o0-B", "o0-C"]);
    const started = latest(clients[0]);
    const order = started.turnOrderUserIds;
    const roller = started.currentTurnUserId;
    const idx = order.indexOf(roller);
    const victimId = order[(idx + 1) % order.length];
    const landsOnId = order[(idx + 2) % order.length];
    // Witness through the ROLLER's own socket — it's the one client guaranteed to stay
    // connected (the victim's socket is about to be closed).
    const rollerClient = clientOf(clients, roller);
    const victimClient = clientOf(clients, victimId);

    victimClient.ws.close(); // real disconnect -> matchLeave marks connected:false, slot retained
    const down = await waitForState(rollerClient, (s) => {
      const p = playerOf(s, victimId); return p && p.connected === false;
    }, 8000);
    A.check("disconnected victim's slot retained with connected:false", playerOf(down, victimId).connected === false);
    A.check("still 3 players (playing-phase disconnect retains the slot)", down.players.length === 3);

    const t0 = latest(rollerClient).lastUpdated;
    sendData(rollerClient, matchId, OP.ROLL_DICE, { type: "rollDice" });
    const after = await waitForState(rollerClient, (s) => s.lastUpdated > t0, 8000);
    A.check("turn skipped the disconnected player and landed on the next connected one",
      after.currentTurnUserId === landsOnId,
      "expected " + landsOnId + " got " + after.currentTurnUserId);
    const tc = dataMessages(rollerClient, OP.TURN_CHANGED).pop();
    A.check("turnChanged broadcast matches the skip-ahead target", !!tc && tc.currentPlayerId === landsOnId);
    A.check("disconnected victim untouched by the skip (still connected:false)",
      playerOf(after, victimId).connected === false);
  }

  A.group("O1. Two of three players disconnected: rotation wraps back to the sole connected player");
  {
    const { matchId, clients } = await startMatch(["o1-A", "o1-B", "o1-C"]);
    const started = latest(clients[0]);
    const order = started.turnOrderUserIds;
    const roller = started.currentTurnUserId;
    const idx = order.indexOf(roller);
    const otherIds = [order[(idx + 1) % order.length], order[(idx + 2) % order.length]];
    const rollerClient = clientOf(clients, roller); // sole client left connected

    otherIds.forEach((id) => clientOf(clients, id).ws.close());
    let downState = null;
    for (const id of otherIds) {
      downState = await waitForState(rollerClient, (s) => {
        const p = playerOf(s, id); return p && p.connected === false;
      }, 8000);
    }
    A.check("both other players retained but disconnected",
      otherIds.every((id) => playerOf(downState, id).connected === false));

    const t0 = latest(rollerClient).lastUpdated;
    sendData(rollerClient, matchId, OP.ROLL_DICE, { type: "rollDice" });
    const after = await waitForState(rollerClient, (s) => s.lastUpdated > t0, 8000);
    A.check("turn wraps back to the sole connected roller (their own turn back)",
      after.currentTurnUserId === roller,
      "expected " + roller + " got " + after.currentTurnUserId);
  }

  A.group("O2. A reconnected player is eligible again on the next rotation");
  {
    const { matchId, clients } = await startMatch(["o2-A", "o2-B", "o2-C"]);
    const started = latest(clients[0]);
    const order = started.turnOrderUserIds;
    const roller = started.currentTurnUserId;
    const idx = order.indexOf(roller);
    const victimId = order[(idx + 1) % order.length]; // next in line, not yet current-turn
    const rollerClient = clientOf(clients, roller);
    const victimClient = clientOf(clients, victimId);

    victimClient.ws.close();
    const down = await waitForState(rollerClient, (s) => {
      const p = playerOf(s, victimId); return p && p.connected === false;
    }, 8000);

    const reAuth = await authDevice(dev(victimClient.label)); // same userId, new session
    const reClient = await connect(reAuth.token, victimClient.label + "-re");
    open.push(reClient);
    await joinMatch(reClient, matchId);
    // waitForState's backward scan matches ANY historical state satisfying the predicate —
    // connected:true is also true for every state before the disconnect, so gate on
    // lastUpdated too or this resolves instantly against that stale pre-disconnect state.
    await waitForState(rollerClient, (s) => {
      const p = playerOf(s, victimId); return p && p.connected === true && s.lastUpdated > down.lastUpdated;
    }, 8000);

    // Roller (still the current-turn holder — nobody has rolled yet in this scenario) rolls;
    // since the reconnected victim is next in line and now connected, no skip is needed.
    const t0 = latest(rollerClient).lastUpdated;
    sendData(rollerClient, matchId, OP.ROLL_DICE, { type: "rollDice" });
    const after = await waitForState(rollerClient, (s) => s.lastUpdated > t0, 8000);
    A.check("rotation reaches the reconnected player on the very next turn",
      after.currentTurnUserId === victimId,
      "expected " + victimId + " got " + after.currentTurnUserId);
  }
}

main().then(() => finish()).catch((e) => { console.error("\nFATAL: " + (e && e.stack ? e.stack : e)); finish(1); });

function finish(forceCode) {
  open.forEach((c) => { try { c.ws.close(); } catch {} });
  const fails = A.summary("LIVE 1.8 RESULT");
  const code = forceCode != null ? forceCode : (fails > 0 ? 1 : 0);
  if (code === 0) console.log("ALL LIVE 1.8 SCENARIOS PASSED");
  setTimeout(() => process.exit(code), 200);
}
