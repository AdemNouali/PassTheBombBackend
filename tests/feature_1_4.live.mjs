// Feature 1.4 — LIVE integration + authority test against a running Nakama (Docker).
// Bomb initialization: the first 6 rolled in a match arms the bomb to that roller with a
// fresh 60–120 counter (server RNG); later 6s never re-arm. Verified over real sockets on more
// than one client, with the holder frozen once armed. (Against the current 1.5 server the
// counter now decrements per roll — the "no re-arm" guarantee is checked via the frozen holder
// and fresh-counter identity, while the counter is tracked as it decrements.)
//
// The die is server RNG, so — like the harness property test — we roll until a 6 appears
// (expected ~6 rolls; the MAX is only a safety ceiling and the loops break early).
//
// Usage:  node tests/feature_1_4.live.mjs   (Nakama must be up on :7350 with the 1.4 bundle)

import { authDevice, connect, rpc, joinMatch, sendData, waitForState, dataMessages, playerOf, makeAsserter, sleep, OP } from "./nakamaClient.mjs";

const A = makeAsserter();
const open = [];

const latest = (c) => c.states[c.states.length - 1];
const clientOf = (clients, uid) => clients.find((c) => c.userId === uid);

async function main() {
  const stamp = Date.now();
  const dev = (n) => "ptb-1_4-live-" + stamp + "-" + n;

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
  // resulting state lands. We observe on a single fixed client `obs`: it receives every
  // diceResult (4) BEFORE the matching matchState (1), so once its post-roll state arrives
  // the diceResult is already in hand. `lastUpdated` is the monotonic signal that dodges
  // stale earlier states that happen to share a turn holder.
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

  const { matchId, clients } = await startMatch(["b-A", "b-B"]);
  const [c1, c2] = clients;
  const otherClient = (uid) => (uid === c1.userId ? c2 : c1);

  let armedHolder = null, armedCounter = -1;

  A.group("L0. The first 6 rolled arms the bomb to that roller (fresh 60–120 counter)");
  {
    const started = latest(c1);
    A.check("bomb inert at match start",
      started.bomb.isActive === false && started.bomb.currentHolderUserId === null && started.bomb.counterValue === 0);
    A.check("no player holds a bomb at start", started.players.every((p) => p.hasBomb === false));

    const MAX = 60; // P(no 6 in 60 rolls) = (5/6)^60 ~ 2e-5
    let armed = false;
    for (let k = 0; k < MAX && !armed; k++) {
      const { roller, dr, after } = await rollTurn(clients, matchId, c1);
      A.check("roll " + k + ": dice value in [1,6]", !!dr && dr.value >= 1 && dr.value <= 6, dr ? "got " + dr.value : "none");
      if (dr && dr.value === 6) {
        armed = true;
        armedHolder = roller;
        armedCounter = after.bomb.counterValue;
        A.check("rolled 6 -> bomb active", after.bomb.isActive === true);
        A.check("rolled 6 -> holder is the roller", after.bomb.currentHolderUserId === roller);
        A.check("rolled 6 -> counter in [60,120]", armedCounter >= 60 && armedCounter <= 120, "counter=" + armedCounter);
        A.check("rolled 6 -> roller hasBomb", !!playerOf(after, roller) && playerOf(after, roller).hasBomb === true);
        A.check("rolled 6 -> exactly one holder flagged", after.players.filter((p) => p.hasBomb).length === 1);
        // A second, independent socket must converge on the SAME armed bomb.
        const oc = otherClient(roller);
        const otherState = await waitForState(oc, (s) => s.bomb.isActive, 8000);
        A.check("other socket sees the same holder", otherState.bomb.currentHolderUserId === roller);
        A.check("other socket sees the same counter", otherState.bomb.counterValue === armedCounter);
      } else {
        A.check("roll " + k + " (<6): bomb still inert",
          after.bomb.isActive === false && after.bomb.currentHolderUserId === null && after.bomb.counterValue === 0);
        A.check("roll " + k + " (<6): still no holder flagged", after.players.every((p) => p.hasBomb === false));
      }
    }
    A.check("bomb was armed within " + MAX + " rolls", armed);
  }

  A.group("L1. Once armed, later rolls (incl. a 6) never RE-ARM — holder frozen; counter decrements (1.5)");
  {
    // Updated for 1.6: the loop must stop BEFORE the counter can run out — a roll landing
    // it on 0 now detonates (holder eliminated, bomb down), which is 1.6's own suite's job.
    // Rolling only while expected > 6 guarantees no detonation here (a die is at most 6).
    const MAX = 80; // ceiling; breaks early on a post-arm 6 or when a detonation nears
    let expected = armedCounter;
    let holderFrozen = true, stayedActive = true, oneHolder = true, counterTracks = true, sawPostArmSix = false;
    for (let k = 0; k < MAX && expected > 6; k++) {
      const { dr, after } = await rollTurn(clients, matchId, c1);
      expected = Math.max(0, expected - (dr ? dr.value : 0));
      if (after.bomb.currentHolderUserId !== armedHolder) holderFrozen = false;
      if (after.bomb.isActive !== true) stayedActive = false;
      if (after.players.filter((p) => p.hasBomb).length !== 1) oneHolder = false;
      if (after.bomb.counterValue !== expected) counterTracks = false;
      if (dr && dr.value === 6) sawPostArmSix = true;
      if (sawPostArmSix && k >= 6) break; // caught a post-arm 6 and rolled a few — done
    }
    A.check("holder unchanged across post-arm rolls (no re-arm)", holderFrozen && armedHolder !== null);
    A.check("bomb stayed active across post-arm rolls", stayedActive);
    A.check("exactly one holder flagged throughout", oneHolder);
    A.check("counter decremented by the tiles moved each roll (Feature 1.5)", counterTracks);
    if (sawPostArmSix) {
      A.check("a later 6 did NOT re-arm the bomb (holder identity preserved)", holderFrozen);
    } else {
      console.log("    (no post-arm 6 before the safety cutoff — the no-re-arm-under-6 guarantee is covered deterministically by the harness and by live 1.6)");
    }
  }

  A.group("L2. Authority: an out-of-turn roll never arms the bomb");
  {
    const { matchId: m2, clients: cl2 } = await startMatch(["b2-A", "b2-B"]);
    const turn = latest(cl2[0]).currentTurnUserId;
    const nonTurn = cl2.find((c) => c.userId !== turn);
    const statesBefore = cl2[0].states.length;
    const diceBefore = dataMessages(cl2[0], OP.DICE_RESULT).length;
    sendData(nonTurn, m2, OP.ROLL_DICE, { type: "rollDice" });
    await sleep(1500);
    A.check("out-of-turn roll produced no diceResult", dataMessages(cl2[0], OP.DICE_RESULT).length === diceBefore);
    A.check("out-of-turn roll produced no new state", cl2[0].states.length === statesBefore);
    A.check("bomb still inert after out-of-turn roll",
      latest(cl2[0]).bomb.isActive === false && latest(cl2[0]).bomb.counterValue === 0);
  }
}

main().then(() => finish()).catch((e) => { console.error("\nFATAL: " + (e && e.stack ? e.stack : e)); finish(1); });

function finish(forceCode) {
  open.forEach((c) => { try { c.ws.close(); } catch {} });
  const fails = A.summary("LIVE 1.4 RESULT");
  const code = forceCode != null ? forceCode : (fails > 0 ? 1 : 0);
  if (code === 0) console.log("ALL LIVE 1.4 SCENARIOS PASSED");
  setTimeout(() => process.exit(code), 200);
}
