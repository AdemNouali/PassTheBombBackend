// Feature 1.7 — LIVE integration test against a running Nakama (Docker).
// Bomb transfer rules: per-step transfer (GDD §6 Rules 1-3, unified) during real, unseeded
// server dice rolls. Exact rule semantics (tie-break, dead-skip, chaining, same-step
// detonation) are proven exhaustively by the deterministic harness groups HHH-OOO; this
// test instead drives a real multi-player match and, for every roll, replicates the
// server's own per-step walk+transfer+explosion algorithm locally (the same pattern
// feature_1_3.live.mjs uses to predict a roll's destination tile from the announced value)
// to verify the ACTUAL post-roll state matches — across enough rolls to virtually guarantee
// both transfer directions (Rule 1: holder gives it away; Rule 2: non-holder receives it)
// are independently observed and verified at least once.
//
// Usage:  node tests/feature_1_7.live.mjs   (Nakama must be up on :7350 with the 1.7 bundle)

import { authDevice, connect, rpc, joinMatch, sendData, waitForState, dataMessages, playerOf, makeAsserter, sleep, OP } from "./nakamaClient.mjs";

const A = makeAsserter();
const open = [];
const BOARD_SIZE = 40;

const latest = (c) => c.states[c.states.length - 1];
const clientOf = (clients, uid) => clients.find((c) => c.userId === uid);

// Mirrors src/Match.ts handleRollDice's per-step loop exactly: advance -> transfer check ->
// decrement -> explode-and-halt; then the post-loop arming check. Returns the predicted
// post-roll players/bomb. The fresh counter on an arming roll (armedThisRoll=true) is
// server RNG and intentionally not predicted — only its [60,120] range is checked by the
// caller.
function simulateRoll(preState, rollerId, value) {
  const players = preState.players.map((p) => ({
    userId: p.userId, currentTile: p.currentTile, isAlive: p.isAlive, hasBomb: p.hasBomb,
  }));
  const bomb = {
    currentHolderUserId: preState.bomb.currentHolderUserId,
    counterValue: preState.bomb.counterValue,
    isActive: preState.bomb.isActive,
  };
  const wasActive = bomb.isActive;
  const mover = players.find((p) => p.userId === rollerId);
  let armedThisRoll = false;

  for (let step = 0; step < value; step++) {
    mover.currentTile = (mover.currentTile + 1) % BOARD_SIZE;
    if (bomb.isActive) {
      if (mover.hasBomb) {
        const other = players.find((p) => p.userId !== mover.userId && p.isAlive && p.currentTile === mover.currentTile);
        if (other) { mover.hasBomb = false; other.hasBomb = true; bomb.currentHolderUserId = other.userId; }
      } else if (bomb.currentHolderUserId) {
        const holder = players.find((p) => p.userId === bomb.currentHolderUserId);
        if (holder && holder.isAlive && holder.currentTile === mover.currentTile) {
          holder.hasBomb = false; mover.hasBomb = true; bomb.currentHolderUserId = mover.userId;
        }
      }
    }
    if (wasActive && bomb.counterValue > 0) {
      bomb.counterValue -= 1;
      if (bomb.counterValue === 0) {
        const holder = players.find((p) => p.userId === bomb.currentHolderUserId);
        if (holder) {
          const tile = holder.currentTile;
          players.forEach((p) => { if (p.isAlive && p.currentTile === tile) p.isAlive = false; });
          holder.hasBomb = false;
        }
        bomb.currentHolderUserId = null;
        bomb.isActive = false;
        bomb.counterValue = 0;
        break;
      }
    }
  }
  if (!wasActive && value === 6) {
    mover.hasBomb = true;
    bomb.currentHolderUserId = mover.userId;
    bomb.isActive = true;
    armedThisRoll = true;
  }
  return { players, bomb, armedThisRoll };
}

