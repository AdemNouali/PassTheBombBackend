# 💣 Pass The Bomb — Game Server (Backend)

A quick, friendly overview of the project and everything we've built so far.
**No technical background needed to read this** — it's meant to keep everyone in the loop.

---

## 🎮 What is "Pass The Bomb"?

Pass The Bomb is a **mobile multiplayer party game** (Android & iOS) for **2 to 4 players**.

The idea, in one breath:

- Players move around a **board of 40 tiles arranged in a circle**.
- One player is holding a **bomb** with a hidden countdown.
- Every time someone moves, the countdown ticks down — and the bomb can get **passed** from player to player as they move past each other.
- When the countdown hits **zero**, whoever is holding the bomb is **eliminated**. 💥
- **The last player standing wins.**

There are also **power cards** (freeze an opponent, push/pull them, add time to the bomb, dodge the bomb) to make it chaotic and fun.

---

## 🧠 What is "the Backend"? (this repository)

A game like this has **two parts**:

| Part | What it is | Where it lives |
|---|---|---|
| **The App** | What players see and tap on their phone (the board, characters, buttons, animations) | A separate project (built later) |
| **The Backend** ← *this repo* | The **"brain"** that runs all the game rules on a central server | Here |

**Why a central brain?** So nobody can cheat. 🛡️

The phone app **never** decides anything important. It just says *"this player tapped the dice button,"* and the **server** decides the result (the dice roll, who has the bomb, who's eliminated, whose turn it is) and tells every player at once. Think of the server as a **strict referee** that everyone has to trust — players can only *ask*, the referee *decides*.

```
   📱 Player phones                🧠 Game Server (this repo)         🗄️ Database
   "I tapped dice!"   ───────►     decides the real result    ──►    saves player data
   show the result    ◄───────     tells everyone the truth
```

---

## ✅ What we've built so far

We build this game **one feature at a time**, and each feature is fully tested and approved before we move on. Here's what's **done and working**:

### Feature 1.1 — Joining a Game Room ✅ (Done & approved)

This is the foundation: players can **connect and gather in the same game** before a match begins. Concretely, the server now correctly handles:

- 🟢 **Creating a game room** and letting **2, 3, or 4 players join** it.
- 👀 **Everyone sees the same live list** of who's in the room, kept up to date the instant someone joins or leaves.
- 🚪 **The room is capped at 4 players** — a 5th person is politely turned away ("Match is full").
- 🔁 **Reconnection is handled** — if a player's internet drops, their spot is **held for them** and they can **rejoin and pick up where they left off** (instead of being kicked out for good).
- 🚫 **No accidental duplicates** — a player can't join the same room twice.
- 🧩 **Every game room is completely separate** — players and data from one room **never leak** into another, even when many rooms run at the same time.
- 🧹 **Tidy-up built in** — abandoned/empty rooms clean themselves up automatically so nothing piles up.
- 🛡️ **Cheat-proof by design** — the server ignores any made-up or out-of-turn messages and never lets the app change anything it shouldn't.

> In plain words: **the "lobby" works** — people can reliably get into a game together, and the server keeps a single, trustworthy picture of who's there.

---

## 🔍 How we make sure it actually works

We don't just hope it works — we **prove it**:

- ✅ We wrote **38 automated tests** that spin up the real server and act like real players (joining, leaving, reconnecting, flooding it with simultaneous joins, running several games at once…).
- ✅ **All 38 pass.**
- ✅ During the review we **found and fixed 3 real bugs** before they could ever reach players (including one where a game could briefly accept more than 4 players, and one small "leftover room" issue).
- ✅ The server ran through everything with **zero crashes and zero errors**.

These tests stay in the project, so every future change can be **re-checked automatically** — nothing we've already built can quietly break.

---

## 🗺️ The bigger plan (roadmap)

Where Feature 1.1 fits in the overall journey:

| Stage | What it delivers | Status |
|---|---|---|
| **1.1 — Join a game room** | Players connect and gather together | ✅ **Done** |
| 1.2 — Turn order | Game starts; server decides whose turn it is | 🔜 Next |
| 1.3 — Dice & movement | Rolling dice and moving around the board | ⬜ Planned |
| 1.4–1.6 — The bomb | Assigning the bomb, the countdown, the explosion | ⬜ Planned |
| 1.7–1.9 — Passing, turns & winning | Bomb passing, turn flow, declaring a winner | ⬜ Planned |
| **Phase 2 — Power cards** | Freeze, push, pull, add-time, dodge | ⬜ Planned |
| **Phase 3 — The playable app** | The actual game players see and touch (Unity) | ⬜ Planned |
| **Phase 4 — Polish** | Art, sound, effects, performance | ⬜ Planned |
| **Phase 5 — Online & robustness** | Matchmaking, private rooms, reliability | ⬜ Planned |

We're at the very start of **Stage 1**, building the rock-solid foundation first. The "fun stuff" (bomb, explosions, cards, visuals) sits on top of this groundwork.

---

## 📚 A few words, explained

- **Server** — a always-on computer in the cloud that runs the game's rules for everyone.
- **Match / Game room** — one game session that 2–4 players share.
- **Backend** — the behind-the-scenes part (this repo). The opposite of the "frontend," which is the app players see.
- **Server-authoritative** — a fancy way of saying *"the server is the boss and the single source of truth,"* which is what makes the game fair and cheat-resistant.
- **Nakama** — the proven game-server technology we build on top of (so we don't reinvent the basics).

---

## 🛠️ For the technical team

Full engineering details live in the **`/Docs`** folder (architecture, server design, testing strategy, coding standards, roadmap). The server is built on **Nakama (TypeScript)** with a **PostgreSQL** database, runs locally via **Docker**, and the automated test suite is in **`/tests`**.

---

*This document is updated as we complete each feature, so it always reflects the latest progress.* 🚀
