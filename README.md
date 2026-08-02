# 💣 Pass The Bomb — Game Server (Backend)

A quick, friendly overview of the project and everything we've built so far.
**No technical background needed to read this** — it's meant to keep everyone in the loop.

---

## 🎮 What is "Pass The Bomb"?

Pass The Bomb is a **mobile multiplayer party game** (Android & iOS) for **2 to 4 players**.

The idea, in one breath:

- Players move around a **board of 40 tiles arranged in a circle**.
- One player is holding a **bomb** with a **countdown** — and everyone can **see the number of steps remaining** on screen.
- Every time someone moves, the countdown ticks down (by the number of steps moved) — and the bomb can get **passed** from player to player as they move past each other.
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
- 🔁 **Connection drops are handled gracefully** — a player losing their internet **never crashes the game** for everyone else, and their spot can be **saved so they can rejoin** (the exact rule for the waiting room vs. a live game is spelled out in Feature 1.2 below).
- 🚫 **No accidental duplicates** — a player can't join the same room twice.
- 🧩 **Every game room is completely separate** — players and data from one room **never leak** into another, even when many rooms run at the same time.
- 🧹 **Tidy-up built in** — abandoned/empty rooms clean themselves up automatically so nothing piles up.
- 🛡️ **Cheat-proof by design** — the server ignores any made-up or out-of-turn messages and never lets the app change anything it shouldn't.

> In plain words: **the "lobby" works** — people can reliably get into a game together, and the server keeps a single, trustworthy picture of who's there.

---

### Feature 1.2 — Starting the Match & Turn Order ✅ (Done & approved)

Once everyone is gathered in the room, this feature handles the **moment the game begins**:

- 🙋 **"Ready up" to begin** — each player taps a **Ready** button when they're set. The match **starts on its own the instant everyone in the room is ready** (as long as there are at least 2 players). There's no "host" who has to press start, and **nobody can start early or force anyone else** to be ready.
- 🎲 **Fair, random turn order** — when the match starts, the server **shuffles the playing order at random**, so who goes first is pure luck and is different every game.
- 📍 **Even starting positions** — players are placed at **evenly spaced spots** around the circular board, so nobody starts bunched up together.
- 📣 **Everyone is told together** — the moment the game starts, **all players are notified at the same time** that it has begun and **whose turn it is**.
- ⛔ **No sneaking into a game in progress** — once a match has started, **latecomers are turned away**; you can only join while the room is still waiting.
- 🔁 **Drop & rejoin during a game** — if a player loses their connection **mid-game**, their **spot and progress are saved**, and they can **reconnect to the exact same game and keep playing**. (Before the game starts, leaving the waiting room simply frees the spot for someone else.)
- 🧯 **Clean shut-down if everyone leaves** — if every player disconnects from a game in progress, the server **closes that game neatly** instead of leaving an empty game hanging around.

> In plain words: **the game now moves from "waiting room" to "let's play"** — fairly, automatically, and with everyone told whose move it is.
>
> *Heads-up:* this step sets up the **turn order and starting spots**. The **dice, moving around the board, and the bomb itself** are the very next features.

---

### Feature 1.3 — Rolling the Dice & Moving ✅ (Done & approved)

Now the game actually **moves**. On your turn, this feature handles **rolling the dice and walking your character around the board**:

- 🎲 **The server rolls the dice, not your phone** — you tap to roll, but the **result (a fair 1–6) is decided by the server**. Nobody can tamper with their phone to force a lucky six.
- 🚶 **You move exactly what you rolled** — your character walks that many tiles around the circular board, and **loops neatly from the end back to the start** (going past the last tile wraps around to the beginning), just like a real board game.
- 🔄 **Turns pass automatically** — the instant your move finishes, it becomes the **next player's turn**, and **everyone is told immediately** whose turn it is. There's no "end turn" button to remember.
- 🛡️ **One roll, on your turn only** — you can roll **only when it's your turn**, and only **once**. Rolling out of turn, rolling twice, or sending a made-up dice number are all **quietly ignored by the referee**.
- 💪 **Built so it can't break** — even if the network hiccups at the worst possible moment, the game **can never let you move twice or get stuck half-way through a move** — it always lands in a single, clean state that every player agrees on.

> In plain words: **players can now take turns rolling and moving around the board**, with the server as the fair referee for every roll.
>
> *Two honest notes:* (1) the **bomb isn't in the game yet** — this feature is purely about rolling and moving; the bomb, its countdown, and explosions are the next features. (2) For now, if it becomes someone's turn while they're disconnected, the game **politely waits for them to reconnect** — smarter automatic turn-skipping is a planned later step.

---

### Feature 1.4 — Getting the Bomb into Play ✅ (Done & approved)

Now the star of the game shows up: **the bomb**. This feature decides **who starts holding it**.

