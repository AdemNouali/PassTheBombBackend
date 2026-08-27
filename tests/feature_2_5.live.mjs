// Feature 2.5 — LIVE integration + authority test against a running Nakama (Docker).
// Timer Increase Card: useCard (opcode 11) with cardType "timerIncrease" targets SELF
// (GDD §9.4) — unlike freeze/push/pull, which all target another player. On success it adds
// TIMER_INCREASE_AMOUNT (10) to bomb.counterValue, but only while the bomb is active; while
// inactive (e.g. before the first 6 arms it) the counter is left untouched even though the
// card is still consumed. It can never trigger an explosion (only a decrement to exactly 0
// does) and never moves any player, so the bomb holder is never affected. Same one-card-
// per-turn cap and turn-holder/hand guards as Freeze (2.2)/Push (2.3)/Pull (2.4); cardUsed
// (opcode 5) then matchState (opcode 1) on success; every rejection path leaves state and
// broadcasts untouched. No dice broadcast (opcode 4) — a card use is not a dice roll.
//
// Card deals are real server RNG (Feature 2.1), so several scenarios need a specific
// player to hold "timerIncrease" (or NOT hold it) at match start — retries with a fresh
// match until the deal lands right, same pattern as feature_2_2/2_3/2_4.live.mjs.
//
// Usage:  node tests/feature_2_5.live.mjs   (Nakama must be up on :7350 with the 2.5 bundle)

import { authDevice, connect, rpc, joinMatch, sendData, waitForState, dataMessages, playerOf, makeAsserter, sleep, OP, startMatchWithCardCondition } from "./nakamaClient.mjs";

const A = makeAsserter();
const open = [];
const TIMER_INCREASE_AMOUNT = 10;

