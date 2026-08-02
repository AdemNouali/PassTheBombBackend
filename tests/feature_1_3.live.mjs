// Feature 1.3 — LIVE integration + authority test against a running Nakama (Docker).
// Dice roll (server RNG 1–6), step movement with wrapping, diceResult (opcode 4) +
// matchState (opcode 1) + turnChanged (opcode 3) flow, and minimal turn rotation.
//
// Usage:  node tests/feature_1_3.live.mjs   (Nakama must be up on :7350 with the 1.3 bundle)

import { authDevice, connect, rpc, joinMatch, sendData, waitForState, dataMessages, playerOf, makeAsserter, sleep, OP } from "./nakamaClient.mjs";

const A = makeAsserter();
const open = [];

async function main() {
  const stamp = Date.now();
  const dev = (n) => "ptb-1_3-live-" + stamp + "-" + n;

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
  const clientOf = (clients, uid) => clients.find((c) => c.userId === uid);

  A.group("L0. Current-turn player rolls -> diceResult, movement, turn advances (4/1/3)");
  {
    const { matchId, clients } = await joinAll(["r0-A", "r0-B"]);
    const [c1, c2] = clients;
    readyAll(clients, matchId);
    const started = await waitForState(c1, (s) => s.phase === "playing");
    const roller = started.currentTurnUserId;
    const rc = clientOf(clients, roller);
    const oc = roller === c1.userId ? c2 : c1; // the other client
    const other = oc.userId;
    const startTile = playerOf(started, roller).currentTile;

    sendData(rc, matchId, OP.ROLL_DICE, { type: "rollDice" });

    // Wait for the advanced state on BOTH sockets. Each socket receives its diceResult (4)
    // before its matchState (1), so once a socket shows the advanced turn its diceResult is
    // already in hand — reading it is race-free. turnChanged (3) is different: handleRollDice's
    // broadcast order is 4 -> 1 -> 3 -> 1, so the FIRST matchState already carries the new
    // currentTurnUserId and can satisfy the predicate below before turnChanged (3) itself has
    // arrived on the wire — settle briefly before reading it (same pattern as the rollAny
    // helper in feature_1_6.live.mjs).
    const moved = await waitForState(rc, (s) => s.currentTurnUserId === other, 8000);
    await waitForState(oc, (s) => s.currentTurnUserId === other, 8000);
    await sleep(250);
    const dr = dataMessages(rc, OP.DICE_RESULT).pop();
    const drOther = dataMessages(oc, OP.DICE_RESULT).pop();
    A.check("roller received a diceResult (opcode 4)", !!dr && dr.type === "diceResult" && dr.playerId === roller);
    A.check("dice value in [1,6]", !!dr && dr.value >= 1 && dr.value <= 6, dr ? "got " + dr.value : "none");
    A.check("the other client received the SAME diceResult", !!drOther && drOther.playerId === roller && drOther.value === dr.value);
    A.check("roller moved by the rolled value (with wrapping)",
      playerOf(moved, roller).currentTile === (startTile + dr.value) % 40,
      "start " + startTile + " +" + (dr && dr.value) + " got " + playerOf(moved, roller).currentTile);
    A.check("the other player did NOT move", playerOf(moved, other).currentTile === playerOf(started, other).currentTile);
    A.check("turn advanced to the other player", moved.currentTurnUserId === other);
    const tc = dataMessages(oc, OP.TURN_CHANGED).pop();
    A.check("turnChanged (opcode 3) received matching the new current", !!tc && tc.currentPlayerId === other);
    // Feature 1.4 supersedes the original "always inert" assertion: a first-roll 6
    // legitimately arms the bomb to the roller with a fresh [60,120] counter.
    if (dr && dr.value === 6) {
      A.check("first roll was a 6: bomb armed to the roller (1.4)",
        moved.bomb.isActive === true && moved.bomb.currentHolderUserId === roller &&
        moved.bomb.counterValue >= 60 && moved.bomb.counterValue <= 120,
        "active " + moved.bomb.isActive + " counter " + moved.bomb.counterValue);
    } else {
      A.check("no 6 yet: bomb still inert (counter 0, inactive)", moved.bomb.counterValue === 0 && moved.bomb.isActive === false);
    }
  }

  A.group("L1. Authority: a non-turn player's rollDice is ignored (no change, no diceResult)");
  {
    const { matchId, clients } = await joinAll(["r1-A", "r1-B"]);
    const [c1, c2] = clients;
    readyAll(clients, matchId);
    const started = await waitForState(c1, (s) => s.phase === "playing");
    const roller = started.currentTurnUserId;
    const nonTurn = roller === c1.userId ? c2 : c1; // the client whose turn it is NOT
    const statesBefore = c1.states.length;
    const diceBefore = dataMessages(c1, OP.DICE_RESULT).length;

    sendData(nonTurn, matchId, OP.ROLL_DICE, { type: "rollDice" });
    await sleep(1500);

    A.check("no new matchState broadcast", c1.states.length === statesBefore, "grew by " + (c1.states.length - statesBefore));
    A.check("no diceResult produced", dataMessages(c1, OP.DICE_RESULT).length === diceBefore);
    A.check("current turn unchanged", c1.states[c1.states.length - 1].currentTurnUserId === roller);
  }

  A.group("L2. Authority: rolling twice in one turn -> the second roll is ignored");
  {
    const { matchId, clients } = await joinAll(["r2-A", "r2-B"]);
    const [c1, c2] = clients;
    readyAll(clients, matchId);
    const started = await waitForState(c1, (s) => s.phase === "playing");
    const roller = started.currentTurnUserId;
    const rc = clientOf(clients, roller);
    const other = roller === c1.userId ? c2.userId : c1.userId;

    sendData(rc, matchId, OP.ROLL_DICE, { type: "rollDice" });
    const afterFirst = await waitForState(c1, (s) => s.currentTurnUserId === other, 8000);
    const rollerTileAfterFirst = playerOf(afterFirst, roller).currentTile;
    const diceCount = dataMessages(c1, OP.DICE_RESULT).length;

    // The same player (now NOT their turn) rolls again.
    sendData(rc, matchId, OP.ROLL_DICE, { type: "rollDice" });
    await sleep(1500);

    A.check("no second diceResult for the double roll", dataMessages(c1, OP.DICE_RESULT).length === diceCount);
    const latest = c1.states[c1.states.length - 1];
    A.check("roller did not move again", playerOf(latest, roller).currentTile === rollerTileAfterFirst);
    A.check("turn still on the other player", latest.currentTurnUserId === other);
  }

  A.group("L3. Authority: a crafted client dice value is ignored (server RNG only)");
  {
    const { matchId, clients } = await joinAll(["r3-A", "r3-B"]);
    const [c1, c2] = clients;
    readyAll(clients, matchId);
    const started = await waitForState(c1, (s) => s.phase === "playing");
    const roller = started.currentTurnUserId;
    const rc = clientOf(clients, roller);
    const other = roller === c1.userId ? c2.userId : c1.userId;
    const startTile = playerOf(started, roller).currentTile;

    // Malicious payload attempts to force a 99-tile jump.
    sendData(rc, matchId, OP.ROLL_DICE, { type: "rollDice", value: 99, steps: 99 });
    // Wait on the roller's own socket so its diceResult (sent before the matchState) is present.
    const moved = await waitForState(rc, (s) => s.currentTurnUserId === other, 8000);
    const dr = dataMessages(rc, OP.DICE_RESULT).pop();
    A.check("server value still in [1,6]", !!dr && dr.value >= 1 && dr.value <= 6, dr ? "got " + dr.value : "none");
    A.check("moved by the server value, not the client's 99",
      playerOf(moved, roller).currentTile === (startTile + dr.value) % 40,
      "got " + playerOf(moved, roller).currentTile);
  }

  A.group("L4. Turn rotation cycles through all three players and wraps");
  {
    const { matchId, clients } = await joinAll(["r4-A", "r4-B", "r4-C"]);
    readyAll(clients, matchId);
    const started = await waitForState(clients[0], (s) => s.phase === "playing");
    const order = started.turnOrderUserIds.slice();

    sendData(clientOf(clients, order[0]), matchId, OP.ROLL_DICE, { type: "rollDice" });
    const s1 = await waitForState(clients[0], (s) => s.currentTurnUserId === order[1], 8000);
    A.check("order[0] rolls -> order[1]", s1.currentTurnUserId === order[1]);

    sendData(clientOf(clients, order[1]), matchId, OP.ROLL_DICE, { type: "rollDice" });
    const s2 = await waitForState(clients[0], (s) => s.currentTurnUserId === order[2], 8000);
    A.check("order[1] rolls -> order[2]", s2.currentTurnUserId === order[2]);

    sendData(clientOf(clients, order[2]), matchId, OP.ROLL_DICE, { type: "rollDice" });
    // The wrap target equals the START turn (order[0]), and waitForState scans history —
    // without the lastUpdated guard this resolves to the stale pre-round snapshot and the
    // checks below pass vacuously (latent bug exposed by the 1.4/1.5-aware assertion).
    const s3 = await waitForState(clients[0], (s) => s.lastUpdated > s2.lastUpdated && s.currentTurnUserId === order[0], 8000);
    A.check("order[2] rolls -> wraps back to order[0]", s3.currentTurnUserId === order[0]);
    A.check("all three players still alive", s3.players.every((p) => p.isAlive));
    // Features 1.4/1.5 supersede the original "counter stays 0" assertion: any 6 in the
    // round arms the bomb (fresh [60,120]), and rolls after the arming one decrement it.
    const vals = dataMessages(clients[0], OP.DICE_RESULT).map((d) => d && d.value);
    const firstSix = vals.indexOf(6);
    if (firstSix === -1) {
      A.check("no 6 this round: bomb still inert (counter 0, inactive)",
        s3.bomb.counterValue === 0 && s3.bomb.isActive === false);
    } else {
      const eaten = vals.slice(firstSix + 1).reduce((a, b) => a + b, 0);
      A.check("a 6 armed the bomb mid-round: active, counter = fresh minus later rolls",
        s3.bomb.isActive === true &&
        s3.bomb.counterValue >= Math.max(0, 60 - eaten) && s3.bomb.counterValue <= 120 - eaten,
        "rolls " + JSON.stringify(vals) + " counter " + s3.bomb.counterValue);
    }
  }
}

main().then(() => finish()).catch((e) => { console.error("\nFATAL: " + (e && e.stack ? e.stack : e)); finish(1); });

function finish(forceCode) {
  open.forEach((c) => { try { c.ws.close(); } catch {} });
  const fails = A.summary("LIVE 1.3 RESULT");
  const code = forceCode != null ? forceCode : (fails > 0 ? 1 : 0);
  if (code === 0) console.log("ALL LIVE 1.3 SCENARIOS PASSED");
  setTimeout(() => process.exit(code), 200);
}
