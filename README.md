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

### Feature 1.7 — Passing the Bomb ✅ (Done & approved)

Until now the bomb stayed put on whoever was holding it, no matter who walked past. This feature brings the game's namesake mechanic to life: **the bomb actually passes between players as they move.**

- 🤝 **Walk past someone with the bomb, and it's theirs** — if the player holding the bomb moves and steps onto (or through) another player's tile, the bomb **jumps straight to them**.
- 🎯 **Walk into the bomb-holder, and it's yours** — the reverse works too: move onto the tile of whoever's currently holding it, and **you're the new holder**.
- 🔗 **Can chain in a single move** — a big dice roll can cross paths with more than one player in a row; the bomb can **change hands more than once in the same turn** as it's carried past each one.
- ⚖️ **Fair, predictable tie-break** — on the rare occasion a player lands on a tile where two or more others are already standing, the bomb goes to whoever **joined the match first**. Simple and consistent, every time.
- 📍 **Checked at every single step** — not just where you finally land: the game checks for a handoff at **each tile you cross**, exactly matching how the countdown and explosions already work step by step.
- 🛡️ **Still cheat-proof** — passing is a pure side-effect of server-decided movement; nothing about it can be triggered, faked, or blocked from the phone.

> In plain words: **the bomb is finally a hot potato.** Cross paths with another player while it's active, and it changes hands — sometimes more than once in a single roll — with the server deciding every handoff exactly the same way, every time.
>
> *Honest note:* the one exception carved out in the design — a future "Skip" power card that lets a player dodge picking up the bomb — isn't built yet (it's part of the power card system, coming in Phase 2), so for now everyone crossing paths with the bomb picks it up.

---

### Feature 1.8 — Turn Advancement ✅ (Done & approved)

Up to now, a player who lost connection right as their turn came up would just sit there, stuck, with nobody able to move past them. This feature makes turn-passing smarter about the messy realities of real players — dropped connections, and (looking ahead) frozen players.

- 🔌 **Disconnected players don't hold up the game** — if it's about to be someone's turn but they've lost connection, the game **skips straight past them** to the next player who's actually there, instead of the match stalling on an empty seat.
- 🧊 **A frozen player's turn quietly passes** — this lays the groundwork for the upcoming Freeze power card: when a frozen player's turn comes up, it's **used up with no roll and no move** (the countdown doesn't budge), their frozen status **clears**, and the turn moves straight on to the next player.
- 🔁 **Reconnecting puts you right back in line** — a player who drops and rejoins mid-game is **eligible for their very next normal turn** again, no different from anyone else at the table.
- 🎯 **Nothing else about turn order changes** — the seating order itself is still fixed for the whole match; this feature only decides who's actually *ready* to take the turn when it comes around.

> In plain words: **the game keeps moving even when a player isn't** — a dropped connection no longer freezes everyone else's fun, and reconnecting slots you right back into the rotation.
>
> *Honest note:* nothing in the game can actually freeze a player yet — that's the Freeze power card, still to come in Phase 2 — so today this only shows up as the disconnect-skip behavior. The turn-consuming logic for frozen players is already built and fully tested, just waiting for the card that triggers it.

---

### Feature 1.9 — Declaring a Winner ✅ (Done & approved)

The last piece of the core game loop: someone has to actually **win**. This feature watches every explosion and decides, on the spot, whether the match is over.

- 🏆 **Exactly one player left standing? They win, instantly.** The moment an explosion leaves a single survivor, the match ends right then and there — no more rolling, for anyone, including the winner.
- 🤝 **Nobody left standing? It's a draw.** If an explosion wipes out everyone who was still alive at once, the match ends in a tie — nobody wins, but the game still ends cleanly instead of hanging.
- ⏹️ **Two or more still standing? Play continues exactly as before** — the bomb comes back on the next rolled six, same as always.
- 🔒 **Once it's over, it's over** — every further dice roll is silently refused from that point on, even from the winner. There's no way to squeeze in one more move after the match has ended.

> In plain words: **matches now actually finish.** The instant only one player (or nobody) is left standing, the game declares the result and locks the match — no more waiting around after the deciding explosion.
>
> *Honest note:* this feature only decides *that* the match is over and *who* won — the victory/draw screens players will actually see are a Unity (Phase 3) concern, not something the server renders.

This completes **Phase 1 — Core Server Foundation**. Every core rule of the game — joining, turns, dice, the bomb, explosions, passing the bomb, and now winning — runs correctly on the server, from an empty room all the way to a declared result.

---

## 🃏 Phase 2 — Power Cards

