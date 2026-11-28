# PoTCustomserver_bot

This bot was designed to reach beyond certain limitations. While free of charge, I also continue to improve this bot in its abilities to provide more unique and fun experiences for the game. The intention of this custom bot is to only bring fun and organization. It helps to establish drafts of rules, guidelines, tips & steps while also assisting in providing support based on the given feedback it receives. At the will or command of the user, this bot can create and bring new things into a game server. It will not however, step beyond the limits placed by the game developers. It is not designed to break policies or rules in any way when assisting in creating.

This is a chat command bot for a Path of Titans dedicated server. Players type `.heal`, `.rules` and so on in chat (the game drops messages that start with `!`, so the prefix is `.`). The bot gets those messages from the server's chat webhook (with the server log as a backup) and runs admin commands through RCON.

It runs the community server CARNAGE SURVIVAL and has grown well past chat commands. Everything here uses only what Alderon gives server owners: RCON, the server webhooks and `Game.ini`. No game mod is needed, and the bot has no npm dependencies (Node 22, about 20 small modules, 64 tests).

## What it currently does for players

| Feature | In short |
| --- | --- |
| **Inherits** | Creatures roll permanent stat bonuses as they grow. Babies hatched from a player's nest roll better ones, and re-roll tokens let a player swap a bonus they don't like. |
| **Growth Storms** | When it rains or storms, creatures that are still growing grow faster. Species are grouped into categories so a slow-growing apex and a small creature are treated fairly. Staff can also start a storm. |
| **Family growth boost** | A nest baby and its parent both grow faster while they stay close to each other. |
| **Marks economy** | Marks for every minute spawned in, a daily login streak with rising rewards, and a shop that sells tokens kept in a personal inventory: re-rolls, weather changes and player-started Growth Storms. |
| **Survival rewards and Master role** | Bonuses for staying alive, and an earned in-game role for players who complete the requirements. |
| **Discord account linking** | `.link` in game, `/link` in Discord. New players get a free trial of playtime before a link is required. Discord roles can be mirrored into the game. |
| **Restart countdown** | Posts the scheduled restart warnings in a Discord channel, down to the last second. |
| **Live server status** | One Discord message, kept up to date: online or offline, player count, weather and the next restart. |
| **Custom chat commands** | Add a command with a few lines of config: reply text, an RCON command, cooldowns, admin-only, limited to some chat channels. |

The player-facing rules are written up in [docs/player-guide.md](docs/player-guide.md).

## How it is built

```
game server --(webhooks: chat, spawns, deaths, quests)--> bot --(RCON: admin commands)--> game server
                                                           |
                                                           +--> Discord (slash commands, roles, status, restart notices)
```

- The bot listens for the game server's webhooks, works out what should happen, and acts through RCON commands such as `ModAttr`, `AddMarks`, `Weather` and `SystemMessage`.
- Each feature is its own module in `bot/src` with its own section below and its own tests in `bot/test`. The tests run against a fake game server, so nothing needs a live server to be checked.
- Player state (links, inherits, inventories, streaks) is kept in small JSON files next to the bot. Secrets live only in `bot/config.json`, which is not in the repository; `bot/config.example.json` shows the shape.
- The Discord side is a tiny gateway client written for this bot, with no Discord library.

Design decisions that came from measuring the live game, not guessing, are noted where they matter: for example how `RewardGrowth` scales with each species' growth curve, which is what makes Growth Storm payouts fair across species.

## Running it

```
tools/AlderonGamesCmd-Win64.exe   Alderon's server downloader
scripts/install-server.ps1        download / update the server into .\server
scripts/setup-rcon.ps1            create GUID + RCON password, enable RCON, write bot\config.json
scripts/start-server.ps1          start the server
bot/                              the Node.js bot (no npm dependencies)
server-settings.json              your GUID + RCON password (keep private)
```

## First-time setup
1. Get a hosting token at https://alderongames.com/oauth/hosting-token, then run `setx AG_AUTH_TOKEN "<token>"` and open a new terminal.
2. `.\scripts\install-server.ps1`
3. `.\scripts\setup-rcon.ps1`
4. `.\scripts\start-server.ps1 -NoBattlEye` (local testing; see below)
5. `cd bot; npm run rcon -- announce hello` to check that RCON works.
6. `npm start` to run the bot. Join with Direct Connect to `127.0.0.1:7777` and type `.help`.
7. Add your AlderonId to `admins` in `bot\config.json`. It's in `bot\webhook-samples.log` after you join.

