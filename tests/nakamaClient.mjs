// Shared Nakama real-time test client — talks the Nakama REST + WebSocket protocol
// directly via Node 24 built-ins (global fetch + global WebSocket). No SDK needed.
// Used by feature_1_1.live.mjs and feature_1_2.live.mjs.

const HOST = process.env.NAKAMA_HOST || "127.0.0.1:7350";
export const HTTP = "http://" + HOST;
export const WS = "ws://" + HOST + "/ws";
const SERVER_KEY = process.env.NAKAMA_SERVER_KEY || "defaultkey";

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function decodeJwt(token) {
  const seg = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
  return JSON.parse(Buffer.from(seg, "base64").toString("utf8"));
}

export async function authDevice(deviceId) {
  const res = await fetch(HTTP + "/v2/account/authenticate/device?create=true", {
    method: "POST",
    headers: {
      Authorization: "Basic " + Buffer.from(SERVER_KEY + ":").toString("base64"),
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ id: deviceId }),
  });
  if (!res.ok) throw new Error("auth failed " + res.status + " " + (await res.text()));
  const j = await res.json();
  return { token: j.token, userId: decodeJwt(j.token).uid };
}

let CID = 0;
export function connect(token, label) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(WS + "?token=" + token);
    const c = { label, ws, userId: decodeJwt(token).uid, msgs: [], states: [], pending: new Map(), stateWaiters: [] };
    ws.addEventListener("message", (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      c.msgs.push(m);
      if (m.cid && c.pending.has(m.cid)) {
        const p = c.pending.get(m.cid); c.pending.delete(m.cid);
        if (m.error) p.reject(new Error(m.error.message || JSON.stringify(m.error)));
        else p.resolve(m);
      }
      if (m.match_data && String(m.match_data.op_code) === "1") {
        try {
          const obj = JSON.parse(Buffer.from(m.match_data.data || "", "base64").toString("utf8"));
          if (obj && obj.type === "matchState") {
            c.states.push(obj.state);
            c.stateWaiters = c.stateWaiters.filter((w) => {
              if (w.pred(obj.state)) { clearTimeout(w.timer); w.resolve(obj.state); return false; }
              return true;
            });
          }
        } catch { /* ignore decode errors */ }
      }
    });
    ws.addEventListener("open", () => resolve(c));
    ws.addEventListener("error", () => reject(new Error("ws connection error for " + label)));
  });
}

function request(c, key, body, timeout = 8000) {
  const cid = "q" + (++CID);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { c.pending.delete(cid); reject(new Error("timeout: " + key + " on " + c.label)); }, timeout);
    c.pending.set(cid, { resolve: (m) => { clearTimeout(timer); resolve(m); }, reject: (e) => { clearTimeout(timer); reject(e); } });
    c.ws.send(JSON.stringify({ cid, [key]: body }));
  });
}

export async function rpc(c, id, payload) {
  const m = await request(c, "rpc", { id, payload: payload || "" });
  return m.rpc ? m.rpc.payload : null;
}
export function joinMatch(c, matchId) { return request(c, "match_join", { match_id: matchId }); }
export function sendData(c, matchId, opCode, obj) {
  c.ws.send(JSON.stringify({
    match_data_send: { match_id: matchId, op_code: String(opCode), data: Buffer.from(JSON.stringify(obj)).toString("base64") },
  }));
}

// Resolve when a decoded opcode-1 state satisfies `pred` (checks already-received states too).
export function waitForState(c, pred, timeout = 6000) {
  for (let i = c.states.length - 1; i >= 0; i--) if (pred(c.states[i])) return Promise.resolve(c.states[i]);
  return new Promise((resolve, reject) => {
    const w = { pred, resolve };
    w.timer = setTimeout(() => { c.stateWaiters = c.stateWaiters.filter((x) => x !== w); reject(new Error("timeout waiting for state on " + c.label)); }, timeout);
    c.stateWaiters.push(w);
  });
}

// Decoded match-data envelopes of a given opcode that this client has received.
export function dataMessages(c, opCode) {
  return c.msgs
    .filter((m) => m.match_data && String(m.match_data.op_code) === String(opCode))
    .map((m) => { try { return JSON.parse(Buffer.from(m.match_data.data || "", "base64").toString("utf8")); } catch { return null; } });
}

export const playerOf = (s, uid) => (s.players || []).find((p) => p.userId === uid) || null;

// Card deals are real server RNG (Feature 2.1), so live tests that need a specific player
// to hold (or NOT hold) a given card at match start retry fresh matches until the deal
// lands right — used by feature_2_2.live.mjs and feature_2_3.live.mjs (previously two
// near-identical copies per file; consolidated here after a code-review finding). `startMatch`
// is the caller's own match-bootstrap closure (each test file names devices differently), so
// it's passed in rather than owned by this shared helper. `shouldHold=true` retries until
// `selectHolder`'s dealt hand CONTAINS cardType; `false` retries until it does NOT.
export async function startMatchWithCardCondition(startMatch, namePrefix, n, cardType, selectHolder, shouldHold, maxAttempts = 40) {
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const names = []; for (let i = 0; i < n; i++) names.push(namePrefix + "-a" + attempt + "-" + i);
    const { matchId, clients, s } = await startMatch(names);
    const holder = selectHolder(s, clients);
    const has = !!holder && playerOf(s, holder.userId).handCards.indexOf(cardType) !== -1;
    if (holder && has === shouldHold) {
      return { matchId, clients, s, holder };
    }
  }
  throw new Error("could not deal a hand " + (shouldHold ? "WITH" : "WITHOUT") + " '" + cardType + "' to the desired holder within " + maxAttempts + " attempts");
}

export function makeAsserter() {
  const st = { pass: 0, fail: 0, failures: [], group: "" };
  const fail = (name, detail) => { st.fail++; st.failures.push("[" + st.group + "] " + name + (detail ? " — " + detail : "")); console.log("  ✗ " + name + (detail ? "  (" + detail + ")" : "")); };
  const pass = (name) => { st.pass++; console.log("  ✓ " + name); };
  return {
    group: (n) => { st.group = n; console.log("\n== " + n + " =="); },
    check: (name, cond, detail) => { cond ? pass(name) : fail(name, detail); },
    eq: (name, a, e) => { const A = JSON.stringify(a), E = JSON.stringify(e); A === E ? pass(name) : fail(name, "expected " + E + " got " + A); },
    snap: (o) => JSON.parse(JSON.stringify(o)),
    summary: (label) => {
      console.log("\n" + "=".repeat(60));
      console.log(label + ": " + st.pass + " passed, " + st.fail + " failed, " + (st.pass + st.fail) + " total");
      if (st.failures.length) { console.log("\nFAILURES:"); st.failures.forEach((f) => console.log("  - " + f)); }
      return st.fail;
    },
  };
}

// Opcode constants (mirror of src/Types.ts).
export const OP = { MATCH_STATE: 1, BOMB_EXPLODED: 2, TURN_CHANGED: 3, DICE_RESULT: 4, CARD_USED: 5, ROLL_DICE: 10, USE_CARD: 11, END_TURN: 12, READY: 13 };
