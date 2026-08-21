// Feature 2.2 — LIVE integration + authority test against a running Nakama (Docker).
// Freeze Card: useCard (opcode 11) with cardType "freeze" sets the target's isFrozen,
// removes the card from the actor's hand, enforces GDD §7's one-card-per-turn cap, and
// only the current-turn player may use it. cardUsed (opcode 5) then matchState (opcode 1)
// are broadcast on success; every rejection path leaves state and broadcasts untouched.
//
// Card deals are real server RNG (Feature 2.1), so several scenarios need a specific
// player to hold "freeze" (or NOT hold it) at match start. Rather than special-casing the
// server, each such scenario retries with a fresh match until the deal lands the way the
// scenario needs — expected within a handful of attempts (each hand independently has a
// 2/5 chance of holding a given card type).
//
// Usage:  node tests/feature_2_2.live.mjs   (Nakama must be up on :7350 with the 2.2 bundle)

import { authDevice, connect, rpc, joinMatch, sendData, waitForState, dataMessages, playerOf, makeAsserter, sleep, OP, startMatchWithCardCondition } from "./nakamaClient.mjs";

const A = makeAsserter();
const open = [];

async function main() {
  const stamp = Date.now();
  const dev = (n) => "ptb-2_2-live-" + stamp + "-" + n;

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

  // Retries fresh matches (unique device ids per attempt, so no reconnect ambiguity) until
  // `selectHolder`'s dealt hand contains (or, for the "without" variant, excludes) cardType.
  // Shared with feature_2_3.live.mjs via nakamaClient.mjs (consolidated after a code-review
  // finding — this file's own `startMatch` closure is passed in since device naming differs
  // per test file).
  const startMatchWithCardOn = (namePrefix, n, cardType, selectHolder, maxAttempts) =>
    startMatchWithCardCondition(startMatch, namePrefix, n, cardType, selectHolder, true, maxAttempts);
  const startMatchWithoutCardOn = (namePrefix, n, cardType, selectHolder, maxAttempts) =>
    startMatchWithCardCondition(startMatch, namePrefix, n, cardType, selectHolder, false, maxAttempts);
  const actorHolder = (s, clients) => clientOf(clients, s.currentTurnUserId);
  const nonActorHolder = (s, clients) => clients.find((c) => c.userId !== s.currentTurnUserId);

  A.group("L0. Happy path: freeze sets isFrozen, removes the card, broadcasts 5 then 1");
  {
    const { matchId, clients, s, holder } = await startMatchWithCardOn("l0", 2, "freeze", actorHolder);
    const target = clients.find((c) => c.userId !== holder.userId);
    const t0 = s.lastUpdated;

    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "freeze", targetId: target.userId });
    const after = await waitForState(holder, (st) => st.lastUpdated > t0, 8000);
    await waitForState(target, (st) => st.lastUpdated > t0, 8000);
    await sleep(250);

    A.check("target isFrozen in the wire state", playerOf(after, target.userId).isFrozen === true);
    A.check("freeze removed from actor's hand", playerOf(after, holder.userId).handCards.indexOf("freeze") === -1);
    A.check("actor hasUsedCardThisTurn set", playerOf(after, holder.userId).hasUsedCardThisTurn === true);

    const cu = dataMessages(holder, OP.CARD_USED).pop();
    A.check("cardUsed (opcode 5) received", !!cu && cu.type === "cardUsed");
    A.check("cardUsed cardType is freeze", cu && cu.cardType === "freeze");
    A.check("cardUsed actorId is the holder", cu && cu.actorId === holder.userId);
    A.check("cardUsed targetId matches", cu && cu.targetId === target.userId);
    const cuOnTarget = dataMessages(target, OP.CARD_USED).pop();
    A.check("target's own socket also received cardUsed", !!cuOnTarget && cuOnTarget.targetId === target.userId);
  }

  A.group("L1. Authority: one Power Card per turn (GDD §7) — second use is ignored");
  {
    const { matchId, clients, s, holder } = await startMatchWithCardOn("l1", 3, "freeze", actorHolder);
    const target = clients.find((c) => c.userId !== holder.userId);
    const t0 = s.lastUpdated;
    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "freeze", targetId: target.userId });
    const afterFirst = await waitForState(holder, (st) => st.lastUpdated > t0, 8000);
    await sleep(250);

    const remaining = playerOf(afterFirst, holder.userId).handCards[0]; // 1 card left, whatever it is
    const statesBefore = holder.states.length;
    const cuBefore = dataMessages(holder, OP.CARD_USED).length;
    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: remaining, targetId: target.userId });
    await sleep(1500);

    A.check("no new matchState from the second card use", holder.states.length === statesBefore,
      "grew by " + (holder.states.length - statesBefore));
    A.check("no new cardUsed from the second card use", dataMessages(holder, OP.CARD_USED).length === cuBefore);
    A.check("actor's hand untouched by the rejected second use",
      JSON.stringify(playerOf(holder.states[holder.states.length - 1], holder.userId).handCards) === JSON.stringify(playerOf(afterFirst, holder.userId).handCards));
  }

  A.group("L2. Authority: a non-turn player's useCard is ignored");
  {
    const { matchId, clients, s, holder } = await startMatchWithCardOn("l2", 2, "freeze", nonActorHolder);
    const actor = clientOf(clients, s.currentTurnUserId);
    const statesBefore = holder.states.length;
    const cuBefore = dataMessages(holder, OP.CARD_USED).length;

    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "freeze", targetId: actor.userId });
    await sleep(1500);

    A.check("no new matchState for a non-turn card use", holder.states.length === statesBefore,
      "grew by " + (holder.states.length - statesBefore));
    A.check("no cardUsed for a non-turn card use", dataMessages(holder, OP.CARD_USED).length === cuBefore);
    A.check("holder still has freeze (nothing consumed)",
      playerOf(holder.states[holder.states.length - 1], holder.userId).handCards.indexOf("freeze") !== -1);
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

    sendData(c1, matchId, OP.USE_CARD, { type: "useCard", cardType: "freeze", targetId: c2.userId });
    await sleep(1500);

    A.check("no new matchState from a lobby-phase card use", c1.states.length === statesBefore,
      "grew by " + (c1.states.length - statesBefore));
    A.check("no cardUsed from a lobby-phase card use", dataMessages(c1, OP.CARD_USED).length === 0);
    A.check("still lobby phase", c1.states[c1.states.length - 1].phase === "lobby");
  }

  A.group("L4. Authority: self-target freeze is ignored");
  {
    const { matchId, clients, s, holder } = await startMatchWithCardOn("l4", 2, "freeze", actorHolder);
    const statesBefore = holder.states.length;
    const cuBefore = dataMessages(holder, OP.CARD_USED).length;

    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "freeze", targetId: holder.userId });
    await sleep(1500);

    A.check("no new matchState for a self-targeted freeze", holder.states.length === statesBefore,
      "grew by " + (holder.states.length - statesBefore));
    A.check("no cardUsed for a self-targeted freeze", dataMessages(holder, OP.CARD_USED).length === cuBefore);
    A.check("holder not frozen", playerOf(holder.states[holder.states.length - 1], holder.userId).isFrozen === false);
  }

  A.group("L5. Authority: using a card not in hand is ignored");
  {
    // Retry until the current-turn player's dealt hand does NOT include "freeze" — sending
    // a freeze useCard from them must then be a clean reject.
    const { matchId, clients, s, holder } = await startMatchWithoutCardOn("l5", 2, "freeze", actorHolder);
    const target = clients.find((c) => c.userId !== holder.userId);
    A.check("setup: holder does not actually hold freeze", playerOf(s, holder.userId).handCards.indexOf("freeze") === -1);
    const statesBefore = holder.states.length;
    const cuBefore = dataMessages(holder, OP.CARD_USED).length;

    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "freeze", targetId: target.userId });
    await sleep(1500);

    A.check("no new matchState for an unheld card", holder.states.length === statesBefore,
      "grew by " + (holder.states.length - statesBefore));
    A.check("no cardUsed for an unheld card", dataMessages(holder, OP.CARD_USED).length === cuBefore);
  }

  A.group("L6. Integration: freeze actually skips the target's next turn end-to-end");
  {
    const { matchId, clients, s, holder } = await startMatchWithCardOn("l6", 2, "freeze", actorHolder);
    const target = clients.find((c) => c.userId !== holder.userId);
    const t0 = s.lastUpdated;

    sendData(holder, matchId, OP.USE_CARD, { type: "useCard", cardType: "freeze", targetId: target.userId });
    await waitForState(holder, (st) => st.lastUpdated > t0, 8000);
    await sleep(250);

    // Actor rolls to end their own turn. With only 2 players, the frozen target's turn is
    // consumed silently and the turn wraps straight back to the actor (GDD §7 / Feature 1.8).
    const t1 = holder.states[holder.states.length - 1].lastUpdated;
    sendData(holder, matchId, OP.ROLL_DICE, { type: "rollDice" });
    const after = await waitForState(holder, (st) => st.lastUpdated > t1, 8000);
    await sleep(250);

    A.check("turn returned to the actor (target's frozen turn was consumed)", after.currentTurnUserId === holder.userId);
    A.check("target's isFrozen cleared by the consumed turn", playerOf(after, target.userId).isFrozen === false);
  }
}

main().then(() => finish()).catch((e) => { console.error("\nFATAL: " + (e && e.stack ? e.stack : e)); finish(1); });

function finish(forceCode) {
  open.forEach((c) => { try { c.ws.close(); } catch {} });
  const fails = A.summary("LIVE 2.2 RESULT");
  const code = forceCode != null ? forceCode : (fails > 0 ? 1 : 0);
  if (code === 0) console.log("ALL LIVE 2.2 SCENARIOS PASSED");
  setTimeout(() => process.exit(code), 200);
}