## How it works
- **Chat in:** The server posts every chat message to the bot (`[ServerWebhooks] PlayerChat`, JSON with `PlayerName`, `Message`, `AlderonId`). The server log line `AlderonLogParse: ChannelId: ... Message: ... AlderonId: ...` is a backup source. Duplicates are dropped.
- **Commands out:** sent over RCON on 127.0.0.1:7779. Replies go only to the player who asked, via `systemmessage <player> <text>`.
- **Admins** are matched by AlderonId (`adminsByIdOnly: true`), so nobody can get admin by copying a name.

## Gotchas
- **Prefix:** the game won't send a chat message that starts with `!`, so the bot uses `.` instead.
- **BattlEye:** with BattlEye on, Direct Connect gets you kicked about 2 seconds after joining ("BattlEye Init has not completed fast enough"). Use `-NoBattlEye` (which passes `-NoBE`) for local testing. For a public server, drop it and forward ports 7777–7781 so the server shows up in the community list.
- **RCON idle timeout:** the server closes RCON connections after 60s idle. The bot pings every 45s and reconnects if needed.
- **Keep `bLogging=false`** in `[SourceRCON]`. With it on, the server writes the RCON password into its log. To make a new password, run `setup-rcon.ps1 -NewPassword`.
- **Help is paged:** `help` replies come back in pages. Use `npm run rcon -- help` to see the command list.

## Adding Commands
Edit `bot\config.json` → `commands`. You don't need to change any code:

```json
"tp": { "rcon": "teleport {player} {arg1}", "reply": "{player} -> {arg1}", "cooldown": 300, "minArgs": 1, "usage": "<poi>" }
```

Placeholders are `{player}`, `{args}` (all arguments) and `{arg1}`…`{argN}`. Command options:

| Option | What it does |
| --- | --- |
| `rcon` | The RCON command, or a list of commands |
| `reply` | Message sent back to chat |
| `cooldown` | Seconds before the same player can use it again |
| `globalCooldown` | Seconds before anyone can use it again |
| `adminOnly` | Only players in `admins` can use it |
| `minArgs` | Minimum number of arguments |
| `usage` | Help text shown when arguments are missing |
| `enabled` | Set to `false` to turn the command off |

Player text is stripped down to letters, numbers, spaces and `_ . - #` before it goes into an RCON command, so players can't sneak extra admin commands into their messages.

Tests: `cd bot; npm test`

## Running against a remote game server (Linux VPS)
The bot can run on a different machine from the game server. Log tailing doesn't work remotely, so chat comes in by webhook only.

1. In `bot/config.json` set `rcon.host` / `rcon.port` / `rcon.password` to the game server's RCON, `chatSources` to `["webhook"]`, and:
   ```json
   "webhook": { "host": "0.0.0.0", "port": 8090, "allowFrom": ["<game server IP>"] }
   ```
   `allowFrom` makes the bot refuse webhooks from any other address. Always set it when `host` isn't `127.0.0.1`, otherwise anyone could post fake chat with an admin's AlderonId.
2. On the game server, add the bot machine's IP to `[SourceRCON] IPAllowList` and point the webhooks at it in the server's `Game.ini` (not `GameUserSettings.ini`):
   ```ini
   [ServerWebhooks]
   bEnabled=true
   Format="General"
   PlayerChat="http://<bot machine IP>:8090/PlayerChat"
   PlayerRespawn="http://<bot machine IP>:8090/PlayerRespawn"
   PlayerQuestComplete="http://<bot machine IP>:8090/PlayerQuestComplete"
   PlayerJoinNest="http://<bot machine IP>:8090/PlayerJoinNest"
   ```
   Only `PlayerChat` is needed for chat commands; the others feed the bonus health rewards below.
3. On the bot machine, open the port to the game server only: `sudo ufw allow from <game server IP> to any port 8090 proto tcp`.
4. Install the service: copy `deploy/pot-bot.service` to `~/.config/systemd/user/`, then `systemctl --user enable --now pot-bot`. Logs: `journalctl --user -u pot-bot -f`.

