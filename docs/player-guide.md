# CARNAGE SURVIVAL: Inherits, Nesting and Roles

Your creature can earn permanent stat bonuses called **inherits**, a damage bonus for staying alive, and the **Master Survivalist** role for long-term play. Here is how all of it works.

## Inherits

An inherit is a permanent bonus to one stat on one creature. It is rolled at random and announced to you in chat when you earn it.

**The 12 possible inherits**

Max Health, Max Stamina, Combat Weight, Speed (sprinting), Bleed Heal, Poison Heal, Venom Heal, Paralysis Heal, Toxin Heal, Health Recovery, Stamina Recovery, Ability Damage.

**Each inherit comes in three strengths**

| Tier | Chance |
| --- | --- |
| +1 | 60% |
| +2 | 35% |
| +3 | 5% |

So you might roll "+1 Speed" or, if you are lucky, "+3 Max Health". The bonus is a share of your creature's own stat, so it grows as your creature grows. Ability Damage applies to every ability your creature has.

A creature never gets the same inherit twice. Every inherit it holds is a different stat.

How many inherits a creature gets depends on how it came into the world.

## Nested creatures (hatched from a player's nest)

Being hatched from another player's nest is the best start a creature can have.

| Growth stage | What you earn |
| --- | --- |
| Hatchling | 1 random inherit, as soon as you hatch |
| Juvenile | 1 random inherit |
| Adolescent | 1 random inherit |
| Sub Adult | 1 random inherit |
| Adult | 2 random inherits |

- **One inherit per growth stage, and two at Adult: 6 in total**, each a different stat.
- There are no bonus rolls.

**For the parent:** you earn **100 Marks** for each player who hatches from your nest. The same parent and hatchling pair pays out once every hour.

**Adoption does not count.** An adopted creature earns no nested inherits and the adopter earns no Marks. It is treated as a fresh spawn (below).

## Fresh spawns (a new creature not hatched from a nest)

A brand-new creature that wasn't nested gets a smaller, luck-based set.

- It is dealt **0, 1, 2 or 3 inherits**, decided the first time it spawns.
- Odds: 0 inherits 17%, 1 inherit 34.5%, 2 inherits 34.5%, 3 inherits 14%.
- They arrive at random growth stages between **Juvenile and Adult**. You find out as you reach each stage.
- If you were dealt none, you'll be told: "Your creature received no spawn inherits."
- Creatures that already existed before this system get nothing. Only new creatures roll.

| | Nested | Fresh spawn |
| --- | --- | --- |
| Inherits | 6 (two at Adult) | 0 to 3, by luck |
| Stages | Hatchling to Adult | Juvenile to Adult |

## Keeping and re-rolling inherits

- Inherits belong to **that one creature**. Your other creatures have their own.
- They stay through **logging out, switching creatures and dying**. If death costs you growth and you grow back, you keep what you had, but a stage you already passed does **not** roll again.
- While a creature is still growing, its bonuses may drop for a few seconds each time it grows and then come back. Once it is an Adult they stay on steadily.
- If the bonuses can't be put back for some reason you'll see "Failed to reapply stats at this time." They are restored automatically as soon as possible.
- **Want different inherits?**
  - **Nested:** get hatched from a nest again. That wipes the creature's old inherits and starts it over with new rolls.
  - **Fresh spawn:** make a new creature.

## Survival bonus

Stay alive and your creature hits harder.

- **+1% ability damage for every 5 hours survived**, up to a maximum of **+10%** at 50 hours. This is separate from the Ability Damage inherit and adds to it.
- The clock only runs while you are spawned in as that creature. Logging out pauses it, and nothing is earned while you're offline.
- **Dying removes the bonus and resets that creature's clock to zero.** Your inherits are not affected.

## Master Survivalist

- Earned by a single creature that has **survived 10 hours without dying** and **completed 50 quests** itself.
- Quests only count for the creature that did them. They are kept if it dies; the survival clock is not.
- Reward: **50,000 Marks**, paid to that creature.

