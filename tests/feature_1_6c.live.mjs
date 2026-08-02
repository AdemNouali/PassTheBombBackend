// Feature 1.6c — LIVE integration test against a running Nakama (Docker).
// Quick-play matchmaking: rpcFindOrCreateMatch joins an open lobby if one exists, or
// creates one; a started match is no longer discoverable; rpcCreateMatch keeps working
// unchanged and its matches are equally discoverable by find-or-create.
//
// Usage:  node tests/feature_1_6c.live.mjs   (Nakama must be up on :7350)
//
// Assumes a reasonably clean local Docker Nakama instance — i.e. no OTHER lobby-phase
// bomb_realtime_match left open by a concurrently running test process. Every existing
// live test in this suite fully readies-up or closes its clients before exiting, and an
// abandoned lobby match empties (and self-reaps) the moment its last client disconnects,
// so this holds when tests are run sequentially per Docs/TESTING_STRATEGY.md.

import { authDevice, connect, rpc, joinMatch, sendData, waitForState, playerOf, makeAsserter, sleep, OP } from "./nakamaClient.mjs";

const A = makeAsserter();
const open = [];

async function main() {
  const stamp = Date.now();
  const dev = (n) => "ptb-1_6c-live-" + stamp + "-" + n;

  async function freshClient(n) {
    const auth = await authDevice(dev(n));
    const c = await connect(auth.token, n);
    open.push(c);
    return c;
  }

  let sharedMatchId;
  let a1, b1, c1, d1;

  A.group("M0. Find-or-create with no open lobby creates a new match");
  {
    a1 = await freshClient("m0-A");
    const res = JSON.parse(await rpc(a1, "rpcFindOrCreateMatch"));
    A.check("created a new match", res.created === true, JSON.stringify(res));
    A.check("returned a matchId", typeof res.matchId === "string" && res.matchId.length > 0);
    await joinMatch(a1, res.matchId);
    await waitForState(a1, (s) => s.players.length === 1);
    // Nakama's match registry (what nk.matchList reads) takes ~1s after nk.matchCreate
    // to make a match discoverable (measured against 3.22.0 — see SERVER_ARCHITECTURE.md
    // "Match Label Lifecycle"). Settle well past that before relying on discovery.
    await sleep(1500);
    sharedMatchId = res.matchId;
  }

  A.group("M1. A second find-or-create call joins the SAME open lobby");
  {
    b1 = await freshClient("m1-B");
    const res = JSON.parse(await rpc(b1, "rpcFindOrCreateMatch"));
    A.check("found the existing lobby (not created)", res.created === false, JSON.stringify(res));
    A.check("same matchId as the first client's match", res.matchId === sharedMatchId, res.matchId + " vs " + sharedMatchId);
    await joinMatch(b1, res.matchId);
    const s = await waitForState(b1, (st) => st.players.length === 2);
    A.check("both clients present in the joined match", !!playerOf(s, a1.userId) && !!playerOf(s, b1.userId));
  }

  A.group("M2. Once the match starts, find-or-create stops discovering it");
  {
    c1 = await freshClient("m2-C");
    d1 = await freshClient("m2-D");
    await joinMatch(c1, sharedMatchId);
    await joinMatch(d1, sharedMatchId);
    await waitForState(d1, (s) => s.players.length === 4);

    [a1, b1, c1, d1].forEach((c) => sendData(c, sharedMatchId, OP.READY, { type: "ready" }));
    const started = await waitForState(d1, (s) => s.phase === "playing");
    A.check("match reached playing with 4 players", started.phase === "playing" && started.players.length === 4);
    await sleep(1500); // let the "playing" matchLabelUpdate propagate through the registry too

    const e1 = await freshClient("m2-E");
    const res = JSON.parse(await rpc(e1, "rpcFindOrCreateMatch"));
    A.check("a NEW match was created (previous lobby no longer discoverable)", res.created === true, JSON.stringify(res));
    A.check("different matchId from the started match", res.matchId !== sharedMatchId, res.matchId);
    await joinMatch(e1, res.matchId);
    const sNew = await waitForState(e1, (s) => s.players.length === 1);
    A.check("new match is a fresh lobby", sNew.phase === "lobby");
  }

  A.group("M3. rpcCreateMatch still works unchanged and is equally discoverable");
  {
    const f1 = await freshClient("m3-F");
    const created = JSON.parse(await rpc(f1, "rpcCreateMatch"));
    A.check("rpcCreateMatch returns a matchId", typeof created.matchId === "string" && created.matchId.length > 0);
    await joinMatch(f1, created.matchId);
    await waitForState(f1, (s) => s.players.length === 1);
    await sleep(1500); // registry propagation settle, same as M0/M1 above

    const g1 = await freshClient("m3-G");
    const res = JSON.parse(await rpc(g1, "rpcFindOrCreateMatch"));
    A.check("find-or-create discovers the rpcCreateMatch-made lobby",
      res.created === false && res.matchId === created.matchId, JSON.stringify(res));
  }
}

main().then(() => finish()).catch((e) => { console.error("\nFATAL: " + (e && e.stack ? e.stack : e)); finish(1); });

function finish(forceCode) {
  open.forEach((c) => { try { c.ws.close(); } catch {} });
  const fails = A.summary("LIVE 1.6c RESULT");
  const code = forceCode != null ? forceCode : (fails > 0 ? 1 : 0);
  if (code === 0) console.log("ALL LIVE 1.6c SCENARIOS PASSED");
  setTimeout(() => process.exit(code), 200);
}
