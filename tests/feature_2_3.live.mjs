// Feature 2.3 — LIVE integration + authority test against a running Nakama (Docker).
// Push Card: useCard (opcode 11) with cardType "push" moves the target forward exactly
// PUSH_PULL_STEPS (5) tiles, applying bomb TRANSFER per step — but (user ruling
// 2026-08-17, supersedes the original GDD §9.2 text) it never touches bomb.counterValue
// and can never trigger an explosion. Same one-card-per-turn cap and turn-holder/hand/
// target guards as Freeze (2.2); cardUsed (opcode 5) then matchState (opcode 1) on
// success; every rejection path leaves state and broadcasts untouched. No dice broadcast
// (opcode 4) — a push is not a dice roll.
//
// Card deals are real server RNG (Feature 2.1), so several scenarios need a specific
// player to hold "push" (or NOT hold it) at match start — retries with a fresh match
// until the deal lands right, same pattern as feature_2_2.live.mjs.
//
// Usage:  node tests/feature_2_3.live.mjs   (Nakama must be up on :7350 with the 2.3 bundle)

import { authDevice, connect, rpc, joinMatch, sendData, waitForState, dataMessages, playerOf, makeAsserter, sleep, OP, startMatchWithCardCondition } from "./nakamaClient.mjs";

const A = makeAsserter();
const open = [];
const PUSH_PULL_STEPS = 5;