## Linking your account to Discord

Linking ties your AlderonID to your Discord account. It unlocks the login streak, the shop and role rewards. New players get a free trial of 7 days of time spawned in; after that you need to be linked to keep playing.

1. In game, type `.link` in chat. You get a 6 character code that lasts 10 minutes.
2. In our Discord, go to the **verify-yourself** channel and type `/link`.
3. Pick the CarnageBot command that pops up above the chat box, put your code in the `code` box and send.

Typing `/link CODE` as one normal message does nothing; it has to be the command from the popup. One AlderonID per Discord account. Ask staff if a link needs changing.

## Fossil Fam

Members with the **Fossil Fam** role in our Discord, whose account is linked, also get:

- The **Fossil Fam** role in game.
- **5,000 Marks once every 24 hours** for each creature you already own, paid when you spawn in as that creature. A creature you create during those 24 hours gets its first payout in the next 24-hour period.
- Fossil Fam stays your in-game role even if you earn Master Survivalist. You still receive the Master Survivalist reward.

## Playtime Marks

You earn **10 Marks for every minute** you are spawned in. They go to the creature you are playing, with no message.

## Daily login streak

Play every day and earn Marks. Your account must be linked to Discord.

| Streak day | Marks |
| --- | --- |
| 1 | 20 |
| 2 | 30 |
| 3 | 40 |
| 4 | 50 |
| 5 | 60 |
| 6 | 80 |
| 7 and after | 100 |

- Paid once a day, automatically, after you have been spawned in for **10 minutes**. The Marks go to the creature you are playing at that moment.
- A new day starts at **00:00 UTC**.
- Miss one day and your streak carries on. Miss two days in a row and it starts again at day 1.
- Reach a **30 day streak** for a one-time bonus of **500 Marks**.

## Shop

Spend Marks on tokens. The Marks come from the creature you are playing; the tokens go into your inventory and stay with you on any creature. You need a linked Discord account.

| Token | Price | Cooldown | What it does |
| --- | --- | --- | --- |
| Reroll Token | 2,000 Marks | None | Swaps one inherit of your current creature for a new random one |
| Weather Token | 3,000 Marks | 2 hours | Sets the weather you choose for a random time, up to 1 hour. Rain and storms cannot be chosen |
| 30 Storm Token | 5,000 Marks | 3 hours | Starts a 30 minute Growth Storm |
| 60 Storm Token | 8,000 Marks | 3 hours | Starts a 1 hour Growth Storm |

- `.buy reroll`, `.buy weather`, `.buy storm30` or `.buy storm60` buys one token.
- `.use reroll` lists your inherits with numbers, for example `[1] +1 Bleed Heal [2] +2 Stamina Recovery`. `.use reroll 2` swaps number 2. `.buy reroll 2` buys a token and uses it in one go.
- `.use weather` lists the options, then `.use weather fog`.
- `.use storm30` or `.use storm60` starts the storm.
- `.inv` shows your inventory. It holds 10 tokens in total, of any mix.
- A re-roll always gives a different inherit from the ones your creature already has. Its strength (+1, +2 or +3) is rolled fresh, so it can come out weaker or stronger.
- Cooldowns are shared by the whole server and start when a token is used. The two storm tokens share one cooldown: after either is used, neither can be used for 3 hours. You can still buy and store tokens during a cooldown.
- A token is only used up if it worked.

## Chat commands

Type these in game chat. Commands start with a full stop.

| Command | What it shows |
| --- | --- |
| `.inherit` | The inherits on your current creature |
| `.survival` | How long your creature has survived, its damage bonus and the next reward |
| `.quests` | Your creature's progress towards Master Survivalist |
| `.streak` | Your login streak and the next reward |
| `.shop` | What the shop sells and the prices |
| `.buy <item>` | Buy a token |
| `.use <item>` | Use a token from your inventory |
| `.inv` | Your token inventory |
| `.help` | All commands available to you |
