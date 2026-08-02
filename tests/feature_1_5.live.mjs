// Feature 1.5 — LIVE integration + authority test against a running Nakama (Docker).
// Bomb counter decrement: once the bomb is armed, every subsequent roll drops the shared
// counter by the exact tiles moved (per step since 1.6). The arming roll itself does not
// decrement (1.4). UPDATED FOR 1.6: reaching 0 is no longer an inert resting state — the
// roll that lands the counter on 0 DETONATES the bomb (holder eliminated, bomb deactivated),
// so the L1 run now tracks the countdown to its explosion. Verified over real sockets on two
// clients, with both sockets agreeing on the final exploded state.
//
// The die is server RNG, so — like the harness — we roll until a 6 arms the bomb (expected ~6
// rolls), then roll on down to 0 (expected ~armedCounter/3.5 more rolls). MAX values are only
// safety ceilings; the loops break early.
//
// Usage:  node tests/feature_1_5.live.mjs   (Nakama must be up on :7350 with the 1.5 bundle)

import { authDevice, connect, rpc, joinMatch, sendData, waitForState, dataMessages, playerOf, makeAsserter, sleep, OP } from "./nakamaClient.mjs";

const A = makeAsserter();
const open = [];

const latest = (c) => c.states[c.states.length - 1];
const clientOf = (clients, uid) => clients.find((c) => c.userId === uid);

