# emojitown seasonal bot

A Discord bot for the emojitown server with four seasonal activities:

- **❄️ Snowball Fights**: `/collect` snowballs and `/throw` them at friends.
- **🎃 Trick or Treat**: Halloween visitors appear in chat; answer with Trick or Treat to collect 120 emojitown items and compete for the Champion role.
- **🎄 Advent Calendar**: a door to open every day from December 1 to 24.
- **🍬 Candy Counter**: a persistent balance of participation rewards.

This implements the *emojitown seasonal Discord bot, product specification v1*. The snowball rules match
[aka-pal/snowsgiving-bot](https://github.com/aka-pal/snowsgiving-bot) (30-second collect cooldown, 120-second
warm-up after a hit, one snowball per throw, 50% hit chance), with the defects listed in the spec corrected.
No source code was copied from that project; its gameplay rules were re-implemented from scratch, so its GPL-3.0
license does not apply here. Credit for the original mechanics goes to its authors.

## Running it

Requirements: Node.js 22.13 or newer (Node 24 LTS recommended). Data is stored in a single SQLite file using Node's
built-in `node:sqlite`, so nothing needs compiling and no C++ build tools are required. Node prints a one-line
`ExperimentalWarning` about SQLite at startup; it is harmless.

1. **Create the application** at <https://discord.com/developers/applications>.
   - Under **Bot**, copy the token and enable the **Server Members Intent** (privileged). It is used to notice members
     leaving or rejoining, and to manage the Champion and level roles. Also enable the **Message Content Intent**: XP
     uses it to spot GIFs and Pullroom to save transcripts. Without it the bot still starts, with those two off.
2. **Invite the bot** with the `bot` and `applications.commands` scopes and these permissions:
   View Channel, Send Messages, Embed Links, Attach Files, Read Message History, Manage Roles (Champion role and item
   rewards, level roles), Manage Channels (Pullroom), and for Townle Create Public Threads, Send Messages in Threads
   and Manage Server (counts invite uses).
   Permissions integer: `309506198576`.
   ```
   https://discord.com/oauth2/authorize?client_id=<CLIENT_ID>&scope=bot+applications.commands&permissions=309506198576
   ```
   The bot does **not** need Administrator. In Server Settings → Roles, place the bot's role **above** the Champion role.
3. **Configure** the environment (see `.env.example`): `DISCORD_TOKEN`, `DISCORD_CLIENT_ID`, and `DATABASE_PATH`
   (on persistent storage).
4. **Install and start:**
   ```sh
   npm ci
   npm run build
   node --env-file=.env dist/src/index.js
   ```
   The bot registers its own commands in each server at startup, so there is no separate register step. After
   pulling an update, rebuild and restart. `dist/scripts/deploy-commands.js` only cleans up command registrations
   left over from older versions.

**Updating on Windows:** stop the bot (Ctrl+C in its window), then run `.\update.cmd` in the project folder. It pulls
the latest version, reinstalls packages, rebuilds and starts the bot. Your `.env` and `data` folder are kept.

**Bot hosting panels (PebbleHost, other Pterodactyl hosts):** pick the newest Node.js (22.13 or newer). The panel
starts `index.js` (the `main` in `package.json`), which builds the bot from source on every start and then runs it, so
updating is "pull from Git, then restart". The build tools are regular dependencies, so the panel's package install is
enough.

- **With Git (recommended):** clone `https://github.com/grammsayy/emojitown.git`, branch
  `claude/inspiring-thompson-cvhtvd`. The repository is private, so use a GitHub *fine-grained personal access token*
  with read-only **Contents** access to this one repository as the password. Then upload `.env` (and `data` to keep
  existing progress) with the file manager or FTP. Git never touches those two.
- **Without Git:** upload the project files (everything except `node_modules`, `test`, `.git`), plus `.env` and `data`.

Set `SKIP_BUILD=1` in `.env` to skip the build and start the existing `dist` folder.