async function main() {
  const stamp = Date.now();
  const dev = (n) => "ptb-1_7-live-" + stamp + "-" + n;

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

  // Roll as the current-turn player, verify the result against the local oracle, and track
  // whether a Rule-1-style (holder gives it away) or Rule-2-style (non-holder receives it)
  // transfer was observed this roll.
  async function rollAndVerify(clients, matchId, obs, stats) {
    const pre = latest(obs);
    const roller = pre.currentTurnUserId;
    const rc = clientOf(clients, roller);
    const t0 = pre.lastUpdated;
    sendData(rc, matchId, OP.ROLL_DICE, { type: "rollDice" });
    const after = await waitForState(obs, (s) => s.lastUpdated > t0, 8000);
    const dr = dataMessages(obs, OP.DICE_RESULT).pop();
    await sleep(250); // settle the trailing duplicate broadcast before the next baseline

    const expected = simulateRoll(pre, roller, dr.value);
    stats.checked++;
    let mismatch = null;
    for (const ep of expected.players) {
      const ap = playerOf(after, ep.userId);
      if (!ap || ap.currentTile !== ep.currentTile || ap.isAlive !== ep.isAlive || ap.hasBomb !== ep.hasBomb) {
        mismatch = { userId: ep.userId, expected: ep, actual: ap };
        break;
      }
    }
    if (!mismatch) {
      if (expected.armedThisRoll) {
        if (after.bomb.isActive !== true || after.bomb.currentHolderUserId !== roller ||
            after.bomb.counterValue < 60 || after.bomb.counterValue > 120) {
          mismatch = { reason: "arming fields", actualBomb: after.bomb };
        }
      } else if (after.bomb.currentHolderUserId !== expected.bomb.currentHolderUserId ||
          after.bomb.isActive !== expected.bomb.isActive ||
          after.bomb.counterValue !== expected.bomb.counterValue) {
        mismatch = { reason: "bomb fields", expectedBomb: expected.bomb, actualBomb: after.bomb };
      }
    }
    if (mismatch) stats.mismatches.push({ roller, value: dr.value, mismatch });

    const preHolder = pre.bomb.currentHolderUserId;
    const postHolder = after.bomb.currentHolderUserId;
    if (preHolder === roller && postHolder !== null && postHolder !== roller) stats.sawRule1 = true;
    if (preHolder !== null && preHolder !== roller && postHolder === roller) stats.sawRule2 = true;

    return { roller, dr, after };
  }

  A.group("N0. Real, unseeded rolls in a 4-player match always match the local transfer oracle");
  {
    // A single match can run out of survivors (multi-elimination) before both transfer
    // directions happen to occur — that's bad luck in the SCENARIO, not a bug (every roll is
    // still verified exactly against the oracle either way). Retry with fresh matches, up to
    // a generous attempt ceiling, accumulating stats across attempts until both are seen.
    const stats = { checked: 0, mismatches: [], sawRule1: false, sawRule2: false };
    const MAX_ROLLS_PER_MATCH = 150;
    const MAX_ATTEMPTS = 5;
    for (let attempt = 0; attempt < MAX_ATTEMPTS && !(stats.sawRule1 && stats.sawRule2); attempt++) {
      const { matchId, clients } = await startMatch(["t" + attempt + "-A", "t" + attempt + "-B", "t" + attempt + "-C", "t" + attempt + "-D"]);
      const obs = clients[0];
      for (let k = 0; k < MAX_ROLLS_PER_MATCH && !(stats.sawRule1 && stats.sawRule2); k++) {
        const alive = latest(obs).players.filter((p) => p.isAlive);
        if (alive.length < 2) break; // nobody left to transfer with in this match
        await rollAndVerify(clients, matchId, obs, stats);
      }
    }
    A.check("every rolled state matched the local per-step transfer oracle (" + stats.checked + " rolls checked)",
      stats.mismatches.length === 0,
      stats.mismatches.length ? JSON.stringify(stats.mismatches[0]) : "");
    A.check("Rule 1 (holder passes another player) was observed and verified at least once", stats.sawRule1);
    A.check("Rule 2 (non-holder passes the holder) was observed and verified at least once", stats.sawRule2);
  }
}

main().then(() => finish()).catch((e) => { console.error("\nFATAL: " + (e && e.stack ? e.stack : e)); finish(1); });

function finish(forceCode) {
  open.forEach((c) => { try { c.ws.close(); } catch {} });
  const fails = A.summary("LIVE 1.7 RESULT");
  const code = forceCode != null ? forceCode : (fails > 0 ? 1 : 0);
  if (code === 0) console.log("ALL LIVE 1.7 SCENARIOS PASSED");
  setTimeout(() => process.exit(code), 200);
}
