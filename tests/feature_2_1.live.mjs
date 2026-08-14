// Feature 2.1 — LIVE integration test against a running Nakama (Docker).
// Card Data Model & Distribution: every player is dealt a full, duplicate-free starting
// hand (2 distinct CardTypes) the moment the match starts, and a full hand is left
// untouched as turns cycle. The turn-start "top-off" branch (a freed slot refilling when
// that player's turn starts) has no real client-triggered path yet — card consumption
// ships in Feature 2.2+ — so that half of the mechanism is exhaustively covered by the
// deterministic harness (group VVV) instead; this test proves the real wire delivers the
// dealt hands correctly to every client and that they survive live play untouched.
//
// Usage:  node tests/feature_2_1.live.mjs   (Nakama must be up on :7350 with the 2.1 bundle)

import { authDevice, connect, rpc, joinMatch, sendData, waitForState, playerOf, makeAsserter, sleep, OP } from "./nakamaClient.mjs";

const A = makeAsserter();
const open = [];
const ALL_CARD_TYPES = ["freeze", "push", "pull", "timerIncrease", "skip"];

const latest = (c) => c.states[c.states.length - 1];

async function main() {
  const stamp = Date.now();
  const dev = (n) => "ptb-2_1-live-" + stamp + "-" + n;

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
    // Wait for EVERY client to observe the started state, not just one — each socket gets
    // its own broadcast, and the last joiner isn't guaranteed to have it yet just because
    // the first one does.
    let s = null;
    for (const c of clients) s = await waitForState(c, (st) => st.phase === "playing");
    return { matchId, clients, s };
  }

  function assertFullDuplicateFreeHands(label, s, clients) {
    for (const c of clients) {
      const p = playerOf(s, c.userId);
      A.check(label + ": " + c.label + " hand size 2", !!p && p.handCards.length === 2);
      if (!p || p.handCards.length !== 2) continue;
      A.check(label + ": " + c.label + " hand has no duplicate", p.handCards[0] !== p.handCards[1]);
      A.check(label + ": " + c.label + " hand cards are valid CardTypes",
        p.handCards.every((ct) => ALL_CARD_TYPES.indexOf(ct) !== -1));
    }
  }

  A.group("L0. 2/3/4-player matches: every player dealt a full, duplicate-free starting hand");
  {
    for (const n of [2, 3, 4]) {
      const names = []; for (let i = 0; i < n; i++) names.push("l0-" + n + "p-" + i);
      const { clients, s } = await startMatch(names);
      assertFullDuplicateFreeHands(n + "p", s, clients);
      // Every client's own view of the state agrees (full state broadcast, not per-player).
      for (const c of clients) {
        const own = latest(c);
        assertFullDuplicateFreeHands(n + "p (as seen by " + c.label + ")", own, clients);
      }
    }
  }

  A.group("L1. Card type variety across independent deals (statistical, real RNG)");
  {
    const seen = {};
    const MATCHES = 8;
    for (let i = 0; i < MATCHES; i++) {
      const { s } = await startMatch(["l1-" + i + "-A", "l1-" + i + "-B"]);
      for (const p of s.players) p.handCards.forEach((ct) => { seen[ct] = true; });
    }
    console.log("    (info) card types observed across " + MATCHES + " matches: " + Object.keys(seen).sort().join(", "));
    A.check("more than one card type observed across " + MATCHES + " matches", Object.keys(seen).length > 1);
  }

  A.group("L2. Full hands are untouched as turns cycle through real rolls");
  {
    const { matchId, clients, s } = await startMatch(["l2-A", "l2-B", "l2-C"]);
    const before = {};
    for (const p of s.players) before[p.userId] = p.handCards.slice();
    const obs = clients[0];

    // Roll a few real turns. Safe from bomb interference: card fields are never touched by
    // movement, transfer, or explosion logic, and a handful of rolls can't reach the
    // minimum 60-step detonation floor even if a 6 arms the bomb along the way.
    for (let k = 0; k < 5; k++) {
      const st = latest(obs);
      const roller = clients.find((c) => c.userId === st.currentTurnUserId);
      const t0 = st.lastUpdated;
      sendData(roller, matchId, OP.ROLL_DICE, { type: "rollDice" });
      await waitForState(obs, (s2) => s2.lastUpdated > t0, 8000);
      await sleep(250);
    }

    const after = latest(obs);
    for (const p of after.players) {
      A.eq("hand for " + p.userId + " unchanged after 5 live rolls", p.handCards, before[p.userId]);
    }
  }
}

main().then(() => finish()).catch((e) => { console.error("\nFATAL: " + (e && e.stack ? e.stack : e)); finish(1); });

function finish(forceCode) {
  open.forEach((c) => { try { c.ws.close(); } catch {} });
  const fails = A.summary("LIVE 2.1 RESULT");
  const code = forceCode != null ? forceCode : (fails > 0 ? 1 : 0);
  if (code === 0) console.log("ALL LIVE 2.1 SCENARIOS PASSED");
  setTimeout(() => process.exit(code), 200);
}