async function main() {
  const stamp = Date.now();
  const dev = (n) => "ptb-2_5-live-" + stamp + "-" + n;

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

  const startMatchWithCardOn = (namePrefix, n, cardType, selectHolder, maxAttempts) =>
    startMatchWithCardCondition(startMatch, namePrefix, n, cardType, selectHolder, true, maxAttempts);
  const startMatchWithoutCardOn = (namePrefix, n, cardType, selectHolder, maxAttempts) =>
    startMatchWithCardCondition(startMatch, namePrefix, n, cardType, selectHolder, false, maxAttempts);
  const actorHolder = (s, clients) => clientOf(clients, s.currentTurnUserId);
  const nonActorHolder = (s, clients) => clients.find((c) => c.userId !== s.currentTurnUserId);

  A.group("L0. Happy path: timerIncrease consumes the card, broadcasts 5 then 1; counter untouched while the bomb is inactive (fresh match)");
  {
    const { matchId, clients, s, holder } = await startMatchWithCardOn("l0", 2, "timerIncrease", actorHolder);
    A.check("setup: bomb inactive at fresh match start", s.bomb.isActive === false, "isActive=" + s.bomb.isActive);
    const counterBefore = s.bomb.counterValue;
    const t0 = s.lastUpdated;

    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "timerIncrease", targetId: holder.userId });
    const after = await waitForState(holder, (st) => st.lastUpdated > t0, 8000);
    await sleep(250);

    A.check("counter unchanged while the bomb was inactive", after.bomb.counterValue === counterBefore,
      "before " + counterBefore + " after " + after.bomb.counterValue);
    A.check("bomb still inactive", after.bomb.isActive === false);
    A.check("timerIncrease removed from actor's hand despite the no-op effect",
      playerOf(after, holder.userId).handCards.indexOf("timerIncrease") === -1);
    A.check("actor hasUsedCardThisTurn set", playerOf(after, holder.userId).hasUsedCardThisTurn === true);
    A.check("no diceResult (opcode 4) for a card-driven timerIncrease", dataMessages(holder, OP.DICE_RESULT).length === 0);
    A.check("no bombExploded (opcode 2)", dataMessages(holder, OP.BOMB_EXPLODED).length === 0);

    const cu = dataMessages(holder, OP.CARD_USED).pop();
    A.check("cardUsed (opcode 5) received", !!cu && cu.type === "cardUsed" && cu.cardType === "timerIncrease");
    A.check("cardUsed actorId/targetId both the actor (self-targeted)",
      cu && cu.actorId === holder.userId && cu.targetId === holder.userId);
  }

  A.group("L1. Authority: one Power Card per turn (GDD §7) — timerIncrease after an earlier use is ignored");
  {
    const { matchId, clients, s, holder } = await startMatchWithCardOn("l1", 3, "timerIncrease", actorHolder);
    const t0 = s.lastUpdated;
    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "timerIncrease", targetId: holder.userId });
    const afterFirst = await waitForState(holder, (st) => st.lastUpdated > t0, 8000);
    await sleep(250);

    const statesBefore = holder.states.length;
    const cuBefore = dataMessages(holder, OP.CARD_USED).length;
    const counterBefore = afterFirst.bomb.counterValue;
    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "timerIncrease", targetId: holder.userId });
    await sleep(1500);

    A.check("no new matchState from the second card use", holder.states.length === statesBefore,
      "grew by " + (holder.states.length - statesBefore));
    A.check("no new cardUsed from the second card use", dataMessages(holder, OP.CARD_USED).length === cuBefore);
    A.check("counter unchanged by the rejected second use", latest(holder).bomb.counterValue === counterBefore);
  }

  A.group("L2. Authority: a non-turn player's timerIncrease is ignored");
  {
    const { matchId, clients, s, holder } = await startMatchWithCardOn("l2", 2, "timerIncrease", nonActorHolder);
    const statesBefore = holder.states.length;
    const cuBefore = dataMessages(holder, OP.CARD_USED).length;

    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "timerIncrease", targetId: holder.userId });
    await sleep(1500);

    A.check("no new matchState for a non-turn card use", holder.states.length === statesBefore,
      "grew by " + (holder.states.length - statesBefore));
    A.check("no cardUsed for a non-turn card use", dataMessages(holder, OP.CARD_USED).length === cuBefore);
    A.check("holder still has timerIncrease (nothing consumed)",
      playerOf(latest(holder), holder.userId).handCards.indexOf("timerIncrease") !== -1);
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
    const [c1] = clients;
    const statesBefore = c1.states.length;

    sendData(c1, matchId, OP.USE_CARD, { type: "useCard", cardType: "timerIncrease", targetId: c1.userId });
    await sleep(1500);

    A.check("no new matchState from a lobby-phase card use", c1.states.length === statesBefore,
      "grew by " + (c1.states.length - statesBefore));
    A.check("no cardUsed from a lobby-phase card use", dataMessages(c1, OP.CARD_USED).length === 0);
    A.check("still lobby phase", latest(c1).phase === "lobby");
  }

  A.group("L4. Authority: an other-player-targeted timerIncrease is ignored (self-only, unlike freeze/push/pull)");
  {
    const { matchId, clients, s, holder } = await startMatchWithCardOn("l4", 2, "timerIncrease", actorHolder);
    const other = clients.find((c) => c.userId !== holder.userId);
    const statesBefore = holder.states.length;
    const cuBefore = dataMessages(holder, OP.CARD_USED).length;

    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "timerIncrease", targetId: other.userId });
    await sleep(1500);

    A.check("no new matchState for an other-player-targeted timerIncrease", holder.states.length === statesBefore,
      "grew by " + (holder.states.length - statesBefore));
    A.check("no cardUsed for an other-player-targeted timerIncrease", dataMessages(holder, OP.CARD_USED).length === cuBefore);
    A.check("holder still has timerIncrease (nothing consumed)",
      playerOf(latest(holder), holder.userId).handCards.indexOf("timerIncrease") !== -1);
  }

  A.group("L5. Authority: using a card not in hand is ignored");
  {
    // Retry until the current-turn player's dealt hand does NOT include "timerIncrease" —
    // sending a timerIncrease useCard from them must then be a clean reject.
    const { matchId, clients, s, holder } = await startMatchWithoutCardOn("l5", 2, "timerIncrease", actorHolder);
    A.check("setup: holder does not actually hold timerIncrease", playerOf(s, holder.userId).handCards.indexOf("timerIncrease") === -1);
    const statesBefore = holder.states.length;
    const cuBefore = dataMessages(holder, OP.CARD_USED).length;

    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "timerIncrease", targetId: holder.userId });
    await sleep(1500);

    A.check("no new matchState for an unheld card", holder.states.length === statesBefore,
      "grew by " + (holder.states.length - statesBefore));
    A.check("no cardUsed for an unheld card", dataMessages(holder, OP.CARD_USED).length === cuBefore);
  }

  A.group("L6. Integration: timerIncrease adds exactly TIMER_INCREASE_AMOUNT to a REAL armed bomb, holder/explosion untouched");
  {
    const { matchId, clients, s } = await startMatch(["l6-A", "l6-B", "l6-C"]);
    const obs = clients[0];

    // Drive real rolls (whoever's turn it is) until a natural 6 arms the bomb, or give up
    // after a generous bound — this is a best-effort live confirmation; the exhaustive,
    // deterministic proof (including the inactive no-op case) lives in the harness
    // (groups KKKK/LLLL), which doesn't depend on rolling a real 6.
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
      // Only current-turn players may use a card — retry a couple of turns if the current
      // player has no timerIncrease card in hand by rolling once more to pass the turn along.
      let attempts = 0;
      let ready = latest(obs).phase === "playing" &&
        playerOf(latest(obs), latest(obs).currentTurnUserId).handCards.indexOf("timerIncrease") !== -1;
      while (!ready && attempts < 10) {
        const cur = latest(obs);
        if (cur.phase !== "playing") break;
        const roller = clients.find((c) => c.userId === cur.currentTurnUserId);
        const t0 = cur.lastUpdated;
        sendData(roller, matchId, OP.ROLL_DICE, { type: "rollDice" });
        await waitForState(obs, (s2) => s2.lastUpdated > t0, 8000).catch(() => {});
        await sleep(150);
        attempts++;
        ready = latest(obs).phase === "playing" && latest(obs).bomb.isActive &&
          playerOf(latest(obs), latest(obs).currentTurnUserId).handCards.indexOf("timerIncrease") !== -1;
      }
      const cur = latest(obs);
      if (!ready || cur.phase !== "playing" || !cur.bomb.isActive) {
        console.log("    (info) no current-turn player drew a timerIncrease card while the bomb stayed armed within the retry budget — skipping (rare)");
      } else {
        const actorClient = clients.find((c) => c.userId === cur.currentTurnUserId);
        const counterBefore = cur.bomb.counterValue;
        const holderBefore = cur.bomb.currentHolderUserId;
        const bombExplodedCountBefore = dataMessages(obs, OP.BOMB_EXPLODED).length;
        const t0 = cur.lastUpdated;
        sendData(actorClient, matchId, OP.USE_CARD, { type: "useCard", cardType: "timerIncrease", targetId: actorClient.userId });
        const after = await waitForState(obs, (s2) => s2.lastUpdated > t0, 8000);
        await sleep(150);

        A.check("counter increased by exactly TIMER_INCREASE_AMOUNT", after.bomb.counterValue === counterBefore + TIMER_INCREASE_AMOUNT,
          "before " + counterBefore + " after " + after.bomb.counterValue);
        A.check("bomb still active", after.bomb.isActive === true);
        A.check("bomb holder unchanged (timerIncrease never moves anyone)", after.bomb.currentHolderUserId === holderBefore);
        A.check("no new bombExploded from the timerIncrease", dataMessages(obs, OP.BOMB_EXPLODED).length === bombExplodedCountBefore);
      }
    }
  }
}

main().then(() => finish()).catch((e) => { console.error("\nFATAL: " + (e && e.stack ? e.stack : e)); finish(1); });

function finish(forceCode) {
  open.forEach((c) => { try { c.ws.close(); } catch {} });
  const fails = A.summary("LIVE 2.5 RESULT");
  const code = forceCode != null ? forceCode : (fails > 0 ? 1 : 0);
  if (code === 0) console.log("ALL LIVE 2.5 SCENARIOS PASSED");
  setTimeout(() => process.exit(code), 200);
}