**Running 24/7 (NAS or any Docker host):** put the project folder on the machine, add your `.env` next to
`docker-compose.yml`, and run `docker compose up -d --build` (or create a *Project* from that folder in Synology
Container Manager / QNAP Container Station / Portainer). It restarts by itself after crashes and reboots, and keeps all
progress in `./data`. To update: replace the files (keep `.env` and `data`) and run `docker compose up -d --build`
again. Only ever run **one** copy of the bot per token.

Development: `npm test` (Vitest), `npm run typecheck`, `npm run dev` (runs from source with tsx).

## Commands

Staff commands are **menus**: one command per topic. Run it, pick what you want to do, and a form pops up with only
the fields that action needs, already filled in with the current values. Each menu only lists what you're allowed to
do. `/help` lists the staff commands to the people who can use them.

### Members

Game commands only appear while that game is live.

```
🎃 Halloween          /trick · /treat · /inventory [member] [rarity] [season]
❄️ Snowball Fights    /collect · /throw <target> · /upgrade · /stats [member] [season] · /snowball join | leave
🎄 Advent Calendar    /advent [day]
🏙️ Townle             /townle play · /townle guess <answer> · /townle stats      (while Townle is on)
⭐ XP                 /xp rank [member] [theme] · /xp leaderboard [type] [page] · /xp boost · /xp privacy · /xp ping on|off
Always                /leaderboard [game] [season] [page] · /events · /help [game]
```

### Staff

Every staff tool is under **`/admin`**. Event staff can open it; admins see every action, and staff see only the
actions they may use.

```
/admin server                     Setup checklist
  Change settings                 Timezone, staff roles, log channel, support link            admins
  Rename candy                    A seasonal name and emoji per game, e.g. 🎃 candy corn

/admin game: <game>               The same core actions for every game, then that game's own tools
  Set up <game>                   Channels, dates, timing, rewards                            admins
  Start now · Pause · Resume · End · Announce · Preview messages
  Halloween:  send the visitor away, fix the Champion role, visitors, items, item rewards,
              visitor classes, content file, wipe all items, export data
  Snowball:   content file, export data
  Advent:     write a door, repost a door, export data
  Townle:     set up, puzzle rotation, candy, import content, schedule, preview a puzzle,
              void today's puzzle, reset a player's run, forget a player, stats

/admin player
  History                         A member's candy and staff actions, or the whole staff log
  Give an item / Remove an item   One Halloween item (candy is kept)
  Wipe a member's items           All their Halloween items this season (asks to confirm)
  Clear a snowball warm-up
  Exclude a member / Include a member
  Give or take candy              (asks to confirm)                                           admins
  Undo a candy transaction                                                                    admins
  Correct snowball stats          (asks to confirm)                                           admins
```

Two features have their own staff commands. Discord's **Server Settings → Integrations** page controls who can see
each command (not each subcommand), so every staff command is separate from the member commands and hidden from
members by default: `/admin` and `/xp-admin` need Manage Server, `/pullroom` needs Timeout Members. Give your staff
roles access to them there. Member commands (`/xp`, `/townle`, `/upgrade`, …) contain nothing staff-only.

```
/xp-admin settings   (event staff; admins see everything)
  XP per activity                 Messages, voice, reactions, Super Reactions, GIFs: amount and wait  admins
  Levels and game XP              XP per level and how it grows, game win XP, announcement channel    admins
  Level roles · No-XP roles · Multiplier roles · Multiplier rules                                     admins
  Start a booster · End a booster
  Leaderboard settings · Reset a leaderboard · Rank card style                                        admins
/xp-admin give <member> <amount> <reason>   (admins) Give or take XP

/pullroom pull <member> [reason]     (Pullroom moderators and admins)
/pullroom end [member]               In the room, or pick the member
/pullroom admin                      (admins) On/off, category for rooms, log channel, moderators
```

### Snowball upgrade shop

Every **hit** earns coins 🪙 (5 by default; misses earn nothing). `/upgrade` opens the shop:

