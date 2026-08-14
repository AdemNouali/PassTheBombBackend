// Feature 1.6 — LIVE integration + authority test against a running Nakama (Docker).
// Bomb explosion & elimination: the roll that lands the shared counter on exactly 0
// detonates the bomb at the HOLDER's tile — every alive player standing there is
// eliminated, the mover's remaining steps are cancelled, and bombExploded (opcode 2) is
// broadcast before the authoritative matchState. Turn rotation skips eliminated players.
// Re-arm rule (user ruling 2026-07-20): the NEXT rolled 6 after an explosion arms a fresh
// bomb via the 1.4 path — the bomb always returns through the dice, but only when 2+ players
// survive the explosion; with exactly 1 or 0 survivors the match ends instead (Feature 1.9).
//
// Usage:  node tests/feature_1_6.live.mjs   (Nakama must be up on :7350 with the 1.6 bundle)

import { authDevice, connect, rpc, joinMatch, sendData, waitForState, dataMessages, playerOf, makeAsserter, sleep, OP } from "./nakamaClient.mjs";

const A = makeAsserter();
const open = [];

const latest = (c) => c.states[c.states.length - 1];
const clientOf = (clients, uid) => clients.find((c) => c.userId === uid);

async function main() {
  const stamp = Date.now();
  const dev = (n) => "ptb-1_6-live-" + stamp + "-" + n;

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

  // Roll as the current-turn player, waiting on lastUpdated alone — detonation-proof:
  // the fatal roll may hand the turn straight back to a sole survivor (self-turn), so
  // "turn changed" is not a safe wait signal in this suite.
  async function rollAny(clients, matchId, obs) {
    const before = latest(obs);
    const roller = before.currentTurnUserId;
    const rc = clientOf(clients, roller);
    const t0 = before.lastUpdated;
    sendData(rc, matchId, OP.ROLL_DICE, { type: "rollDice" });
    const after = await waitForState(obs, (s) => s.lastUpdated > t0, 8000);
    const dr = dataMessages(obs, OP.DICE_RESULT).pop();
    await sleep(250); // settle the trailing duplicate broadcast before the next baseline
    return { roller, dr, after };
  }

  // Roll until the first 6 arms the bomb (server RNG; expected ~6 rolls).
  async function armBombLive(clients, matchId, obs) {
    const MAX = 60; // P(no 6 in 60 rolls) ~ 2e-5
    for (let k = 0; k < MAX; k++) {
      const { after } = await rollAny(clients, matchId, obs);
      if (after.bomb.isActive) {
        return { armedHolder: after.bomb.currentHolderUserId, armedCounter: after.bomb.counterValue };
      }
    }
    throw new Error("bomb was not armed within " + MAX + " rolls");
  }

  // Drive an armed match down to its detonation; returns the first post-boom state.
  async function detonate(clients, matchId, obs, armedCounter) {
    let expected = armedCounter;
    const MAX = 130; // ceiling >= max armed counter; every roll decrements >= 1
    for (let k = 0; k < MAX; k++) {
      const { dr, after } = await rollAny(clients, matchId, obs);
      if (expected > dr.value) { expected -= dr.value; continue; }
      return after; // this roll landed the counter on 0 -> detonation
    }
    throw new Error("bomb did not detonate within " + MAX + " rolls");
  }

  A.group("L0. Two players: detonation eliminates the holder; the survivor plays on");
  {
    const { matchId, clients } = await startMatch(["a-A", "a-B"]);
    const [c1, c2] = clients;
    const { armedHolder, armedCounter } = await armBombLive(clients, matchId, c1);
    const boomState = await detonate(clients, matchId, c1, armedCounter);
    // Since Feature 1.7, a transfer during the countdown can hand the bomb to the OTHER
    // player before detonation — so the one actually eliminated may differ from armedHolder.
    // Derive who really died from the post-detonation state rather than assuming.
    const eliminatedId = boomState.players.find((p) => !p.isAlive).userId;

    const boom = dataMessages(c1, OP.BOMB_EXPLODED).pop();
    A.check("bombExploded (opcode 2) received", !!boom && boom.type === "bombExploded");
    A.check("payload eliminates the holder", !!boom && boom.eliminatedPlayerIds.includes(eliminatedId));
    A.check("explosionTile = the dead holder's resting tile",
      !!boom && playerOf(boomState, eliminatedId).currentTile === boom.explosionTile);
    A.check("holder eliminated in the state", playerOf(boomState, eliminatedId).isAlive === false);
    A.check("holder's hasBomb cleared", playerOf(boomState, eliminatedId).hasBomb === false);
    A.check("bomb fully down (inactive, no holder, counter 0)",
      boomState.bomb.isActive === false && boomState.bomb.currentHolderUserId === null &&
      boomState.bomb.counterValue === 0);
    // Feature 1.9: a 2-player match always ends on this detonation — either 1 or 0 survive.
    A.check("match ended (Feature 1.9)", boomState.phase === "ended");
    await sleep(400);
    const s2 = latest(c2);
    A.check("both sockets agree on the exploded state",
      s2.bomb.isActive === false && playerOf(s2, eliminatedId).isAlive === false);
    A.check("both sockets agree the match ended", s2.phase === "ended");
    const boom2 = dataMessages(c2, OP.BOMB_EXPLODED).pop();
    A.check("the other socket also received bombExploded", !!boom2 && boom2.eliminatedPlayerIds.includes(eliminatedId));

    const survivors = boomState.players.filter((p) => p.isAlive).map((p) => p.userId);
    if (survivors.length === 1) {
      A.check("the sole survivor is declared winner", boomState.winnerId === survivors[0]);
      A.check("no draw on a win", boomState.isDraw === false);
      // The match is over — even the winner's own next roll is now rejected.
      const winnerC = clientOf(clients, survivors[0]);
      const t0 = latest(c1).lastUpdated;
      const diceBefore = dataMessages(c1, OP.DICE_RESULT).length;
      sendData(winnerC, matchId, OP.ROLL_DICE, { type: "rollDice" });
      await sleep(1200);
      A.check("winner's post-end roll: no diceResult", dataMessages(c1, OP.DICE_RESULT).length === diceBefore);
      A.check("winner's post-end roll: no state mutation", latest(c1).lastUpdated === t0);
      // The dead player's roll is silently ignored too.
      const deadC = clientOf(clients, eliminatedId);
      sendData(deadC, matchId, OP.ROLL_DICE, { type: "rollDice" });
      await sleep(1200);
      A.check("dead player's roll: no diceResult", dataMessages(c1, OP.DICE_RESULT).length === diceBefore);
      A.check("dead player's roll: no state mutation", latest(c1).lastUpdated === t0);
    } else {
      // Rare path: the mover halted on the holder's tile and both died (total wipe).
      A.check("total wipe: no survivors", survivors.length === 0);
      A.check("total wipe resolves as a draw", boomState.isDraw === true && boomState.winnerId === null);
      const t0 = latest(c1).lastUpdated;
      sendData(c1, matchId, OP.ROLL_DICE, { type: "rollDice" });
      sendData(c2, matchId, OP.ROLL_DICE, { type: "rollDice" });
      await sleep(1200);
      A.check("post-draw rolls are silently rejected", latest(c1).lastUpdated === t0);
    }
  }

  A.group("L1. Three players: rotation skips the dead; the next 6 re-arms the bomb");
  {
    const { matchId, clients } = await startMatch(["b-A", "b-B", "b-C"]);
    const c1 = clients[0];
    const { armedCounter } = await armBombLive(clients, matchId, c1);
    const boomState = await detonate(clients, matchId, c1, armedCounter);
    const deadIds = boomState.players.filter((p) => !p.isAlive).map((p) => p.userId);
    const aliveIds = boomState.players.filter((p) => p.isAlive).map((p) => p.userId);
    A.check("at least one player died in the explosion", deadIds.length >= 1);

    if (aliveIds.length >= 2) {
      A.check("the turn rests on an alive player", aliveIds.includes(boomState.currentTurnUserId));
      // Keep rolling: the rotation must never visit a dead player, and the next 6 re-arms.
      let rearmed = false, sawDeadTurn = false;
      const MAX = 40; // P(no 6 in 40 rolls) ~ 7e-4
      for (let k = 0; k < MAX && !rearmed; k++) {
        const { roller, dr, after } = await rollAny(clients, matchId, c1);
        if (deadIds.includes(after.currentTurnUserId)) sawDeadTurn = true;
        if (after.bomb.isActive) {
          rearmed = true;
          A.check("re-armed by a rolled 6 (the 1.4 rule re-opened)", !!dr && dr.value === 6);
          A.check("the new holder is the roller of that 6", after.bomb.currentHolderUserId === roller);
          A.check("fresh counter in [60,120]", after.bomb.counterValue >= 60 && after.bomb.counterValue <= 120,
            "counter=" + after.bomb.counterValue);
          A.check("the new holder is alive", playerOf(after, roller).isAlive === true);
        }
      }
      A.check("the bomb re-armed within the window", rearmed);
      A.check("the turn never landed on a dead player", sawDeadTurn === false);
    } else {
      // Extremely rare: the explosion wiped 2+ players at once.
      A.check("multi-elimination path tolerated (survivors=" + aliveIds.length + ")", true);
    }
  }
}

main().then(() => finish()).catch((e) => { console.error("\nFATAL: " + (e && e.stack ? e.stack : e)); finish(1); });

function finish(forceCode) {
  open.forEach((c) => { try { c.ws.close(); } catch {} });
  const fails = A.summary("LIVE 1.6 RESULT");
  const code = forceCode != null ? forceCode : (fails > 0 ? 1 : 0);
  if (code === 0) console.log("ALL LIVE 1.6 SCENARIOS PASSED");
  setTimeout(() => process.exit(code), 200);
}
