// Visual demo for Feature 1.1: creates a match, joins 4 players, prints a
// formatted snapshot of the authoritative match state, then holds the four
// connections open so the match can also be viewed live in the Nakama Console.
// Run: node demo_4players.mjs   (stop with Ctrl-C / kill)

import { createRequire } from "module";
const require = createRequire(import.meta.url);
const { Client } = require("@heroiclabs/nakama-js");

const HOST = "127.0.0.1";
const PORT = "7350";
const USE_SSL = false;
const SERVER_KEY = "defaultkey";
const OP_MATCH_STATE = 1;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const decode = (d) => JSON.parse(typeof d === "string" ? d : new TextDecoder().decode(d));

async function connectPlayer(name) {
  const deviceId = "passthebomb-demo-" + name;
  const client = new Client(SERVER_KEY, HOST, PORT, USE_SSL);
  let session;
  try {
    session = await client.authenticateDevice(deviceId, true, name);
  } catch (_) {
    session = await client.authenticateDevice(deviceId, true); // username taken? fall back
  }
  const socket = client.createSocket(USE_SSL, false);
  const p = { name, client, session, socket, userId: session.user_id, latest: null };
  socket.onmatchdata = (md) => {
    if (Number(md.op_code) === OP_MATCH_STATE) p.latest = decode(md.data).state;
  };
  await socket.connect(session, false);
  return p;
}

function renderSnapshot(state, matchId, nameByUserId) {
  const bar = "─".repeat(86);
  const rows = [];
  rows.push("┌" + bar + "┐");
  rows.push("│ MATCH SNAPSHOT — bomb_realtime_match");
  rows.push("├" + bar + "┤");
  rows.push("│ Match ID : " + matchId);
  rows.push("│ Phase    : " + state.phase);
  rows.push("│ Players  : " + state.players.length + " / 4");
  rows.push("│ Turn     : " + (state.currentTurnUserId || "(none yet — turn order is assigned in Feature 1.2)"));
  rows.push(
    "│ Bomb     : " +
      (state.bomb.isActive ? "ACTIVE" : "inactive") +
      ", holder=" + (state.bomb.currentHolderUserId || "none") +
      ", counter=" + state.bomb.counterValue,
  );
  rows.push("├" + bar + "┤");
  rows.push(
    "│ " +
      "#".padEnd(3) +
      "Player".padEnd(8) +
      "Tile".padEnd(6) +
      "Alive".padEnd(7) +
      "Conn".padEnd(6) +
      "Bomb".padEnd(6) +
      "Cards".padEnd(7) +
      "UserId",
  );
  state.players.forEach((pl, i) => {
    rows.push(
      "│ " +
        String(i + 1).padEnd(3) +
        (nameByUserId[pl.userId] || pl.username || "?").padEnd(8) +
        String(pl.currentTile).padEnd(6) +
        (pl.isAlive ? "yes" : "no").padEnd(7) +
        (pl.connected ? "yes" : "no").padEnd(6) +
        (pl.hasBomb ? "yes" : "no").padEnd(6) +
        String(pl.handCards.length).padEnd(7) +
        pl.userId,
    );
  });
  rows.push("└" + bar + "┘");
  return rows.join("\n");
}

async function main() {
  const names = ["Alice", "Bob", "Carol", "Dave"];
  const players = [];

  const host = await connectPlayer(names[0]);
  players.push(host);
  let rpc = await host.client.rpc(host.session, "rpcCreateMatch", {});
  let pl = rpc.payload;
  if (typeof pl === "string") pl = JSON.parse(pl);
  const matchId = pl.matchId;
  console.log("\n[create] " + names[0] + " created match " + matchId);

  await host.socket.joinMatch(matchId);
  await sleep(300);
  console.log("[join]   " + names[0] + " joined   →  players in match: " + (host.latest ? host.latest.players.length : 1));

  for (let i = 1; i < names.length; i++) {
    const p = await connectPlayer(names[i]);
    players.push(p);
    await p.socket.joinMatch(matchId);
    await sleep(350);
    console.log("[join]   " + names[i] + " joined   →  players in match: " + (host.latest ? host.latest.players.length : i + 1));
  }
  await sleep(500);

  const nameByUserId = {};
  for (const p of players) nameByUserId[p.userId] = p.name;

  console.log("\n" + renderSnapshot(host.latest, matchId, nameByUserId) + "\n");
  console.log("✅ Match created with 4 connected players (authoritative server state shown above).");
  console.log("");
  console.log("View it LIVE in the Nakama Console:");
  console.log("   URL   : http://localhost:7351");
  console.log("   Login : admin / password");
  console.log("   Go to : Status → Matches   (the match id above; Size column = 4)");
  console.log("");
  console.log("Holding the 4 connections open so the match stays alive. (stop the process to end.)");

  let beat = 0;
  for (;;) {
    await sleep(15000);
    beat++;
    const cnt = host.latest ? host.latest.players.length : "?";
    console.log("[" + new Date().toISOString() + "] heartbeat #" + beat + " — match alive, connected players: " + cnt);
  }
}

main().catch((e) => {
  console.error("demo error:", e);
  process.exit(1);
});