With the core game fully working, we've started on the **power cards** — the freeze, push, pull, time-boost, and dodge effects that add chaos on top of the base game.

### Feature 2.1 — Everyone's Got Cards in Hand ✅ (Done & approved)

Before any card can actually *do* anything, players need cards in their hand to use. This feature is that foundation: **getting cards into players' hands, fairly and automatically.**

- 🃏 **Everyone starts with a full hand** — the instant a match begins, every player is dealt **2 different cards**, ready to use.
- 🔄 **Play a card, get a new one on your next turn** — a hand always has room for **2 cards**; the moment it's your turn, any empty slot is **automatically topped back up** with a fresh card.
- 🎲 **Always a surprise, never a repeat** — which card you get is random, and the server makes sure **your hand never holds two of the exact same card** at once.
- 👀 **Your hand rides along with everything else** — like your position and the bomb countdown, your hand of cards is part of the same live picture every player's screen already gets updated with.
- 🛡️ **Still fully server-decided** — same as the dice and the bomb, **only the server** decides which cards you're dealt; nothing about your hand can be faked or forced from the phone.

> In plain words: **players now walk into every match with cards in hand**, and a used card is quietly replaced the next time it's their turn — so the hand is never sitting empty for long.
>
> *Honest note:* this feature is just the "dealing" mechanism — none of the cards actually **do** anything to the game yet (freezing someone, pushing them, adding time to the bomb). Each of those powers is its own upcoming feature (2.2 through 2.6), built and tested one at a time, same as everything else.
>
> *Bug we caught before it ever reached players:* the very first version of this feature updated a player's hand in a way that worked perfectly in our local rules-checks but **silently broke the real game server** — a match would simply never start once everyone readied up, with no error message anywhere to explain why. We tracked it down to a subtle difference in how the real server keeps track of live game data versus how our local tests simulate it, fixed the underlying cause, and reran everything (twice more, for good measure) to confirm matches start correctly every time. Full technical details are recorded in `Docs/SERVER_ARCHITECTURE.md` and `Docs/CODING_STANDARDS.md` so it can't quietly happen again in a future card feature.

---

### Feature 2.2 — Freeze Card ❄️ ✅ (Done & approved)

With cards now in hand (Feature 2.1), this is the first one that actually **does** something: **the Freeze card**, the game's first taste of power-card chaos.

- 🧊 **Freeze another player solid** — spend your Freeze card on any opponent, and their **very next turn is skipped entirely** — no roll, no move, the countdown doesn't budge for them. (The turn-skipping mechanism itself was already built and tested back in Feature 1.8 — this feature is what finally triggers it.)
- 🃏 **One power card per turn** — you can use **at most one card before you roll**, same as a real turn at the table; trying to sneak in a second card the same turn is quietly refused.
- ➡️ **Cards before dice, always** — a card has to be played **before** you roll; once you've rolled, your turn has moved on and any card message from you is ignored.
- 🔄 **The used card is gone until your next turn** — it leaves your hand the moment you play it, and (per Feature 2.1) gets replaced with a fresh card the next time your turn comes around.
- 🎯 **Has to target someone else** — you can't freeze yourself, and you can't target a player who's already out of the game.
- 🛡️ **Still fully server-decided** — same as everything else, the server checks it's really your turn, that you actually hold the card, and that the target is valid, before anything happens. Anything else is silently ignored, with nothing changing and nobody notified.

> In plain words: **power cards do something now.** Freeze someone at the start of your turn, and they lose their whole next turn — a first taste of the chaos the rest of the cards (push, pull, add-time, dodge) will bring in the features right after this one.
>
> *Honest note:* only **Freeze** is built so far — Push, Pull, Timer Increase, and Skip are each their own upcoming feature (2.3 through 2.6), built and tested one at a time, same as always.

---

### Feature 2.3 — Push Card 👉 ✅ (Done & approved)

The second power card: **Push**, which shoves an opponent forward around the board.

- 👉 **Push an opponent 5 spaces forward** — spend your Push card on any other player, and they're immediately moved **5 tiles ahead** on the board (looping back to the start if they go past the last tile, same as normal movement).
- 💣 **The bomb can still change hands mid-push** — if the pushed player crosses paths with whoever's holding the bomb, it passes between them exactly like it would during a normal move.
- ⏱️ **The countdown never feels a push** — this is the one thing that makes Push different from just walking: **it can never change the bomb's countdown, and it can never set the bomb off**, no matter how low the countdown is at the time. A push is purely about position — it just doesn't interact with the timer at all.
- 🃏 **Same rules as every other card** — still limited to one power card per turn, still has to be played before rolling, still leaves your turn free to roll normally right after, and still can't target yourself or someone already out of the game.
- 🛡️ **Still fully server-decided** — same validation as Freeze: your turn, your card, a real target, or nothing happens.

