// E2E FULL-FLOW TEST — one continuous match walking chronologically through every
// shipped feature: 1.1 create/join/capacity, 1.2 ready/start/turn order, 1.3 dice &
// movement & auto-advance, 1.4 first-6 arms the bomb, 1.5 counter decrement to the
// 0 floor (inert), plus mid-game disconnect→reconnect slot retention.
//
// Unlike the per-feature live tests, this plays a single 4-player match end to end,
// so it catches cross-feature drift the isolated suites can miss. Run from tests/:
//   node e2e_full_flow.live.mjs
import {
  authDevice, connect, joinMatch, sendData, waitForState, dataMessages,
  rpc, playerOf, makeAsserter, sleep, OP, HTTP,
} from "./nakamaClient.mjs";

const A = makeAsserter();
const SETTLE = 300; // each roll emits two identical matchState broadcasts — let both land

function latestState(c) { return c.states[c.states.length - 1]; }

// Send a roll as the current-turn player; read the die value off the ROLLER's own
// socket (diceResult keyed by playerId), then wait for the advanced-turn state.
async function rollOnce(clients, matchId, state) {
  const curId = state.currentTurnUserId;
  const roller = clients.find((c) => c.userId === curId);
  if (!roller) throw new Error("current-turn player has no client: " + curId);
  const before = dataMessages(roller, OP.DICE_RESULT).filter((d) => d && d.playerId === curId).length;
  const prevUpdated = state.lastUpdated;
  sendData(roller, matchId, OP.ROLL_DICE, { type: "rollDice" });

  let value = null;
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const mine = dataMessages(roller, OP.DICE_RESULT).filter((d) => d && d.playerId === curId);
    if (mine.length > before) { value = mine[mine.length - 1].value; break; }
    await sleep(40);
  }
  if (value === null) throw new Error("no diceResult for " + roller.label);
  const newState = await waitForState(
    roller,
    (s) => s.lastUpdated > prevUpdated && s.currentTurnUserId !== curId,
    8000,
  );
  await sleep(SETTLE);
  return { roller, rollerId: curId, value, state: newState };
}

