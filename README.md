# PoT Chat Bot

A chat command bot for a Path of Titans dedicated server. Players type `.heal`, `.rules` and so on in chat (the game drops messages that start with `!`, so the prefix is `.`). The bot gets those messages from the server's chat webhook (with the server log as a backup) and runs admin commands through RCON.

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
- **Chat in:** the server POSTs every chat message to the bot (`[ServerWebhooks] PlayerChat`, JSON with `PlayerName`, `Message`, `AlderonId`). The server log line `AlderonLogParse: ChannelId: ... Message: ... AlderonId: ...` is a backup source. Duplicates are dropped.
- **Commands out:** sent over RCON on 127.0.0.1:7779. Replies go only to the player who asked, via `systemmessage <player> <text>`.
- **Admins** are matched by AlderonId (`adminsByIdOnly: true`), so nobody can get admin by copying a name.

## Gotchas
- **Prefix:** the game won't send a chat message that starts with `!`, so the bot uses `.` instead.
- **BattlEye:** with BattlEye on, Direct Connect gets you kicked about 2 seconds after joining ("BattlEye Init has not completed fast enough"). Use `-NoBattlEye` (which passes `-NoBE`) for local testing. For a public server, drop it and forward ports 7777–7781 so the server shows up in the community list.
- **RCON idle timeout:** the server closes RCON connections after 60s idle. The bot pings every 45s and reconnects if needed.
- **Keep `bLogging=false`** in `[SourceRCON]`. With it on, the server writes the RCON password into its log. To make a new password, run `setup-rcon.ps1 -NewPassword`.
- **Help is paged:** `help` replies come back in pages. Use `npm run rcon -- help` to see the command list.

## Adding commands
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

## Custom skin prices
The game has no setting for skin prices, so the bot corrects the price after the sale. It needs the `PlayerPurchase` webhook. When a listed skin is bought, the bot adds or removes marks so the player ends up paying the server's price, and tells them.

```json
"skinPrices": {
  "prices": { "SkinData_Theri_Secretary": 12000, "SkinData_Theri_Default": 0, "SkinData_Rex_Albino": { "1": 20000, "2": 500 } },
  "labels": { "SkinData_Theri_Secretary": "Secretary" }
}
```

A plain number is the price of buying the skin; upgrades keep the game's price unless you list them by upgrade level. `labels` gives the name shown to players. Every purchase is written to the bot log with the skin's internal name, which is how to find the names to put in the list. A price above the game's can't stop a purchase: if the player can't afford the extra, the bot takes what they have.

## Survival rewards
Under `bonuses`:

```json
"survival": { "role": "Survivalist", "roleHours": 10, "firstHours": 5, "everyHours": 5,
              "attribute": "DamageMultiplier", "amount": 0.01, "maxBonus": 0.01,
              "text": "Ability damage is now +{total}%.", "textScale": 100 }
```

Each creature has a clock that runs only while it is spawned in and goes back to zero when it dies (`PlayerLeave` with `FromDeath`). At `firstHours`, and every `everyHours` after (optionally up to `maxHours`), the creature gains `amount` of `attribute`; up to `maxBonus` in total; add `"marks": 1000` to pay marks as well or instead. The stat bonus lasts for that life only and is re-applied like any other bonus. The role is given at `roleHours`, only to players whose role is `None`, so staff and other earned roles are never overwritten. `text` is the message (`{total}` is the bonus so far times `textScale`). Players check their clock with `.survival`.

## Quest role
`"quests": { "role": "Master Quester", "target": 50, "replaces": ["Survivalist"] }` under `bonuses` counts every quest a player completes, on any creature (`PlayerQuestComplete` webhook). Death doesn't reduce it. At `target` the player is promoted to `role` if their current role is `None` or one of `replaces`; add `"marks"` for a one-time payout. Players check progress with `.quests`. An admin wipes a player's count with `.bonus questreset <player>` (their role is left as it is).

## Log to Discord
Set `"discordLog": { "url": "<Discord channel webhook URL>", "events": true }` in `bot/config.json` and everything the bot logs is also posted to that channel: commands, inherits, nest rewards, survival, quests, skin purchases, RCON connects. With `events` on, game events are logged as one line each too (spawn, leave, death, quest, nest, purchase, public chat; whispers are left out). Lines are sent in batches every few seconds, and mentions are disabled. The top-level `"name"` (currently `Carnagebot`) is the name the messages are posted under. The webhook URL is a secret: keep it in `config.json`, which is not committed.

## Discord account linking
Players can be required to link their AlderonId to a Discord account before they may stay on the game server (`bot/src/linking.js`).

1. In game the player types `.link` and is sent a one-time code (valid 10 minutes).
2. In Discord they run `/link code:<code>`. One AlderonId per Discord account, and one Discord account per AlderonId.
3. Anyone online and unlinked after `graceMinutes` is kicked with `kickReason`. The timer restarts each time they join. A linked player who has left the Discord server is unlinked the next time they join the game.

```json
"linking": {
  "mode": "off",
  "graceMinutes": 5,
  "kickReason": "Must link AlderonID to play on Carnage server.",
  "exemptRoles": ["Server Owner", "Senior Moderator", "Moderator", "Trial Moderator"],
  "discord": { "token": "<bot token>", "guildId": "<Discord server id>", "linkedRoleId": "<role id>" }
}
```

`mode` is `off`, `warn` (messages and "WOULD KICK" log lines, nobody is kicked) or `enforce`. Players with an exempt role and the bot's `admins` are never kicked. Links are stored in `bot/links.json`.

Set `linking.discord.linkedRoleId` to give that Discord role to everyone who links. For this the bot needs the **Manage Roles** permission and its own role must sit above the linked role in the server's role list. Discord removes roles when someone leaves, so a linked player who turns up without the role has left and rejoined: they are unlinked and must link again. `.unlink` / `/unlink` take the role away.

The Discord side needs its own bot application (Developer Portal), invited to the server with the `bot` and `applications.commands` scopes. It needs no privileged intents and no channel permissions: it only answers the `/link` and `/unlink` slash commands, and replies are visible only to the person who ran them. `/unlink` is hidden from non-admins by default; grant it to staff in Server Settings > Integrations. In game, admins can use `.unlink <player>`. The token can also be supplied as the `POT_DISCORD_TOKEN` environment variable.

## Discord role buttons
`rolePanels` in `bot/config.json` makes the Discord bot post a message with one button per role; a click adds that role and a second click removes it (`bot/src/rolepanels.js`).

```json
"rolePanels": [
  { "key": "main", "channelId": "<channel id>", "text": "**Pick your roles**\nClick a button to get that role. Click it again to remove it.",
    "roles": [ { "id": "<role id>", "emoji": "🔔" }, { "id": "<role id>", "emoji": "📝", "label": "Changelogs" } ] }
]
```

A button's label is the role's name unless `label` is given. The bot needs View Channel and Send Messages in that channel, Manage Roles, and every listed role must sit below the bot's own role. The posted message id is kept in `bot/role-panels.json`, so after a config change a restart edits the existing panel rather than posting another. Only roles listed on a panel can ever be granted this way.