- 🎲 **The bomb goes to the first player to roll a 6** — as players take their turns rolling, the **very first person to roll a six** is handed the bomb. It's pure luck of the draw, and the **server (the referee) decides it** — no phone can fake a six to grab or dodge the bomb.
- ⏱️ **A countdown appears with it** — the moment the bomb is handed out, the server gives it a **random countdown between 60 and 120 "steps."** (The countdown only actually *ticks down* as people move around — that's the very next feature.)
- 🔒 **Only one bomb, handed out once** — once the bomb is in play it **stays with that first holder**; rolling another six later does **not** create a second bomb or reshuffle it. (Passing the bomb between players as they move past each other is a later feature.)
- 👀 **Everyone sees it at the same instant** — the moment the bomb is assigned, **all players see who's holding it and the same countdown number**.
- 🛡️ **Still cheat-proof** — an out-of-turn or otherwise-invalid roll can **never** sneak the bomb to someone.

> In plain words: **the bomb now enters the game** — handed to the first player unlucky (or lucky?) enough to roll a six, with a random countdown everyone can see.
>
> *Honest note:* the bomb is now **armed but harmless** — nothing makes it tick down or explode yet. The **countdown decreasing**, **passing the bomb**, and the **explosion** are the next few features.

---

### Feature 1.5 — The Countdown Starts Ticking Down ✅ (Done & approved)

Now the bomb's countdown **comes to life**. Once the bomb is in play, this feature makes the number **tick down as players move**:

- ⏱️ **Every move ticks the countdown down** — each time a player moves, the countdown drops by **exactly the number of steps they moved** (roll a 4, the countdown goes down by 4). Everyone watches the same number fall.
- 👣 **It counts down no matter who moves** — it's **one shared countdown for the whole table**, not just the bomb-holder's. Anyone's move ticks it down, so the pressure builds on everyone.
- 🛑 **It never goes below zero** — if a player rolls more steps than the countdown has left, it simply **stops at zero** instead of going negative.
- 🆕 **The starting number stays fresh** — the lucky six that first hands out the bomb **doesn't immediately eat into** the brand-new countdown; the ticking begins on the moves that follow.
- 👀 **Everyone sees the same number** — the countdown is identical on every player's screen at every moment.
- 🛡️ **Still cheat-proof** — an out-of-turn or invalid move **never** changes the countdown.

> In plain words: **the tension is on** — the bomb's timer now visibly counts down with every move around the board.
>
> *Honest note (now superseded):* when this feature first shipped, a countdown reaching zero simply waited there. As of **Feature 1.6** below, reaching zero means **BOOM**.

---

### Feature 1.6 — The Explosion 💥 ✅ (Done & approved)

The moment everyone's been waiting for: **the bomb now actually goes off**.

- 💥 **Zero means boom, instantly** — the countdown now falls **step by step as a player walks**, and the very step that lands it on **exactly zero** sets the bomb off **immediately — even mid-walk**. Any steps the mover had left are **cancelled on the spot** (the walk stops the instant the explosion happens).
- ☠️ **Whoever's holding it is out** — the explosion happens **wherever the bomb-holder is standing**, and it eliminates them — **plus anyone else standing on that same tile** (sharing a tile with the holder at zero is a bad idea).
- 🎯 **It can go off from across the board** — remember, *anyone's* move ticks the shared countdown. If **your** walk lands it on zero, the bomb explodes on **the holder**, wherever they are — you stop walking, they're out.
- ⏭️ **The game flows on around the fallen** — eliminated players are **skipped in the turn order** automatically (the game can never get stuck waiting on a knocked-out player), they can't roll or interfere any more, and if they lose connection and rejoin they're **still out** — no back-door resurrections.
- 🔁 **The bomb comes back** — after an explosion (with two or more players still standing), the **next player to roll a six** receives a **fresh bomb with a new countdown** — the same rule that put the very first bomb into play. Until that six lands, everyone gets a short breather.
- 📣 **Everyone sees it at once** — the instant it blows, every player receives the **same explosion announcement** (where it happened and who was eliminated), followed by the updated board.
- 🔒 **Crash-proof and cheat-proof, as always** — the explosion is fully decided **before** anything is announced (a network hiccup can never undo or double it), and no fake message can trigger, dodge, or replay one.

> In plain words: **the bomb is finally dangerous.** The countdown hits zero, the explosion goes off instantly — even mid-move — and whoever's holding the bomb (plus anyone standing with them) is out of the game.
>
> *Honest note:* one piece is intentionally saved for a next step: the match doesn't yet **declare the winner** when one player is left standing (or a draw if nobody is) — that's the win-condition feature, coming soon.

---

### Feature 1.6c — Quick Play: Find a Game Automatically ✅ (Done & approved)

Up to now, getting into a game meant one player creating a room and **manually sharing a room code** with everyone else. This feature adds a simpler option: **just ask to play, and the server finds you a game.**

- 🔎 **Ask to play, get matched instantly** — a player can now say *"find me a game"* and the server either **drops them into an existing game that's still waiting for players**, or, if none is open, **creates a fresh one for them** — no code to type or share.
- 🚪 **Full or started games are skipped** — the server only ever hands out rooms that are **still in the waiting room and have a free seat**; a game already underway is never accidentally joined this way.
- 🏠 **Room codes still work** — this is purely an *extra, easier* way in. Creating a private room and sharing its code with friends **works exactly as before**, unchanged.
- 🛡️ **Still fully server-decided** — as always, the server (not the phone) decides which room a player lands in; nothing here weakens the "referee decides" rule.

> In plain words: **jumping into a game with strangers is now one tap** — no more copying and sharing room codes just to get a match going. Playing privately with friends via a shared code is still there for whenever you want it.
>
> *Honest note:* very rarely — if two players ask to play within the same split second — each might end up starting their own new game instead of sharing one; this is a known, harmless quirk of how the server keeps track of open games, and any such extra room quietly cleans itself up if nobody joins it.

---

## 🔍 How we make sure it actually works

We don't just hope it works — we **prove it**, with two kinds of automated testing that re-run every time anything changes:

- 🧪 **Rules checks** — around **450 quick checks** that run the game's rules through every situation we could think of: normal play, awkward timing, people leaving at the worst possible moment, two games running at the same time, dice rolls and movement, handing out the bomb, the countdown ticking down, explosions going off mid-walk (including the nastiest corner cases, like walking onto the holder's tile at the exact moment of the blast), quick-play matchmaking, and deliberately "bad" or cheating messages.
- 🌐 **Real-server play-throughs** — around **200 tests** that **start the actual game server and act like real players** on real connections: joining, readying up, starting a match, rolling and moving, getting the bomb on a rolled six, riding the countdown all the way down to the **explosion**, playing on after a player is eliminated, losing connection and rejoining mid-game, quick-play find-or-create matching, and trying to do things they shouldn't. This includes a **single start-to-finish play-through**: one match of four players that walks through *everything built so far in order*, from creating the room all the way to the bomb going off.
- ✅ **Everything passes** — over **650 checks in total**, with **zero crashes and zero errors**.
- 🔁 **Every feature re-tests the whole game** — from now on, adding a new feature re-runs the **entire history of features from the very first one**, not just the new part. This immediately catches anything a new feature might accidentally change about older behaviour — and it already did: adding the countdown revealed an out-of-date check from the previous feature, which we fixed on the spot.
- 🔧 **We actively hunt for problems** — during review we **found and fixed several real issues before any player could ever hit them**: a moment where a game could briefly accept more than 4 players, leftover empty rooms, making sure a single bad message can **never** crash a game in progress, and guaranteeing a dice roll **can't be triggered twice or leave the game half-finished** even if the network stumbles mid-move.