| Upgrade | Levels | Effect per level | First price |
|---|---|---|---|
| 🎒 Bigger Pockets | 10 | carry 5 → 8 → … → 35 snowballs | 20 🪙 |
| 🪣 Snow Shovel | 5 | 1 → 2 → … → 6 snowballs per `/collect` | 30 🪙 |
| 🎯 Aim Training | 10 | 50% → 54% → … → 90% hit chance | 25 🪙 |
| 🧤 Warm Mittens | 5 | 30s → 26s → … → 10s collect cooldown | 40 🪙 |

Each level costs half the first price more than the last (20, 30, 40 …). Coins and upgrades last for one season.
Staff set coins per hit, or close the shop, in `/admin game: Snowball Fights` → **Upgrade shop**. Throws now start
with a big **🎯 HIT!** or **💨 Miss…** heading.

### Insights (server statistics for staff)

`/insights` is hidden from members (Manage Server by default; give staff access in Integrations):

| Subcommand | Shows |
|---|---|
| `overview [days]` | Messages, active members, voice hours, joins and leaves, how many new posts get answered and how fast, daily, weekly and monthly active members, busiest time and channel, all compared with the period before, plus plain-language suggestions |
| `peak [days] [measure]` | A weekday × hour heatmap (messages, members chatting, or voice minutes) in server time, and the hours when new posts get the most replies and reactions |
| `members [days] [sort]` | The most active members by messages, voice time, reactions or replies received, or reactions given |
| `content [days] [channel]` | Engagement by kind of post (text, images, GIFs, videos, links, polls, stickers, files), with or without a question, thread, @everyone, mention or emoji, by length, and staff vs members |
| `channels [days]` | Messages, people and answer rate per channel, with trends and quiet channels |
| `growth [days]` | Joins, leaves, how many newcomers post in their first week, 30-day retention, and joins per invite |
| `games [days]` | Players per game |
| `settings` → **Import the last 30 days** | One time (admins): reads message history in recorded channels and fills the reports. Same details as live recording, never the text. Voice, members who left, invites and who reacted can't be read from history |
| `report` / `settings` | Post the weekly report now / on-off, weekly report channel and day, public channels only, channels to leave out, how long detail is kept, privacy requests |

**How it stays within Discord's rules:**
- **Live recording, plus one import:** activity is counted as it happens. Admins can import the last 30 days once,
  through Discord's normal message history, in the same channels and with the same details.
- **No message text:** only when, where, who and what kind of post.
- **Only staff see per-member stats.** Members can see their data (`/mydata view`), leave named stats
  (`/mydata opt-out`) or delete it (`/mydata delete`).
- **Limited retention:** detail is deleted after 90 days (configurable), keeping only daily totals without user IDs.
  Everything is deleted if the bot leaves the server.
- **Privacy policy:** see `PRIVACY.md`, and link it in the bot's About Me.

Engagement comparisons only use posts at least a day old (so late replies count), and groups with fewer than 10 posts
are marked "not enough to compare". They show what goes together with engagement, which isn't proof that one causes
the other.

### XP and levels

- **Earning:** chatting, voice (per minute, with at least 2 people, not deafened, not in the AFK channel),
  reactions, Super Reactions and GIFs. Each has its own amount and wait. Game wins also count: Halloween visitors,
  Advent doors and Townle solves give XP instead of candy. Existing candy balances carried over as XP once.
- **Levels:** level 1 costs a set amount of XP, and each level after costs the same or a fixed amount more.
- **Level roles:** members get only the highest role they've reached, or every role reached. The bot only ever
  removes level roles it gave itself.