async function main() {
  // ---- Feature 1.1: health, auth, create, join 1..4, capacity reject ----
  A.group("1.1 — create & join");
  const health = await fetch(HTTP + "/healthcheck");
  A.check("server healthy", health.status === 200);

  const creds = [];
  for (let i = 0; i < 5; i++) creds.push(await authDevice("e2e-flow-device-" + i + "-" + Date.now()));
  const clients = [];
  for (let i = 0; i < 4; i++) clients.push(await connect(creds[i].token, "P" + (i + 1)));

  const created = JSON.parse(await rpc(clients[0], "rpcCreateMatch"));
  A.check("rpcCreateMatch returns a matchId", typeof created.matchId === "string" && created.matchId.length > 0);
  const matchId = created.matchId;

  for (let i = 0; i < 4; i++) {
    await joinMatch(clients[i], matchId);
    const s = await waitForState(clients[i], (st) => (st.players || []).length === i + 1, 8000);
    A.check("join " + (i + 1) + ": roster has " + (i + 1) + " player(s)", s.players.length === i + 1);
  }
  let s0 = latestState(clients[0]);
  A.check("phase is lobby before start", s0.phase === "lobby");
  A.check("nobody ready yet", s0.players.every((p) => p.ready === false));
  A.check("bomb inert in lobby", s0.bomb.isActive === false && s0.bomb.currentHolderUserId === null);

  const fifth = await connect(creds[4].token, "P5");
  let fifthRejected = false, fifthMsg = "";
  try { await joinMatch(fifth, matchId); } catch (e) { fifthRejected = true; fifthMsg = String(e.message || e); }
  A.check("5th join rejected (capacity)", fifthRejected, fifthMsg);
  fifth.ws.close();

  // ---- Feature 1.2: ready gating, auto-start, spawn tiles, turn order ----
  A.group("1.2 — ready & start");
  for (let i = 0; i < 3; i++) {
    sendData(clients[i], matchId, OP.READY, { type: "ready" });
    await waitForState(clients[0], (st) => playerOf(st, clients[i].userId)?.ready === true, 8000);
  }
  await sleep(400);
  A.check("3/4 ready: match NOT started", latestState(clients[0]).phase === "lobby");

  sendData(clients[3], matchId, OP.READY, { type: "ready" });
  const started = await waitForState(clients[0], (st) => st.phase === "playing", 8000);
  await sleep(SETTLE);
  A.check("all ready: phase -> playing", started.phase === "playing");
  const seatTiles = clients.map((c, i) => playerOf(started, c.userId).currentTile === i * 10);
  A.check("spawn tiles are 0/10/20/30 by seat", seatTiles.every(Boolean),
    JSON.stringify(clients.map((c) => playerOf(started, c.userId).currentTile)));
  const order = started.turnOrderUserIds;
  const ids = clients.map((c) => c.userId);
  A.check("turnOrder is a permutation of all 4", order.length === 4 && ids.every((id) => order.includes(id)));
  A.check("first turn = order[0]", started.currentTurnUserId === order[0]);
  const turnMsgs = dataMessages(clients[0], OP.TURN_CHANGED);
  A.check("turnChanged (3) received on start", turnMsgs.some((m) => m && m.currentPlayerId === order[0]));

  // ---- Feature 1.3: authority (out-of-turn ignored), movement, auto-advance ----
  A.group("1.3 — dice & movement");
  let cur = started;
  const notTurn = clients.find((c) => c.userId !== cur.currentTurnUserId);
  const statesBefore = clients[0].states.length;
  const diceBefore = dataMessages(notTurn, OP.DICE_RESULT).length;
  sendData(notTurn, matchId, OP.ROLL_DICE, { type: "rollDice" });
  await sleep(800);
  A.check("out-of-turn roll: silently ignored (no broadcast)",
    clients[0].states.length === statesBefore && dataMessages(notTurn, OP.DICE_RESULT).length === diceBefore);

  const preTile = playerOf(cur, cur.currentTurnUserId).currentTile;
  const preTurnId = cur.currentTurnUserId;
  const r1 = await rollOnce(clients, matchId, cur);
  cur = r1.state;
  A.check("die value in 1..6", r1.value >= 1 && r1.value <= 6, "got " + r1.value);
  A.check("moved (start+value)%40", playerOf(cur, r1.rollerId).currentTile === (preTile + r1.value) % 40);
  const expectNext = order[(order.indexOf(preTurnId) + 1) % 4];
  A.check("turn auto-advanced to next in order", cur.currentTurnUserId === expectNext);

  // ---- Feature 1.4: keep rolling until the first 6 arms the bomb ----
  A.group("1.4 — bomb arms on first 6");
  let armRoll = null, armState = null, rollsUntilSix = 0;
  if (cur.bomb.isActive) {
    // the 1.3 sanity roll itself was the first 6 — it is the arming roll
    armRoll = r1; armState = cur;
    console.log("    (bomb armed on the 1.3 sanity roll itself)");
  }
  for (let i = 0; i < 80 && !armRoll; i++) {
    const r = await rollOnce(clients, matchId, cur);
    cur = r.state; rollsUntilSix++;
    if (cur.bomb.isActive) { armRoll = r; armState = cur; }
    else if (r.value === 6) {
      A.check("6 rolled but bomb NOT active — IMPOSSIBLE", false, "arming failed");
      return finish();
    }
  }
  A.check("bomb armed within 80 rolls", armRoll !== null, "never rolled a 6?");
  if (!armRoll) return finish();
  A.check("arming roll was a 6", armRoll.value === 6, "value " + armRoll.value);
  A.check("holder = the roller of the first 6", armState.bomb.currentHolderUserId === armRoll.rollerId);
  A.check("holder hasBomb flag set", playerOf(armState, armRoll.rollerId).hasBomb === true);
  const freshCounter = armState.bomb.counterValue;
  A.check("fresh counter in [60,120] (arming roll did not decrement)", freshCounter >= 60 && freshCounter <= 120, "counter " + freshCounter);
  console.log("    (armed after " + rollsUntilSix + " roll(s), holder " + armRoll.roller.label + ", counter " + freshCounter + ")");

  // ---- Feature 1.5: every subsequent roll decrements by the value, any roller, clamp 0 ----
  A.group("1.5 — counter decrement to floor");
  const holderId = armState.bomb.currentHolderUserId;
  let expected = freshCounter, decrementExact = true, holderStable = true, sixSeenPostArm = false;
  let zeroReached = false, guard = 0;
  while (!zeroReached && guard < 120) {
    guard++;
    const r = await rollOnce(clients, matchId, cur);
    cur = r.state;
    if (r.value === 6) sixSeenPostArm = true;
    expected = Math.max(0, expected - r.value);
    if (cur.bomb.counterValue !== expected) {
      decrementExact = false;
      A.check("decrement mismatch", false, "expected " + expected + " got " + cur.bomb.counterValue + " (rolled " + r.value + ")");
      expected = cur.bomb.counterValue; // resync so we still finish the run
    }
    if (cur.bomb.currentHolderUserId !== holderId) holderStable = false;
    if (cur.bomb.counterValue === 0) zeroReached = true;
  }
  A.check("counter reached the 0 floor", zeroReached, "still " + cur.bomb.counterValue + " after " + guard + " rolls");
  A.check("every decrement was exactly the rolled value (clamped)", decrementExact);
  A.check("holder never changed post-arm (no transfer in 1.5)", holderStable);
  if (sixSeenPostArm) A.check("a post-arm 6 did not re-arm/transfer", holderStable && cur.bomb.currentHolderUserId === holderId);
  else console.log("    (no 6 rolled post-arm this run — no-re-arm covered by suite 1.4)");

  // at floor: two more rolls stay 0, active, nobody eliminated, still playing
  const z1 = await rollOnce(clients, matchId, cur); cur = z1.state;
  const z2 = await rollOnce(clients, matchId, cur); cur = z2.state;
  A.check("counter stays 0 at the floor", cur.bomb.counterValue === 0);
  A.check("bomb still active at 0 (inert resting state)", cur.bomb.isActive === true);
  A.check("no elimination at 0 (explosion is 1.6)", cur.players.every((p) => p.isAlive === true));
  A.check("match still playing", cur.phase === "playing");

  // ---- Reconnect: mid-game disconnect retains the slot, tile & bomb survive ----
  A.group("reconnect — playing-phase slot retention");
  const dcClient = clients.find((c) => c.userId !== cur.currentTurnUserId);
  const dcId = dcClient.userId, dcTok = creds[clients.indexOf(dcClient)].token;
  const preDc = playerOf(cur, dcId);
  dcClient.ws.close();
  const witness = clients.find((c) => c !== dcClient);
  await waitForState(witness, (st) => playerOf(st, dcId)?.connected === false, 8000);
  A.check("disconnect: slot retained with connected=false", true);
  const re = await connect(dcTok, dcClient.label + "-re");
  await joinMatch(re, matchId);
  const back = await waitForState(re, (st) => playerOf(st, dcId)?.connected === true, 8000);
  const post = playerOf(back, dcId);
  A.check("reconnect accepted mid-match", post.connected === true);
  A.check("tile survived the reconnect", post.currentTile === preDc.currentTile,
    "was " + preDc.currentTile + " now " + post.currentTile);
  A.check("hasBomb flag survived the reconnect", post.hasBomb === preDc.hasBomb);
  re.ws.close();

  finish();
  function finish() {
    for (const c of clients) { try { c.ws.close(); } catch {} }
    const failed = A.summary("E2E FULL FLOW (1.1 -> 1.5)");
    process.exit(failed ? 1 : 0);
  }
}

main().catch((e) => { console.error("E2E crashed:", e); process.exit(2); });