async function main() {
  const stamp = Date.now();
  const dev = (n) => "ptb-1_5-live-" + stamp + "-" + n;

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

  // Roll on the current-turn player's socket; resolve with { roller, dr, after } once the
  // resulting state lands. Both post-roll matchState broadcasts already carry the advanced turn
  // AND the decremented counter (the handler commits state before broadcasting), so the first
  // one that satisfies the predicate holds the value we assert on. `lastUpdated` is the monotonic
  // signal that dodges stale earlier states that happen to share a turn holder.
  async function rollTurn(clients, matchId, obs) {
    const before = latest(obs);
    const roller = before.currentTurnUserId;
    const rc = clientOf(clients, roller);
    const t0 = before.lastUpdated;
    sendData(rc, matchId, OP.ROLL_DICE, { type: "rollDice" });
    const after = await waitForState(obs, (s) => s.lastUpdated > t0 && s.currentTurnUserId !== roller, 8000);
    const dr = dataMessages(obs, OP.DICE_RESULT).pop();
    return { roller, dr, after };
  }

  // Roll until the first 6 arms the bomb; returns { armedHolder, armedCounter }.
  async function armBombLive(clients, matchId, obs) {
    const MAX = 60; // P(no 6 in 60 rolls) = (5/6)^60 ~ 2e-5
    for (let k = 0; k < MAX; k++) {
      const { roller, dr, after } = await rollTurn(clients, matchId, obs);
      if (dr && dr.value === 6) return { armedHolder: roller, armedCounter: after.bomb.counterValue };
    }
    throw new Error("bomb was not armed within " + MAX + " rolls");
  }

  const { matchId, clients } = await startMatch(["d-A", "d-B"]);
  const [c1, c2] = clients;
  const otherClient = (uid) => (uid === c1.userId ? c2 : c1);

  A.group("L0. Arm the bomb (first 6) with a fresh 60–120 counter — no decrement on the arming roll");
  const { armedHolder, armedCounter } = await armBombLive(clients, matchId, c1);
  {
    const s = latest(c1);
    A.check("bomb active after the arming 6", s.bomb.isActive === true);
    A.check("holder is the roller who rolled the 6", s.bomb.currentHolderUserId === armedHolder);
    A.check("fresh counter in [60,120] (arming roll did not decrement it)",
      armedCounter >= 60 && armedCounter <= 120, "counter=" + armedCounter);
    A.check("exactly one holder flagged", s.players.filter((p) => p.hasBomb).length === 1);
    // The second socket must converge on the same armed bomb.
    const oc = otherClient(armedHolder);
    const os = await waitForState(oc, (t) => t.bomb.isActive && t.bomb.counterValue === armedCounter, 8000);
    A.check("other socket agrees on holder + fresh counter",
      os.bomb.currentHolderUserId === armedHolder && os.bomb.counterValue === armedCounter);
  }

  A.group("L1. Rolls decrement the counter per step down to 0 — where the bomb DETONATES (1.6)");
  {
    // Since Feature 1.7, the HOLDER may legitimately change mid-run if two players' paths
    // cross (a transfer, not a bug) — exact transfer correctness is covered by the
    // deterministic harness and by feature_1_7.live.mjs, so this run tracks the holder as it
    // evolves and asserts the eventual detonation eliminates whoever holds it AT THAT POINT.
    let expected = armedCounter;
    let currentHolder = armedHolder;
    let trackOk = true, holderConsistent = true, stayedActive = true, noElimination = true;
    let detonated = false, boomState = null;
    const MAX = 130; // ceiling >= max armed counter guarantees the detonation; breaks early
    for (let k = 0; k < MAX && !detonated; k++) {
      // Wait on lastUpdated alone here: the detonating roll may hand the turn BACK to the
      // sole survivor (self-turn in a 2-player match), so "turn changed" is not a safe
      // signal for the final roll the way it is in rollTurn().
      const before = latest(c1);
      const roller = before.currentTurnUserId;
      const rc = clientOf(clients, roller);
      const t0 = before.lastUpdated;
      sendData(rc, matchId, OP.ROLL_DICE, { type: "rollDice" });
      const after = await waitForState(c1, (s) => s.lastUpdated > t0, 8000);
      const dr = dataMessages(c1, OP.DICE_RESULT).pop();
      if (expected > dr.value) {
        // Ordinary decrementing roll.
        expected -= dr.value;
        currentHolder = after.bomb.currentHolderUserId;
        if (after.bomb.counterValue !== expected) trackOk = false;
        if (currentHolder === null || !playerOf(after, currentHolder) || playerOf(after, currentHolder).hasBomb !== true) holderConsistent = false;
        if (after.bomb.isActive !== true) stayedActive = false;
        if (!after.players.every((p) => p.isAlive)) noElimination = false;
      } else {
        // expected <= value: this roll lands the counter on 0 -> detonation (1.6).
        detonated = true;
        boomState = after;
      }
      await sleep(250); // settle the trailing duplicate broadcast before the next baseline
    }
    A.check("counter tracked the exact per-roll decrement until the detonation", trackOk);
    A.check("exactly one consistent holder throughout (1.7 transfers, if any, stayed consistent)", holderConsistent);
    A.check("bomb stayed active on every pre-detonation roll", stayedActive);
    A.check("nobody was eliminated before the counter ran out", noElimination);
    A.check("the countdown ended in a detonation (1.6)", detonated);
    // The DETONATING roll's own steps can contain a transfer BEFORE the fatal step (Feature
    // 1.7), so `currentHolder` (only updated on non-detonating rolls above) can be stale by
    // one roll here. Derive who actually died from the post-detonation state itself instead
    // of predicting it — same pattern as feature_1_6.live.mjs's eliminatedId fix.
    const eliminatedId = boomState && boomState.players.find((p) => !p.isAlive).userId;
    const boom = dataMessages(c1, OP.BOMB_EXPLODED).pop();
    A.check("bombExploded (opcode 2) received", !!boom && boom.type === "bombExploded");
    A.check("payload eliminates the actually-detonated holder", !!boom && boom.eliminatedPlayerIds.includes(eliminatedId));
    A.check("post-explosion: bomb inactive, holder cleared, counter 0",
      !!boomState && boomState.bomb.isActive === false &&
      boomState.bomb.currentHolderUserId === null && boomState.bomb.counterValue === 0);
    A.check("post-explosion: the actually-detonated holder is eliminated",
      !!boomState && playerOf(boomState, eliminatedId).isAlive === false);
    // Both sockets converge on the exploded state.
    await sleep(400);
    const s2 = latest(c2);
    A.check("the other socket agrees: bomb down and the actually-detonated holder eliminated",
      s2.bomb.isActive === false && playerOf(s2, eliminatedId).isAlive === false);
  }

  A.group("L2. Authority: an out-of-turn roll decrements nothing");
  {
    const { matchId: m2, clients: cl2 } = await startMatch(["d2-A", "d2-B"]);
    await armBombLive(cl2, m2, cl2[0]);
    await sleep(400); // drain the arming rolls' trailing broadcasts before baselining
    const before = latest(cl2[0]);
    const turn = before.currentTurnUserId;
    const nonTurn = cl2.find((c) => c.userId !== turn);
    const diceBefore = dataMessages(cl2[0], OP.DICE_RESULT).length;
    sendData(nonTurn, m2, OP.ROLL_DICE, { type: "rollDice" });
    await sleep(1500);
    const after = latest(cl2[0]);
    // A rejected roll produces NO broadcast, so lastUpdated is the authoritative "did the server
    // mutate/broadcast" signal — robust to trailing duplicate broadcasts that raw state counts are not.
    A.check("out-of-turn roll produced no diceResult", dataMessages(cl2[0], OP.DICE_RESULT).length === diceBefore);
    A.check("out-of-turn roll did not advance state (lastUpdated unchanged)", after.lastUpdated === before.lastUpdated);
    A.check("counter unchanged after the rejected roll", after.bomb.counterValue === before.bomb.counterValue);
    A.check("turn holder unchanged after the rejected roll", after.currentTurnUserId === turn);
  }
}

main().then(() => finish()).catch((e) => { console.error("\nFATAL: " + (e && e.stack ? e.stack : e)); finish(1); });

function finish(forceCode) {
  open.forEach((c) => { try { c.ws.close(); } catch {} });
  const fails = A.summary("LIVE 1.5 RESULT");
  const code = forceCode != null ? forceCode : (fails > 0 ? 1 : 0);
  if (code === 0) console.log("ALL LIVE 1.5 SCENARIOS PASSED");
  setTimeout(() => process.exit(code), 200);
}