## Permanent stat bonuses and nest inherits
A stat changed with `ModAttr` is lost when a player goes back to character select or relogs. The bot keeps each creature's bonuses in `bot/buffs.json` (by CharacterID) and puts them back after every spawn. It needs the `PlayerRespawn`, `PlayerLeave`, `PlayerQuestComplete` and `PlayerJoinNest` webhooks.

**Inherits.** A creature that joins a nest is marked as nested. The game re-uses the same CharacterID when an existing creature is hatched again, so every hatch wipes what that creature had (inherits, stage history, survival streak) and it starts over with fresh rolls. Each time it reaches a growth stage it rolls from that stage's pool, once per stage, and the player is told what it inherited. Stages live in `bot/config.json`:

```json
"bonuses": {
  "adoption": true,
  "labels": { "MaxHealth": "Max Health" },
  "caps": { "MaxHealth": 500 },
  "stages": [
    { "name": "Hatchling", "growth": 0, "pick": 1, "pool": [
      { "attribute": "MaxStamina", "amount": 10 },
      { "attribute": "MaxHealth", "min": 20, "max": 60, "step": 10, "weight": 3 } ] },
    { "name": "Juvenile", "growth": 0.25, "pick": "all", "pool": [ { "attribute": "MaxHealth", "amount": 50 } ] }
  ]
}
```

A pool entry can also be tiered: `{ "attribute": "MaxHealth", "tiers": [5, 10, 15] }` rolls "+1", "+2" or "+3 Max Health", worth that percentage of the creature's own stat (so it grows with the creature). Tiers are equally likely unless `tierWeights` is given.

`pick` is how many different entries a stage gives (`"all"` for every one). An entry has a fixed `amount` or a random `min`..`max`; `weight` makes it more likely. `caps` limits a creature's total per stat. A stage with `"chance": 0.25` only pays out for one creature in four (rolled once per creature); `text` replaces the "reached X and inherited" wording in the player's message, and `failText` is sent to creatures that miss. `"unique": true` stops a creature inheriting the same stat twice, and `"maxInherits": 6` stops rolling once it has that many.

`failMessage` is sent to a player, once per spawn, if their bonuses could not be put back (RCON down, or a stat the bot could not read or change). The bot keeps retrying on every check either way.

**Fresh spawns.** `"fresh": { "inherits": 3, "maxGrowth": 0.3 }` gives creatures that were not hatched in a nest a smaller set: the first time the bot sees one, if its growth is at most `maxGrowth`, it picks `inherits` of the guaranteed stages at random and the creature rolls only at those. Creatures first seen older than that get nothing. No lucky roll. Add `"odds": [25, 50, 50, 20]` to weight how many it gets (weights for 0, 1, 2, 3; they need not add up to 100), or `"min": 0` for equal odds from 0 to `inherits`, `"stages": [...]` to limit which stages can be picked, and `"noneText"` to tell a creature that was dealt none.

**Marks for the nest owner.** `"nestReward": { "marks": 100, "adoption": false, "pairCooldownHours": 1 }` gives the parent marks (`AddMarks`) each time a player joins their nest. `adoption` says whether adopted players count, and `pairCooldownHours` stops the same parent and child repeating it for marks.

**Chat.** Anyone: `.inherit` shows what their current creature has. Admins: `.bonus <stat> <amount> <player>`, `.bonus show <player>`, `.bonus nest <player>` (mark as nested by hand), `.bonus clear <player>`.

**How bonuses are kept on (measured on a live server).** `GetAttr` returns a stat as it is right now, and the game multiplies some stats by what the creature is doing: a bleed heal rate reads a quarter of its usual value while the creature runs. `ModAttr` and `SetAttr` change the underlying value. Every rebuild of a dinosaur (spawn, each growth tick, about once a minute while growing) resets all stats and drops whatever `ModAttr` added. So the bot does not judge by a stat's value. It leaves two tiny markers (+0.0137) on stats that hold still (`canaries`, default `CombatWeight` and `MaxStamina`): markers present means nothing was rebuilt and nothing is touched; both gone means a rebuild, so every bonus is added once and the markers are replaced. Percentages are taken from the stat's underlying value, which the bot works out from how far the reading moves when it adds the bonus. To remove a bonus the bot uses `SetAttr` back to the recorded value, because the game refuses to lower some stats with a negative `ModAttr`.