async function main() {
  const stamp = Date.now();
  const dev = (n) => "ptb-2_3-live-" + stamp + "-" + n;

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
    let s = null;
    for (const c of clients) s = await waitForState(c, (st) => st.phase === "playing");
    return { matchId, clients, s };
  }
  const clientOf = (clients, uid) => clients.find((c) => c.userId === uid);
  const latest = (c) => c.states[c.states.length - 1];

  // Retries fresh matches (unique device ids per attempt, so no reconnect ambiguity) until
  // `selectHolder`'s dealt hand contains (or, for the "without" variant, excludes) cardType.
  // Shared with feature_2_2.live.mjs via nakamaClient.mjs (consolidated after a code-review
  // finding — this file's own `startMatch` closure is passed in since device naming differs
  // per test file).
  const startMatchWithCardOn = (namePrefix, n, cardType, selectHolder, maxAttempts) =>
    startMatchWithCardCondition(startMatch, namePrefix, n, cardType, selectHolder, true, maxAttempts);
  const startMatchWithoutCardOn = (namePrefix, n, cardType, selectHolder, maxAttempts) =>
    startMatchWithCardCondition(startMatch, namePrefix, n, cardType, selectHolder, false, maxAttempts);
  const actorHolder = (s, clients) => clientOf(clients, s.currentTurnUserId);
  const nonActorHolder = (s, clients) => clients.find((c) => c.userId !== s.currentTurnUserId);

  A.group("L0. Happy path: push moves the target +5 (wrapping), removes the card, broadcasts 5 then 1");
  {
    const { matchId, clients, s, holder } = await startMatchWithCardOn("l0", 2, "push", actorHolder);
    const target = clients.find((c) => c.userId !== holder.userId);
    const startTile = playerOf(s, target.userId).currentTile;
    const t0 = s.lastUpdated;

    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "push", targetId: target.userId });
    const after = await waitForState(holder, (st) => st.lastUpdated > t0, 8000);
    await waitForState(target, (st) => st.lastUpdated > t0, 8000);
    await sleep(250);

    A.check("target moved forward exactly 5 tiles (wrapping)",
      playerOf(after, target.userId).currentTile === (startTile + PUSH_PULL_STEPS) % 40,
      "start " + startTile + " got " + playerOf(after, target.userId).currentTile);
    A.check("push removed from actor's hand", playerOf(after, holder.userId).handCards.indexOf("push") === -1);
    A.check("actor hasUsedCardThisTurn set", playerOf(after, holder.userId).hasUsedCardThisTurn === true);
    A.check("no diceResult (opcode 4) for a card-driven push", dataMessages(holder, OP.DICE_RESULT).length === 0);
    A.check("no bombExploded (opcode 2)", dataMessages(holder, OP.BOMB_EXPLODED).length === 0);

    const cu = dataMessages(holder, OP.CARD_USED).pop();
    A.check("cardUsed (opcode 5) received", !!cu && cu.type === "cardUsed" && cu.cardType === "push");
    A.check("cardUsed actorId/targetId correct", cu && cu.actorId === holder.userId && cu.targetId === target.userId);
    const cuOnTarget = dataMessages(target, OP.CARD_USED).pop();
    A.check("target's own socket also received cardUsed", !!cuOnTarget && cuOnTarget.targetId === target.userId);
  }

  A.group("L1. Authority: one Power Card per turn (GDD §7) — push after an earlier use is ignored");
  {
    const { matchId, clients, s, holder } = await startMatchWithCardOn("l1", 3, "push", actorHolder);
    const target = clients.find((c) => c.userId !== holder.userId);
    const t0 = s.lastUpdated;
    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "push", targetId: target.userId });
    const afterFirst = await waitForState(holder, (st) => st.lastUpdated > t0, 8000);
    await sleep(250);

    const statesBefore = holder.states.length;
    const cuBefore = dataMessages(holder, OP.CARD_USED).length;
    const tileBefore = playerOf(afterFirst, target.userId).currentTile;
    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "push", targetId: target.userId });
    await sleep(1500);

    A.check("no new matchState from the second card use", holder.states.length === statesBefore,
      "grew by " + (holder.states.length - statesBefore));
    A.check("no new cardUsed from the second card use", dataMessages(holder, OP.CARD_USED).length === cuBefore);
    A.check("target did not move again", playerOf(latest(holder), target.userId).currentTile === tileBefore);
  }

  A.group("L2. Authority: a non-turn player's push is ignored");
  {
    const { matchId, clients, s, holder } = await startMatchWithCardOn("l2", 2, "push", nonActorHolder);
    const actor = clientOf(clients, s.currentTurnUserId);
    const statesBefore = holder.states.length;
    const cuBefore = dataMessages(holder, OP.CARD_USED).length;

    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "push", targetId: actor.userId });
    await sleep(1500);

    A.check("no new matchState for a non-turn card use", holder.states.length === statesBefore,
      "grew by " + (holder.states.length - statesBefore));
    A.check("no cardUsed for a non-turn card use", dataMessages(holder, OP.CARD_USED).length === cuBefore);
    A.check("holder still has push (nothing consumed)",
      playerOf(latest(holder), holder.userId).handCards.indexOf("push") !== -1);
  }

  A.group("L3. Authority: useCard before the match starts (lobby phase) is ignored");
  {
    const names = ["l3-A", "l3-B"];
    const clients = [];
    for (const nm of names) {
      const a = await authDevice(dev(nm));
      const c = await connect(a.token, nm);
      open.push(c); clients.push(c);
    }
    const matchId = JSON.parse(await rpc(clients[0], "rpcCreateMatch")).matchId;
    for (const c of clients) await joinMatch(c, matchId);
    for (const c of clients) await waitForState(c, (s) => s.players.length === clients.length);
    const [c1, c2] = clients;
    const statesBefore = c1.states.length;

    sendData(c1, matchId, OP.USE_CARD, { type: "useCard", cardType: "push", targetId: c2.userId });
    await sleep(1500);

    A.check("no new matchState from a lobby-phase card use", c1.states.length === statesBefore,
      "grew by " + (c1.states.length - statesBefore));
    A.check("no cardUsed from a lobby-phase card use", dataMessages(c1, OP.CARD_USED).length === 0);
    A.check("still lobby phase", latest(c1).phase === "lobby");
  }

  A.group("L4. Authority: self-target push is ignored");
  {
    const { matchId, clients, s, holder } = await startMatchWithCardOn("l4", 2, "push", actorHolder);
    const startTile = playerOf(s, holder.userId).currentTile;
    const statesBefore = holder.states.length;
    const cuBefore = dataMessages(holder, OP.CARD_USED).length;

    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "push", targetId: holder.userId });
    await sleep(1500);

    A.check("no new matchState for a self-targeted push", holder.states.length === statesBefore,
      "grew by " + (holder.states.length - statesBefore));
    A.check("no cardUsed for a self-targeted push", dataMessages(holder, OP.CARD_USED).length === cuBefore);
    A.check("holder did not move", playerOf(latest(holder), holder.userId).currentTile === startTile);
  }

  A.group("L5. Authority: using a card not in hand is ignored");
  {
    // Retry until the current-turn player's dealt hand does NOT include "push" — sending
    // a push useCard from them must then be a clean reject.
    const { matchId, clients, s, holder } = await startMatchWithoutCardOn("l5", 2, "push", actorHolder);
    const target = clients.find((c) => c.userId !== holder.userId);
    A.check("setup: holder does not actually hold push", playerOf(s, holder.userId).handCards.indexOf("push") === -1);
    const statesBefore = holder.states.length;
    const cuBefore = dataMessages(holder, OP.CARD_USED).length;

    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "push", targetId: target.userId });
    await sleep(1500);

    A.check("no new matchState for an unheld card", holder.states.length === statesBefore,
      "grew by " + (holder.states.length - statesBefore));
    A.check("no cardUsed for an unheld card", dataMessages(holder, OP.CARD_USED).length === cuBefore);
  }

  A.group("L6. Integration: a push never touches the bomb counter or holder, even with a real armed bomb");
  {
    const { matchId, clients, s } = await startMatch(["l6-A", "l6-B", "l6-C"]);
    const obs = clients[0];

    // Drive real rolls (whoever's turn it is) until a natural 6 arms the bomb, or give up
    // after a generous bound — this is a best-effort live confirmation; the exhaustive,
    // deterministic proof (including a synthetic near-zero counter) lives in the harness
    // (groups BBBB/CCCC), which doesn't depend on rolling a real 6.
    let armed = latest(obs).bomb.isActive;
    for (let i = 0; i < 60 && !armed; i++) {
      const st = latest(obs);
      const roller = clients.find((c) => c.userId === st.currentTurnUserId);
      const t0 = st.lastUpdated;
      sendData(roller, matchId, OP.ROLL_DICE, { type: "rollDice" });
      const after = await waitForState(obs, (s2) => s2.lastUpdated > t0, 8000);
      await sleep(150);
      armed = after.bomb.isActive;
    }

    if (!armed) {
      console.log("    (info) bomb never armed within the roll budget — skipping the armed-bomb assertions (rare)");
    } else {
      const st = latest(obs);
      // Only current-turn players may use a card — retry a couple of turns if the pusher
      // has no push card in hand by rolling once more to pass the turn along.
      let attempts = 0;
      let ready = playerOf(latest(obs), st.currentTurnUserId).handCards.indexOf("push") !== -1;
      while (!ready && attempts < 10) {
        const cur = latest(obs);
        const roller = clients.find((c) => c.userId === cur.currentTurnUserId);
        const t0 = cur.lastUpdated;
        sendData(roller, matchId, OP.ROLL_DICE, { type: "rollDice" });
        await waitForState(obs, (s2) => s2.lastUpdated > t0, 8000).catch(() => {});
        await sleep(150);
        attempts++;
        ready = latest(obs).phase === "playing" && playerOf(latest(obs), latest(obs).currentTurnUserId).handCards.indexOf("push") !== -1;
      }
      const cur = latest(obs);
      if (!ready || cur.phase !== "playing") {
        console.log("    (info) no current-turn player drew a push card within the retry budget — skipping (rare)");
      } else {
        const actorClient = clients.find((c) => c.userId === cur.currentTurnUserId);
        const targetClient = clients.find((c) => c.userId !== actorClient.userId && playerOf(cur, c.userId).isAlive);
        const counterBefore = cur.bomb.counterValue;
        const bombExplodedCountBefore = dataMessages(obs, OP.BOMB_EXPLODED).length;
        const t0 = cur.lastUpdated;
        sendData(actorClient, matchId, OP.USE_CARD, { type: "useCard", cardType: "push", targetId: targetClient.userId });
        const after = await waitForState(obs, (s2) => s2.lastUpdated > t0, 8000);
        await sleep(150);

        // Holder identity is NOT asserted unchanged — a real transfer (target crossing the
        // actual holder's tile mid-push) is legitimate and still expected to apply; only the
        // counter/active-flag/explosion side of the bomb is guaranteed untouched by a push.
        A.check("counter completely unchanged by the push", after.bomb.counterValue === counterBefore,
          "before " + counterBefore + " after " + after.bomb.counterValue);
        A.check("bomb still active (never deactivated/exploded by the push)", after.bomb.isActive === true);
        A.check("no new bombExploded from the push", dataMessages(obs, OP.BOMB_EXPLODED).length === bombExplodedCountBefore);
      }
    }
  }
}

main().then(() => finish()).catch((e) => { console.error("\nFATAL: " + (e && e.stack ? e.stack : e)); finish(1); });

function finish(forceCode) {
  open.forEach((c) => { try { c.ws.close(); } catch {} });
  const fails = A.summary("LIVE 2.3 RESULT");
  const code = forceCode != null ? forceCode : (fails > 0 ? 1 : 0);
  if (code === 0) console.log("ALL LIVE 2.3 SCENARIOS PASSED");
  setTimeout(() => process.exit(code), 200);
}
