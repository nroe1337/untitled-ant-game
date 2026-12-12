# The tapestry (planned midgame mechanic, Nate Dec 12)

Not built yet. Mockup: project files `ant-game/mockups/tapestry.html`.

## Shape
- A hanging cloth of rows (a table), each row with text beside it saying what it gives.
- Motifs are earned from deeds and placed in a row (3 slots). Rows are drafted freely, in any order.
- A row works only once woven in (locked, takes about an hour of game time). Unpicking a woven row costs beetle ivory and time.
- A row whose 3 motifs make a known pattern (order doesn't matter) gets that pattern's rule. Any other full row is a plain
  weave: a tiny bonus by its most common motif (e.g. Mandible: soldiers +3%). Unfound patterns show as "? ? ?".
- Beetle ivory lengthens the loom (more rows). The loom starts at 2 rows.
- The whole tapestry persists through flights: it is the line's history.

## Place in the game
- The midgame mechanic: it opens after the third flight and ties the flight-loop systems together.
- On opening, the weavers "remember" motifs for big deeds already done, so it starts with 2 or 3.
- Slow by design: most motifs are once per line, a few at most once per colony.
- Patterns change rules in midgame systems (flights, war, the wider world, seasons, crowns, castes), never food or births.
- Masterwork (Star, Star, Star) counts toward migration (a new `MIGRATION.needs` entry).
- Long-term balance (Nate): patterns are permanent across flights, so keep them small, and keep the big rule changes
  (Turning year, Many hands, Old guard) rare: their motifs should take many colonies to collect.

## Motifs
| Motif | Earned by |
|---|---|
| Wing | a nuptial flight |
| Sun | a summer lived through |
| Frost | a winter with no one starving |
| Mandible | 10 raids repelled in one colony |
| Stone | a stronghold held |
| Eye | a rumoured place picked clean |
| Leaf | 25 grass tiles claimed |
| Star | a wonder crowned |
| Crown | a crown raised to level 10 |
| Spindle | a caste post opened |

## Patterns (any order)
| Motifs | Name | Rule |
|---|---|---|
| Wing, Wing, Sun | Fair winds | Fine evenings come twice as often. |
| Wing, Eye, Star | Homing | A flight keeps one opened caste post. |
| Mandible, Stone, Eye | Watchtower | Raiding columns are seen 30s sooner. |
| Mandible, Mandible, Stone | Old guard | Each stronghold's catch is halved. |
| Frost, Frost, Sun | Turning year | One winter in three is skipped. |
| Frost, Stone, Leaf | Hard ground | Expeditions go out in winter, at half pace. |
| Eye, Eye, Leaf | Old trails | Rumours only go cold by trips, never by time. |
| Leaf, Leaf, Sun | Green road | A scout trip claims 2 tiles. |
| Crown, Crown, Star | Steady head | Changing crowns has half the cooldown. |
| Spindle, Spindle, Wing | Many hands | One more post for every caste. |
| Mandible, Frost, Spindle | Winter guard | Raids in winter are a quarter smaller. |
| Star, Star, Star | Masterwork | Counts toward migration. |