> In plain words: **Push repositions people, nothing else.** It's a pure "get out of my way" (or "into the danger zone") move — it never touches the ticking countdown, so using it is never a gamble with the bomb itself, only with where everyone ends up standing.
>
> *Design note:* the original design draft (still visible in the early GDD text) described Push as also chipping 5 steps off the bomb's countdown, the same way a dice-rolled move would. During design review we corrected this on purpose — Push is meant to be a pure positioning tool, not a second way to speed up an explosion — so the shipped rule (and the docs) now reflect "movement + bomb-transfer only, countdown and explosions untouched."
>
> *Honest note:* Pull, Timer Increase, and Skip are still ahead (Features 2.4–2.6), each its own feature with its own approval cycle.

---

### Feature 2.4 — Pull Card 👈 ✅ (Done & approved)

The third power card: **Pull**, which yanks an opponent backward around the board — Push's mirror image.

- 👈 **Pull an opponent 5 spaces backward** — spend your Pull card on any other player, and they're immediately moved **5 tiles back** on the board (looping around to the end if they go past the start, same as normal movement in reverse).
- 💣 **The bomb can still change hands mid-pull** — if the pulled player crosses paths with whoever's holding the bomb, it passes between them exactly like it would during a normal move.
- ⏱️ **The countdown never feels a pull** — same rule as Push: **it can never change the bomb's countdown, and it can never set the bomb off**, no matter how low the countdown is at the time. A pull is purely about position — it just doesn't interact with the timer at all.
- 🃏 **Same rules as every other card** — still limited to one power card per turn, still has to be played before rolling, still leaves your turn free to roll normally right after, and still can't target yourself or someone already out of the game.
- 🛡️ **Still fully server-decided** — same validation as Freeze and Push: your turn, your card, a real target, or nothing happens.

> In plain words: **Pull is Push in reverse.** It's the same pure repositioning move, just backward instead of forward — it never touches the ticking countdown, so using it is never a gamble with the bomb itself, only with where everyone ends up standing.
>
> *Design note:* just like Push, the original design draft described Pull as also chipping 5 steps off the bomb's countdown. We confirmed the same correction applies here — Pull is a pure positioning tool, not a second way to speed up an explosion — so the shipped rule (and the docs) now reflect "movement + bomb-transfer only, countdown and explosions untouched," identical to Push.
>
> *Honest note:* Timer Increase and Skip are still ahead (Features 2.5–2.6), each its own feature with its own approval cycle.

---

### Feature 2.5 — Timer Increase Card ⏱️ ✅ (Done & approved)

The fourth power card: **Timer Increase**, which buys the whole table more time by padding out the bomb's countdown — and the first card that's played **on yourself** rather than on an opponent.

- ⏱️ **Add 10 steps to the bomb's countdown** — spend your Timer Increase card, and the shared countdown **jumps up by 10**, giving everyone (not just you) more breathing room before the next explosion.
- 🙋 **Targets you, not an opponent** — unlike every other card so far, Timer Increase doesn't need a target player at all; it always acts on **the bomb itself**.
- 💤 **No bomb in play? The card still works, it just has nothing to boost** — if you play it while there's currently no active bomb (before the first six hands one out, or during the short breather right after an explosion), the countdown has nothing to add to, so nothing numerically changes — but the card is **still spent** either way, exactly as if it had worked.
- 🃏 **Same rules as every other card** — still limited to one power card per turn, still has to be played before rolling, still leaves your turn free to roll normally right after.
- 🛡️ **Still fully server-decided** — same validation as every other card: your turn, your card, or nothing happens. Crucially, it can **never** be aimed at another player — the server only accepts it when it's used on yourself.

> In plain words: **Timer Increase is a breather button.** Play it and the countdown gets 10 steps friendlier for everyone at the table — unless there's currently no bomb ticking, in which case it's a card well spent for nothing (rare, but honest).
>
> *Honest note:* Skip is the last power card still ahead (Feature 2.6) — once it ships, all five cards from the original design will be in the game.

---

## 🔍 How we make sure it actually works

We don't just hope it works — we **prove it**, with two kinds of automated testing that re-run every time anything changes:

- 🧪 **Rules checks** — around **770 quick checks** that run the game's rules through every situation we could think of: normal play, awkward timing, people leaving at the worst possible moment, two games running at the same time, dice rolls and movement, handing out the bomb, the countdown ticking down, explosions going off mid-walk (including the nastiest corner cases, like walking onto the holder's tile at the exact moment of the blast), quick-play matchmaking, the bomb passing between players (including chained handoffs in a single move and the tie-break when several players share a tile), turn order correctly skipping disconnected and frozen players, a win or draw being declared the instant it's earned, everyone being dealt a fair, duplicate-free hand of cards, freezing an opponent (including the one-power-card-per-turn limit and every way a freeze attempt can be illegitimate), pushing or pulling an opponent — including proving the countdown and explosions truly never react to either, even in a rigged situation where a normal move would have set the bomb off — and boosting the countdown with Timer Increase, including the "card still spent even with no bomb to boost" edge case and proving it can only ever target yourself.
- 🌐 **Real-server play-throughs** — around **480 tests** that **start the actual game server and act like real players** on real connections: joining, readying up, starting a match, rolling and moving, getting the bomb on a rolled six, riding the countdown all the way down to the **explosion**, playing on after a player is eliminated, losing connection and rejoining mid-game (including having a disconnected player's turn skipped and a reconnected player slotting right back into rotation), quick-play find-or-create matching, the bomb passing between players on real (unpredictable) dice rolls, a match ending correctly the instant only one player (or nobody) is left standing, every player's starting hand of cards arriving correctly over the real connection, actually freezing another player and watching their next turn get skipped end-to-end, pushing or pulling an opponent over a real connection — including confirming a real, live bomb countdown stays completely untouched by either — boosting a real, live, armed bomb's countdown by exactly 10 with Timer Increase, and trying to do things they shouldn't. This includes a **single start-to-finish play-through**: one match of four players that walks through *everything built so far in order*, from creating the room all the way to the bomb going off.
- ✅ **Everything passes** — over **1,240 checks in total**, with **zero crashes and zero errors**.
- 🔁 **Every feature re-tests the whole game** — from now on, adding a new feature re-runs the **entire history of features from the very first one**, not just the new part. This immediately catches anything a new feature might accidentally change about older behaviour — and it already did more than once: adding the countdown revealed an out-of-date check from an earlier feature, and adding bomb-passing revealed several older checks that had quietly assumed the bomb-holder could never change — all fixed on the spot rather than papered over.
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
| **1.7 — Passing the bomb** | The bomb changes hands as players cross paths while moving | ✅ **Done** |
| **1.8 — Turn advancement** | Disconnected/frozen players don't stall the rotation; reconnecting slots you back in | ✅ **Done** |
| **1.9 — Winning** | Declaring a winner (or a draw) the instant the match is decided | ✅ **Done** |
| **2.1 — Cards in hand** | Every player dealt a full hand at match start, refilled automatically as it's used | ✅ **Done** |
| **2.2 — Freeze card** | Freeze an opponent — their next turn is skipped entirely | ✅ **Done** |
| **2.3 — Push card** | Push an opponent 5 spaces forward; never touches the bomb countdown | ✅ **Done** |
| **2.4 — Pull card** | Pull an opponent 5 spaces backward; never touches the bomb countdown | ✅ **Done** |
| **2.5 — Timer Increase card** | Add 10 to the bomb's countdown, buying the whole table more time | ✅ **Done** |
| **2.6 — Skip card** | Dodge picking up the bomb while moving | ⬜ Planned |
| **Phase 3 — The playable app** | The actual game players see and touch (Unity) | ⬜ Planned |
| **Phase 4 — Polish** | Art, sound, effects, performance | ⬜ Planned |
| **Phase 5 — Online & robustness** | Matchmaking, private rooms, reliability | ⬜ Planned |

**Phase 1 — Core Server Foundation is now complete.** Every core rule the game needs runs correctly on the server: the **waiting room**, **starting a match with a fair turn order**, **rolling dice and moving around the board**, **handing out the bomb**, **the countdown ticking down**, **the explosion itself** (with the bomb returning into play on the next six), **quick play** (finding an open game automatically), **the bomb actually passing between players**, **turn advancement handling disconnects and (soon) frozen players**, and now **declaring a winner or draw**. The "fun stuff" on top — power cards, the actual Unity app players will see and touch, polish, and online robustness — is next.

---

## 📚 A few words, explained

- **Server** — an always-on computer in the cloud that runs the game's rules for everyone.
- **Match / Game room** — one game session that 2–4 players share.
- **Backend** — the behind-the-scenes part (this repo). The opposite of the "frontend," which is the app players see.
- **Server-authoritative** — a fancy way of saying *"the server is the boss and the single source of truth,"* which is what makes the game fair and cheat-resistant.
- **Nakama** — the proven game-server technology we build on top of (so we don't reinvent the basics).

---