## Custom Skin Prices
The game has no setting for skin prices, so the bot corrects the price after the sale. It needs the `PlayerPurchase` webhook. When a listed skin is bought, the bot adds or removes marks so the player ends up paying the server's price, and tells them.

```json
"skinPrices": {
  "prices": { "SkinData_Theri_Secretary": 12000, "SkinData_Theri_Default": 0, "SkinData_Rex_Albino": { "1": 20000, "2": 500 } },
  "labels": { "SkinData_Theri_Secretary": "Secretary" }
}
```

A plain number is the price of buying the skin; upgrades keep the game's price unless you list them by upgrade level. `labels` gives the name shown to players. Every purchase is written to the bot log with the skin's internal name, which is how to find the names to put in the list. A price above the game's can't stop a purchase: if the player can't afford the extra, the bot takes what they have.

## Survival Bonuses
A `survival` block under `bonuses` such as `{ "firstHours": 5, "everyHours": 5, "attribute": "DamageMultiplier", "amount": 0.01, "maxBonus": 0.1, "text": "Ability damage is now +{total}%.", "textScale": 100 }` gives a creature that much of a stat for every `everyHours` it stays alive, lost on death. The survival clock itself always runs, because the master role uses it.

## Master Survivalist Role
`"master": { "role": "Master Survivalist", "hours": 10, "quests": 50, "marks": 50000 }` under `bonuses`. A creature earns it when it has survived `hours` without dying and has itself completed `quests` quests (`PlayerQuestComplete` webhook). The quest count belongs to the creature and is kept through death; the survival clock is not. The player is paid `marks` while on that creature (marks belong to the creature in this game), once per creature, and promoted to `role` if their current role is `None` or one of `replaces`. If the promotion fails, for example because the role has not been created on the game server yet, it is tried again on later checks. Players check progress with `.quests`; an admin wipes a creature's quest count with `.bonus questreset <player>`. A creature that is hatched again starts over.

## Discord Roles Mirrored In Game
`linking.roleSync` lists Discord roles that linked players should also hold in game, highest priority first:

```json
"roleSync": [ { "discordRoleId": "<discord role id>", "gameRole": "Fossil Fam" } ]
```

The game role must exist in the game server's own role config, which is also where its colour comes from; nothing about the Discord role's look is copied. A player holds one game role at a time, so a mirrored role is only set over no role or over the earned master role, never over a staff role (`exemptRoles`). A player who loses the Discord role, leaves the Discord server or is unlinked goes back to the master role if they have earned it, otherwise to no role (`Demote`). Roles are compared when a player comes online and every `roleSyncSec` (default 300) after that. A player holding a mirrored role who completes the master requirements is still paid and told, but keeps the mirrored role.

## Commands Restricted to Certain Channels
`"commandChannels": ["Local"]` makes the bot answer commands only in those chat channels. A command typed elsewhere is ignored without a reply. The linking warnings tell new players which channel to use.

## Daily Rewards for Discord Roles
`"daily": { "marks": 5000, "hours": 24, "discordRoleId": "<discord role id>" }` under `bonuses` pays linked players who hold that Discord role. A player's window of `hours` starts the first time they spawn in after the previous one ended. During it, each creature they already owned when the window started is paid `marks` once, at the moment they spawn in as it (marks belong to the creature and can only be given to the one being played). A creature first seen after the window started waits for the next window. The bot only knows creatures it has seen spawn, so one that has never been played since the bot was installed counts as new the first time.

## Growth Storms
While the game's weather is rain or a storm, every spawned-in creature that is still growing earns extra growth boost for the duration of that weather (`bot/src/storm.js`).

```json
"storm": { "enabled": true, "payoutMinutes": 10, "payoutGrowth": 0.0025, "weather": ["rain", "storm"],
           "natural": true, "roles": ["Server Owner", "Senior Moderator", "Moderator"] }
```

Measured on the live server: creatures do not grow just by existing, and `RewardGrowth <player> X` pays X multiplied by the species' `Core.GrowthPerSecond` value for its stage, spread over 60 seconds. So one `payoutGrowth` is fair across species in the same way quest rewards are. Each player banks the minutes they spend spawned in during a storm; every `payoutMinutes` earns one payout, and leftover minutes carry over to the next storm. The start and end are announced to everyone.