- **Level-up messages:** each one is themed after the member's closest level role. Reaching a role also says what
  it unlocks, and every message names the next role ahead. The emojitown roles (Jeremy's Pal … Mayor) have built-in
  themes, and staff can write their own message per level role. Each message ends with a small note on how to opt
  out of pings. Members who turn pings off (`/xp ping off`) are shown by name, without a mention. Imported XP never
  posts level-ups.
- **No-XP roles** earn nothing, not even staff XP.
- **Multiplier roles:** the highest one applies, or all of them multiply together. A server-wide maximum caps the total.
- **Boosters:** these target the whole server, a role, a channel, one member, or a game while it runs. Each can
  limit which sources it boosts. Boosters with different priorities multiply; with the same priority, the biggest
  wins. Server-wide boosters are announced when they start and end.
- **Leaderboards:** all time, this week, this month, voice, game wins, reactions, GIFs and most improved. Each
  shows how many places members moved. Weeks start on a chosen weekday (server timezone). Members can hide
  themselves, and staff can leave roles off.
- **Importing from another bot (e.g. Arcane):** use `/xp-admin settings` → **Import XP**. Upload a .txt of your Arcane
  leaderboard page (open it, scroll until everyone is loaded, select all, copy, paste into a text file), a CSV
  (`name or user ID, level, xp`) or JSON. Members keep their **level** (recommended, because Arcane shows rounded
  XP like 232.7K and counts levels differently) or their **XP**. Names are matched to members, and you see a
  preview listing any names that didn't match. Nobody ever loses XP, so repeating an import is safe.
- **Rank cards:** images in a light or dark theme (each member picks), with an accent colour, background, logo and
  font set by staff. The fonts ship with the bot in `assets/fonts`.

### Pullroom

`/pullroom pull` creates a private `pull-<name>` room in the chosen category for the member, the moderators and the
bot. Every other channel the member could see is hidden with a personal override, and the bot saves what that
override said first. A channel created during the pull is hidden too. The pull ends when:

- someone runs `/pullroom end`, which saves a transcript `.txt` to the log;
- the room is deleted; or
- the member leaves.

The last two are also caught after a restart. Ending puts back exactly the member's earlier View Channel setting,
then deletes the room. It reports overrides someone changed by hand during the pull, which it leaves alone
(attached as a file when the list is long), and channels it couldn't restore.

### Townle (daily emoji puzzle)

- **Every day:** at the reset time (00:00 UTC by default) the bot posts yesterday's summary, then the new puzzle with
  a **Play** button, and opens a `#<n> spoilers` thread on it.
- **Playing:** each player gets a private panel with one clue to start and six tries. A wrong guess or a skip shows
  the next clue. Players guess with the **Guess** button or `/townle guess`, which suggests answers from the day's
  category dictionary and never anything about the answer itself.
- **Finishing:** players get a copyable emoji grid ending in the invite link. **Post my result** posts their grid in
  the thread under their name, without the answer.
- **Rewards and streaks:** a solve gives candy (6 for one try down to 1 for six, which staff can turn off) and builds
  a 🔥 streak.
- **Content:** puzzles live in `content/townle/`; see `content/townle/README.md` for the format. **Import content**
  checks every puzzle and loads it.
- **Scheduling:** the schedule stays filled 14 days ahead by weekday category. A day whose category has no puzzles
  falls back to phrase, then everyday, and staff are alerted.
- **Voiding a broken puzzle:** this swaps in a fallback puzzle under the same number. Players who already finished
  keep their result, everyone else gets the new puzzle, and nobody's streak breaks.
- **Extra permissions:** Townle needs **Create Public Threads** and **Send Messages in Threads** for the thread.
  Counting invite uses needs **Manage Server**; without it, the other stats still work.

Every action that changes something replies with **what changed** (`**Collection:** 2 → 1`), or says **Nothing
changed**. Changes made by staff need a reason, which is saved in the staff log. Wipes and item removals keep the
candy already earned and recalculate the Champion. Discord can't open a form directly from another form, so actions
with two forms (adding a visitor, writing a door) show a **Continue** button between them.

### Halloween visitors in detail

| Field | What it does |
| --- | --- |
| **Picture** / **link** | Pictures are stored by the bot (Discord attachment links expire). Type `none` in the link field when editing to remove the picture. |
| **Win text** | The text on the win card, e.g. `As a thank you, they give {winner} one **{item}**`. Placeholders: `{winner}`, `{item}`, `{name}`, `{request}`. |
| **Remove a visitor** | Visitors someone already collected from are retired instead, so nobody loses items. |
| **Item rewards** | Owning the item (in any season) gives a **role** and/or opens a **channel** just for that member, using a personal permission override with no role needed. Removing or wiping the item takes them back. Roles or access the member already had are never taken away. Refused changes (missing permissions, deleted role) retry every 10 minutes and alert staff once. Reward roles must not carry moderation permissions and must sit below the bot's role; for channels the bot needs **Manage Permissions** there. |
| **Export** / **Import items** | One row per item: all, Common, Uncommon + Rare, or one rarity. Every row is checked (errors list the row number), then a summary is shown and applied only on **Confirm**. Rows with an empty `item_id` add new items/visitors. Don't change `item_id`/`visitor_id`. `reward_role_id` / `reward_channel_id` set item rewards by ID (right-click → Copy ID). Excel: save as **CSV UTF-8**. |

How a visit is chosen: first a class, weighted by its chance (only classes that currently have visitors count), then
one of that class's visitors at random. The winner gets the normal candy plus the class bonus (default +0 / +2 / +5 / +10),
within the daily Halloween candy limit. Changes apply to the live season immediately.

The win card follows the classic layout: title ("Happy Halloween!"), the win text naming the winner and item, the item's
picture large (the visitor's picture if the item has none), then the class's rarity line and the candy earned. The
side colour matches the rarity. Finished visitor messages are deleted after a delay you set in **Halloween visitor timing** (default 5 seconds).

`/season` → **Preview Halloween messages** shows any message members can see (visitor arrival, win card,
duplicate, winner's private reply, candy-limit reply, wrong answer, visitor leaving, results, announcement; the
snowball and Advent messages too) with your real visitors, pictures and texts. Pick **All** to see every message.
Optional **Visitor** / **Door** choose what to show, and **Who sees it** can post it in the channel. Nothing is saved.

### Who can see what

**Game commands only appear while that game is live.** In October members see `/trick`, `/treat` and `/inventory`
but not `/collect` or `/advent`; in December the snowball and Advent commands appear instead. `/candy`,
`/leaderboard`, `/events` and `/help` are always there. The bot updates the list itself within about 15 seconds of a
game starting or ending (immediately when started or ended with a command), and the setup reply tells you which
commands appeared or disappeared. A paused game keeps its commands so they can explain the pause.

Staff commands are hidden from regular members (they require **Manage Server** by default). The bot also checks
permissions on every command, button and form itself, so changing Discord's command settings never grants more
access. **One manual step:** so your staff role can see `/season` and `/player`, open
**Server Settings → Integrations → emojitown**, click `/season` and `/player`, and add the role to each. Staff then
see only the staff actions in those menus.

Role safety: the Halloween Champion role must be a dedicated role with no moderation permissions, held by at most one
member, and must not be `@everyone` or a staff role, because the bot removes it from everyone except the winner.
`@everyone` cannot be made a staff role.

### Troubleshooting

- **Every command says the bot "isn't a member of this server":** it was added as commands only. Use the invite link
  in that message (it also prints in the console at startup) and choose your server.
- **Startup says the token was rejected:** reset the token on the Bot tab and update `.env`.
- **Startup says "Server Members Intent":** turn it on under Bot → Privileged Gateway Intents.

## First-time setup in Discord

1. `/settings` → **Change settings**: timezone, staff role, log channel, support link.
2. Let the staff role see `/season` and `/player` (Server Settings → Integrations → emojitown).
3. `/season` → **Set up Halloween**: pick the channel and the Champion role.
4. `/visitor` → **Add a visitor**, or mass-edit with **Export items** and **Import items**.
5. Before December: `/season` → **Set up Snowball Fights**, **Set up the Advent Calendar**, then **Write an Advent door** for each day.
6. `/settings` any time to see what's left.

## How it works

```
src/
  domain/      Game rules. No Discord imports; uses an injected clock and random source.
    events.ts, lifecycle.ts   Event records; draft → scheduled → active ⇄ paused → ended
    snowball.ts               Collect/throw/stats/leaderboard/corrections
    halloween.ts, champion.ts Spawning, claims, collections, Champion calculation
    advent.ts                 Door times, claims, validation, announcements
    candy.ts                  Ledger with idempotency keys; balances never go negative
    members.ts, audit.ts, content.ts, confirmations.ts, config.ts
  discord/     Commands, the interaction router, handlers, role sync, scheduler
  content/     Built-in placeholder content (4+4 snowball messages; 40 visitors × 3 items)
  db/          SQLite schema and migrations
test/          Domain tests for the acceptance criteria, plus end-to-end flows through a fake Discord
```

Reliability notes:

- **Exactly-once rewards.** Every throw, visitor claim and Advent claim runs in one SQLite transaction together with
  its candy. Candy transactions carry a unique idempotency key, so reprocessing never credits twice.
- **One winner per visitor.** The winning claim is a conditional update (`status = 'open' AND expires_at > now`).
  Simultaneous answers cannot both succeed.
- **Restarts.** Cooldowns, warm-ups, spawn timers, claims and event state are all in the database. A scheduler tick
  (every 15 s) expires stale visitors without rewards, skips missed spawns, posts **one** Advent recovery message
  for missed announcements, finalizes events that ended during downtime (once), and retries failed role changes and
  visitor-message updates.
- **Servers are isolated.** Every record is keyed by server, event and member.
- **Message text is never stored.** Only the time of the last human message per Halloween channel is kept, to decide
  where visitors appear.

## Content packs

Snowball pack (`/season` → **Content file**):

```json
{
  "images": { "collect": "https://…/collect.png", "hit": "https://…/hit.png", "miss": "https://…/miss.png" },
  "hit": ["{thrower} hit {target}!", "…at least four…"],
  "miss": ["{thrower} missed {target}!", "…at least four…"],
  "collect": "You now have **{count}** snowball{s}.",
  "cooldown": "You can collect again {when}.",
  "warmup": "You're warming up. Collect again {when}; you can still throw.",
  "noSnowballs": "Use /collect first."
}
```

Halloween pack: `visitors` is a list of `{ id, name, image?, trickRequest?, treatRequest?, items: [3 items] }`, where each
item is `{ id, name, rarity: "common" | "uncommon" | "rare", description, image? }` with exactly one of each rarity, and
`messages` holds `trickRequest, treatRequest, win, duplicate, wrong, expired, cancelled` (placeholders `{name}`,
`{winner}`, `{item}`, `{rarity}`). IDs are stable: an import may rename things but may not remove an ID used by the
current pack, so uploading a new version is safe even while Halloween is live (the live season switches to it).

The built-in content is placeholder text so the bot works out of the box. Replace it with the final emojitown
names, artwork and wording before launch (spec section 13).

## Decisions where the spec left room

- **Simplified commands.** One **Set up** action per game creates the season with default dates, turns on automatic
  start and starts it if it's due, instead of separate create/schedule/check/start steps. Advent calendars publish
  themselves when they start. The spec's separate `/halloween missing`, `/halloween visitors`, `/advent calendar`,
  `/advent progress` and `/candy history` views are buttons on `/inventory`, `/advent` and `/candy`; `/support` is part
  of `/help`; the spec's season status view is `/events`. Visitor classes (chance, bonus candy, rarity text) are set with `/visitor` → **Visitor classes**.
- **Forms.** **Write an Advent door** asks for the door number, candy and reason, then opens the door form (title,
  message, image, link, trivia answer).
- **Confirmations.** Ending or announcing a game, wiping items, giving or taking candy, undoing candy and correcting snowball stats
  show a preview with Confirm/Cancel. Only the requester can confirm or cancel, once, and permissions are checked again.
- **Timezone.** Event dates are stored as local dates, so changing the timezone keeps the same local times in the new
  zone; **Change settings** lists each season's moved start time.
- **Advent settings** (door count, unlock time, catch-up) are server-wide; with catch-up on, missed doors can be
  claimed until the calendar ends.
- **Exclusions.** Excluded members can still read Advent doors but receive no reward. Members who `/snowball leave`
  keep their place on the leaderboard (their progress is preserved), while excluded or departed members leave the
  standings. The candy leaderboard hides departed members and members excluded from every game.
- **Snowball corrections** keep `available = collected − hits − misses`, so totals stay consistent and nonnegative.
- **Missing channels** pause the affected game and alert staff in the log channel; resume with `/season` → **Resume a paused game** after
  fixing it.