These tests stay in the project, so every future change is **automatically re-checked** — nothing we've already built can quietly break.

---

## 🗺️ The bigger plan (roadmap)

Where we are in the overall journey:

| Stage | What it delivers | Status |
|---|---|---|
| **1.1 — Join a game room** | Players connect and gather together | ✅ **Done** |
| **1.2 — Start & turn order** | Ready up, the match begins, fair random turn order & starting spots | ✅ **Done** |
| **1.3 — Dice & movement** | Rolling dice, moving around the board, turns passing automatically | ✅ **Done** |
| **1.4 — Getting the bomb into play** | Handing the bomb to the first player to roll a six, with a random countdown | ✅ **Done** |
| **1.5 — The countdown ticks down** | The countdown falling with every move, stopping neatly at zero | ✅ **Done** |
| **1.6 — The explosion** | The bomb going off the instant the countdown hits zero, eliminating whoever's holding it — and returning into play on the next rolled six | ✅ **Done** |
| **1.6c — Quick play** | Ask to play and get matched into an open game automatically, no room code needed | ✅ **Done** |
| 1.7–1.9 — Passing, turns & winning | Bomb passing between players, turn flow, declaring a winner | ⬜ Planned |
| **Phase 2 — Power cards** | Freeze, push, pull, add-time, dodge | ⬜ Planned |
| **Phase 3 — The playable app** | The actual game players see and touch (Unity) | ⬜ Planned |
| **Phase 4 — Polish** | Art, sound, effects, performance | ⬜ Planned |
| **Phase 5 — Online & robustness** | Matchmaking, private rooms, reliability | ⬜ Planned |

We're moving through **Stage 1**, building the rock-solid foundation first — the **waiting room**, **starting a match with a fair turn order**, **rolling dice and moving around the board**, **handing out the bomb**, **the countdown ticking down**, **the explosion itself** (with the bomb returning into play on the next six), and now **quick play** (finding an open game automatically) are done. The rest of the "fun stuff" (passing the bomb between players, declaring the winner, cards, visuals) sits on top of this groundwork.

---

## 📚 A few words, explained

- **Server** — an always-on computer in the cloud that runs the game's rules for everyone.
- **Match / Game room** — one game session that 2–4 players share.
- **Backend** — the behind-the-scenes part (this repo). The opposite of the "frontend," which is the app players see.
- **Server-authoritative** — a fancy way of saying *"the server is the boss and the single source of truth,"* which is what makes the game fair and cheat-resistant.
- **Nakama** — the proven game-server technology we build on top of (so we don't reinvent the basics).

---