**Categories.** Passive growth is `GlobalPassiveGrowthPerMinute` multiplied by the species' `Core.GrowthPerSecond` curve value for its stage (measured: 0.0005 x 5.33 and 0.0016667 x 1.6 both give 0.00267 per minute), and `RewardGrowth` is scaled by the same curve value, so one `payoutGrowth` is a different share of the grow time for each grow-time category. A species listed in `storm.categories` instead gets growth added directly (`ModAttr <id> Growth x`, exact and species-independent):

```json
"categories": [{ "name": "Apex", "growHours": 5, "stormMinutes": 30, "savesMinutes": 30, "dinos": ["Tyrannosaurus", "..."] }]
```

Sitting through `stormMinutes` of storm saves `savesMinutes` of a `growHours` grow, so each storm minute adds `savesMinutes / stormMinutes / (growHours * 60)` growth (0.003333 for the example). Species names are matched ignoring case and spaces; a species in no category gets the default `payoutGrowth`, and is logged once.

`natural` makes the game's own weather trigger storms. Staff can also run one: `.storm 30` starts a 30-minute storm (sets the weather, clears it afterwards), `.storm stop` ends it, and `.storm` on its own shows the status to anyone. Storm control is for the bot's `admins` and for players whose game role is listed in `roles`.

## Account Linking: Modes and Free Trial

`bot/src/linking.js`. `linking.mode` is `off`, `warn` (unlinked players get one invitation, nobody is kicked) or `enforce` (an unlinked player is kicked `graceMinutes` after joining). With `linking.trialHours` set, enforce mode first gives each unlinked player that many hours spawned in (time in the character menu or offline does not count), added up over all visits and kept in `links.json`; they are told how much is left once per visit. When it is used up they get the `graceMinutes` timer on every join and are kicked if still unlinked.

```json
"linking": { "mode": "enforce", "trialHours": 168, "graceMinutes": 10 }
```

### Linking: What Discord Must Allow

Players type `.link` in game chat for a code, then `/link` in Discord and enter it. Set `linking.channelName` (e.g. `"verify-yourself"`) and the in-game reply names that channel. For members to be able to run `/link`, three things in the Discord server settings must be right (admins bypass all of them, so test with "View Server As Role"):

1. The member's role, or `@everyone` in the linking channel, has **Use Application Commands**.
2. Server Settings > Integrations > the bot > **Channels** includes the linking channel.
3. On the same page, `/link` is allowed for `@everyone`.

If a member's `/link CODE` appears as an ordinary chat message, Discord never offered them the command: one of the three is wrong. Bots cannot edit these settings; a server admin has to.

`/unlink` is staff only. Discord hides it by default, and the bot also refuses it unless the member has Administrator, Manage Server, Kick Members or Timeout Members, so a mistake in the Integrations page cannot open it up.

The bot logs every slash command it receives (`discord: /link from <name>`) and every gateway connection. If Discord stops answering heartbeats it reconnects on its own.

## Playtime Marks

`bot/src/playtime.js`. Off unless `playtime.enabled` is true. Every spawned-in player gets `marksPerMinute` Marks (default 10) for each minute spawned in, on the creature being played, with no chat message. Payouts are not logged individually; a total is logged every `reportMinutes` (default 60).

```json
"playtime": { "enabled": true, "marksPerMinute": 10 }
```

## Restart Countdown in Discord

`bot/src/restarts.js`. Off unless `restarts.enabled` is true. The game server restarts itself at the times in its Game.ini (`ScheduledRestartTimes`, UTC) and shows its own countdown in game; the bot does not restart anything. It posts a notice in a Discord channel before each restart and one when it happens.

```json
"restarts": { "enabled": true, "channelId": "<Discord channel id>", "timesUtc": ["00:00", "06:00", "12:00", "18:00"], "warnMinutes": [15, 5, 1] }
```

`timesUtc` must match the game's restart times. Notices show the restart time in the reader's own time zone. A notice that gets replaced also carries Discord's live countdown (`{when}`); with `keepOld` the default wording is the fixed "in 5 minutes", because kept notices with a live countdown would all tick down together and read the same. Each new notice deletes the bot's previous one (set `keepOld` to true to keep them). `warnSeconds` adds marks counted in seconds, for example every second of the last minute; set `tickSec` to 1 with those. All marks under a minute share one message, which is edited at each mark and deleted when the restart notice is posted. A mark that cannot be sent in time is skipped, not sent late. `message` and `nowMessage` change the wording (`{when}`, `{time}`, `{minutes}`). The bot needs View Channel and Send Messages in that channel. A bot that starts between two warnings does not post the ones it missed.

