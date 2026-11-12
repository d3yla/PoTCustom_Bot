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

## Permanent bonus health
Health added with `ModAttr` is lost when a player goes back to character select or relogs. The bot keeps each player's earned points in `bot/buffs.json` (by AlderonId) and adds them back whenever the game has reset them. It checks online players every `pollSec` seconds and a few seconds after a `PlayerRespawn` webhook, and remembers the value it left so points are never added twice.

Admins, in game chat: `.hpbuff 25 <player>` (give 25 points), `.hpbuff off <player>` (remove all), `.hpbuff list`.

Points can also be earned from webhook events. Add rules under `healthBuff.rewards` in `bot/config.json`:

```json
"healthBuff": {
  "maxPoints": 1000,
  "rewards": [
    { "name": "quest", "event": "PlayerQuestComplete", "where": { "Quest": "^Collect" }, "points": 5 },
    { "name": "nested", "event": "PlayerJoinNest", "idField": "ChildAlderonId", "nameField": "ChildName", "points": 25 }
  ]
}
```

`where` is a set of regexes matched against fields of the webhook payload. `idField` / `nameField` say which player in the payload gets the points (default `PlayerAlderonId` / `PlayerName`). Every webhook the bot receives is written to `bot/webhook-samples.log`, which is the place to look up real quest names and field names.
