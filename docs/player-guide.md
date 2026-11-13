# CARNAGE SURVIVAL: Inherits, Nesting and Roles

Your creature can earn permanent stat bonuses called **inherits**, a damage bonus for staying alive, and roles for long-term play. Here is how all of it works.

## Inherits

An inherit is a permanent bonus to one stat on one creature. It is rolled at random and announced to you in chat when you earn it.

**The 11 possible inherits**

| Inherit | Bonus range |
| --- | --- |
| Max Health | +10 to +100 |
| Max Stamina | +10 to +30 |
| Combat Weight | +50 to +200 |
| Sprint Speed | +0.1 to +0.5 |
| Bleed Heal Rate | +0.010 to +0.050 |
| Poison Heal Rate | +0.010 to +0.050 |
| Venom Heal Rate | +0.010 to +0.050 |
| Paralysis Heal Rate | +0.010 to +0.050 |
| Toxin Heal Rate | +0.010 to +0.050 |
| Health Recovery | +0.5 to +1.5 |
| Stamina Recovery | +0.5 to +1.0 |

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
| Adult | 1 random inherit, plus a **Lucky Roll** |

- **5 guaranteed inherits**, one per growth stage.
- **Lucky Roll:** on reaching Adult you have a **25% chance** of a 6th inherit. If it misses you'll see "Reroll luck failed! Better luck next time!"
- **6 is the most any creature can hold.**

**For the parent:** you earn **100 Marks** for each player who hatches from your nest. The same parent and hatchling pair pays out once every 24 hours.

**Adoption does not count.** An adopted creature earns no nested inherits and the adopter earns no Marks. It is treated as a fresh spawn (below).

## Fresh spawns (a new creature not hatched from a nest)

A brand-new creature that wasn't nested gets a smaller, luck-based set.

- It is dealt **0, 1, 2 or 3 inherits**, decided the first time it spawns.
- Odds: 0 inherits 17%, 1 inherit 34.5%, 2 inherits 34.5%, 3 inherits 14%.
- They arrive at random growth stages between **Juvenile and Adult**. You find out as you reach each stage.
- If you were dealt none, you'll be told: "Your creature received no spawn inherits."
- **No Lucky Roll.** That is for nested creatures only.
- Creatures that already existed before this system get nothing. Only new creatures roll.

| | Nested | Fresh spawn |
| --- | --- | --- |
| Inherits | 5 guaranteed | 0 to 3, by luck |
| Stages | Hatchling to Adult | Juvenile to Adult |
| Lucky 6th | 25% at Adult | No |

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

- **+1% ability damage for every hour survived**, up to a maximum of **+5%** at 5 hours.
- The clock only runs while you are spawned in as that creature. Logging out pauses it, and nothing is earned while you're offline.
- **Dying removes the damage bonus and resets the clock to zero.** Your inherits are not affected.

## Roles

**Survivalist**
- Earned when one of your creatures survives **10 hours** without dying.
- Once earned, it is yours to keep.

**Master Quester**
- Earned by completing **50 quests**.
- Quests on any of your creatures count towards the same total.
- Dying does not reduce your progress.
- Master Quester ranks above Survivalist. If you hold Survivalist and reach 50 quests, you become a Master Quester.

## Chat commands

Type these in game chat. Commands start with a full stop.

| Command | What it shows |
| --- | --- |
| `.inherit` | The inherits on your current creature |
| `.survival` | How long your creature has survived, its damage bonus and the next reward |
| `.quests` | Your progress towards Master Quester |
| `.rules` | Server rules |
| `.help` | All commands available to you |