## Family Growth Boost

`bot/src/family.js`. Off unless `family.enabled` is true. Needs `bonuses` (it uses the nest parentage recorded there).

```json
"family": { "enabled": true, "babyBoost": 0.10, "parentBoost": 0.10, "gameBabyBoost": 0.03, "rangeMeters": 50 }
```

While a nested creature is within `rangeMeters` of the parent it hatched from, the bot adds a share of whatever each of them grew since the last tick (`ModAttr <id> Growth x`). The game itself gives the baby +3% next to its parent (measured), so the baby is topped up to `babyBoost` in total. Jumps larger than `maxPerMinute` (admin commands) are not boosted.

## Marks Shop

`bot/src/shop.js`. Off unless `shop.enabled` is true. Players buy tokens with the Marks of the creature being played (`PlayerInfo` to read the balance, `RemoveMarks` to charge). Tokens are kept per player in `inventory.json`, at most `maxItems` (default 10) in total, and only for players linked to Discord.

- `.shop` lists the items. `.buy <item>` buys one token. `.buy <item> <choice>` buys one and uses it at once.
- `.use <item> [choice]` uses a token; `.inv` shows the inventory.
- `cooldownMinutes` is server-wide per item (items with the same `cooldownGroup` share one), starts when a token is used, and survives a bot restart. A token is only taken once its effect has happened.

```json
"shop": { "enabled": true, "maxItems": 10, "items": {
  "reroll":  { "price": 2000 },
  "weather": { "price": 3000, "cooldownMinutes": 120, "minMinutes": 15, "maxMinutes": 60, "options": ["ClearSky", "Cloudy", "Overcast", "Fog", "Snow"] },
  "storm30": { "price": 5000, "cooldownMinutes": 180, "cooldownGroup": "storm", "stormMinutes": 30, "announce": "A 30 minute growth storm has been used!" },
  "storm60": { "price": 8000, "cooldownMinutes": 180, "cooldownGroup": "storm", "stormMinutes": 60, "announce": "A 1 hour growth storm has been used!" } } }
```

- `reroll`: swaps one tiered inherit of the current creature (chosen by its number in `.inherit` order) for a random stat the creature does not hold, at a newly rolled tier. Needs `bonuses` enabled.
- `weather`: sets the chosen weather for a random whole number of minutes between `minMinutes` and `maxMinutes`. While it lasts the bot puts the weather back each minute if the game changes it; afterwards the game has it back. Refused during a Growth Storm. Keep the storm's weather (`storm.weather`) out of `options`.
- Any other key with `stormMinutes`: starts a Growth Storm of that length (the same as a staff `.storm <minutes>`) and ends a held weather. Refused while a storm is active. Needs `storm` enabled.

## Daily Login Streak

`bot/src/streak.js`, state in `bot/streaks.json`. Off unless `streak.enabled` is true.

```json
"streak": { "enabled": true, "rewards": [20, 30, 40, 50, 60, 80, 100], "minMinutes": 10, "resetHourUtc": 0,
            "graceDays": 1, "milestones": [{ "day": 30, "marks": 500 }] }
```

Once a day (days start at `resetHourUtc`), a linked player who has been spawned in for `minMinutes` is paid the Marks for their streak day; the last `rewards` entry repeats from then on. Missing up to `graceDays` days in a row keeps the streak, more resets it to day 1. Each milestone pays once per player, ever. `.streak` shows a player where they stand.

## Live Server Report In Discord

`status.js` keeps one message in a Discord channel up to date (edited every `tickSec`, default 60 s) with who is on the game server: player count, each player's name, species and growth, the weather, an active Growth Storm and the next scheduled restart. AlderonIDs and locations are never shown. While the game server cannot be reached it reads "offline or restarting".

```json
"status": { "enabled": true, "channelId": "<channel id>", "tickSec": 60, "title": "Server status", "showNames": true, "showSpecies": true, "showGrowth": true }
```

The bot needs View Channel and Send Messages in that channel. Use a channel only the bot can post in, so the report stays the last message.
