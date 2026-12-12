// The world map: a flat-colour tile grid. Expeditions reveal fog; adjacent tiles can be
// claimed by a party of workers who go out, take it, and come home. Held tiles produce by terrain,
// and an outpost can be built on one (resources only) for living space, defence and triple yield. Other systems change ownership via events:
//   emit 'map:capture' { x, y }   -> tile becomes yours
// and read ctx.state.map (tiles, selected) to know what is where.
import type { GameSystem, Context } from '../../core/types';
import { actionButton, el, pointTip, progressBar, type ActionButton } from '../../core/ui';
import { fmt, type Costs } from '../../core/resources';
import { PAL, rect, setup } from '../../core/pixel';
import { MAP, NEST, WAR, EXPEDITIONS } from '../../data/balance';
import { reworkLevel, openNeighbour } from '../nest';
import { fromBalance, upgradeList } from '../../core/upgrades';
import { terrainAt, gridCell, isTown, townSite, shoreSeen, townHome, siteStatus, WIDTH, ownerAt, isFoeCore, foeOf, canClaimAt, canAssault, foeStrength, takeTile, heldTerrain, assaultArmy, sendAssault, reachable, held, W, HOME, layout, ring, cxy, isSeen, frontier, sortieCost, sortieAnts, sortieTime, sortieRisk, sendSortie, tickWorld, drawWorld, drawCell, windName, windFor, biomeName, lmName, kinOf, skyOpen, type WorldState } from './world';
import { WORLD } from '../../data/balance';
import { makeCamera, type Camera } from './camera';
import { TOWN } from '../../data/town';
import { campAt, campReach, nearCamp, canPitch, pitchCamp, campWait } from '../wonders';
import { tilePost, canPost, sendToPost, recallFrom, postOpen } from '../castes';
import { canCampaign, isWarTarget, launchCampaign, campaignNote } from '../war';
import { BK, beastAt, carcassAt, cover, kindOf, healTime, placeBeasts, tickBeasts, keepBeasts, trophyMods, drawBeast, type Beast } from './beasts';
const TOWN_SITE_IDS = Object.keys(TOWN.sites);

export type Terrain = 'grass' | 'soil' | 'stone' | 'water' | 'paved';
export type Owner = 'you' | 'rival' | 'spider' | 'humans' | null;
/** w: a wonder stands (or is being built) here; dm: the outpost is a daughter mound (Great Mound epic). */
/** sh: a stronghold stands here (see WAR.strongholds). Untaken it has no owner; taken it is a fort of yours. */
export type Stronghold = keyof typeof WAR.strongholds.kinds;
export interface Tile { t: Terrain; o: Owner; seen: boolean; outpost?: boolean; core?: boolean; w?: string; dm?: boolean; sh?: Stronghold; bst?: string;
  /** v: the tile's variant (MAP.variants, 0 plain); l: loot lying here, 'cache:<res>' or 'relic:<id>'. */
  v?: number; l?: string }
interface Claim { i: number; elapsed: number; duration: number; ants: number; cell?: number }
interface MapState { varV?: number; lootV?: number; relics?: string[]; lookout?: string | null; lookCd?: number; seed: number; tiles: Tile[]; selected: number | null; claims: number; ups?: Record<string, number>; skyUps?: Record<string, number>; auto?: boolean; autoCd?: number; claiming?: Claim | null; v2?: boolean; world?: WorldState;
  /** Scouting for an outpost: the party out, the flag it planted (and why), and the spots already shown. */
  survey?: { elapsed: number; duration: number; ants: number } | null; flag?: number | null; flagWhy?: string; flagTried?: number[];
  /** Great beasts (see ./beasts): this colony's and the carcasses of all before; trophies taken for good. */
  beasts?: Beast[]; beastsPlaced?: boolean; lastBeasts?: string[]; trophies?: string[] }
const UPS = fromBalance(MAP.upgrades, (ctx, needs) => !needs || !needs.startsWith('res:') || (ctx.res.has(needs.slice(4)) && ctx.res.get(needs.slice(4)).seen));
const SKY_UPS = fromBalance(WORLD.skyUps);
const skyL = (ctx: Context, id: keyof typeof WORLD.skyUps) => S(ctx).skyUps?.[id] ?? 0;
const yieldMult = (ctx: Context) => 1 + MAP.upgrades.lines.per * (S(ctx).ups?.lines ?? 0);

const S = (ctx: Context) => ctx.state.map as MapState;
const idx = (x: number, y: number) => y * MAP.cols + x;
const inside = (x: number, y: number) => x >= 0 && y >= 0 && x < MAP.cols && y < MAP.rows;
const xy = (i: number) => [i % MAP.cols, Math.floor(i / MAP.cols)] as const;

const TERRAIN_NAME: Record<Terrain, string> = { grass: 'Grass', soil: 'Bare soil', stone: 'Stones', water: 'Stream', paved: 'Patio slabs' };
const OWNER_NAME: Record<string, string> = { you: 'Your colony', rival: 'The rival mound', spider: 'A spider', humans: 'Humans', null: 'Unclaimed' };
const TERRAIN_COLOR: Record<Terrain, string> = { grass: PAL.grass, soil: PAL.dirt, stone: PAL.stone, water: PAL.water, paved: PAL.paved };
const OWNER_COLOR: Record<string, string> = { you: PAL.you, rival: PAL.rival, spider: PAL.spider, humans: PAL.humans };

// ---- world generation (deterministic from a seed) ----
function rng(seed: number) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
/** A fresh garden. Without features (older saves being carried over) it is bare terrain: nobody owns anything. */
function generate(seed: number, features = true): Tile[] {
  const R = rng(seed);
  const G: number[] = []; for (let i = 0; i < 64 * 64; i++) G.push(R());
  const g = (x: number, y: number) => G[(y & 63) * 64 + (x & 63)];
  const sm = (t: number) => t * t * (3 - 2 * t);
  const noise = (x: number, y: number) => { const xi = Math.floor(x), yi = Math.floor(y), xf = sm(x - xi), yf = sm(y - yi); const a = g(xi, yi), b = g(xi + 1, yi), c = g(xi, yi + 1), d = g(xi + 1, yi + 1); return a + (b - a) * xf + (c - a) * yf + (a - b - c + d) * xf * yf; };
  const fbm = (x: number, y: number) => noise(x / 7, y / 7) * 0.6 + noise(x / 3, y / 3) * 0.3 + noise(x, y) * 0.1;
  const [nx, ny] = MAP.nest, [rx, ry] = MAP.rival, [sx, sy] = MAP.spider;
  const tiles: Tile[] = [];
  const bend = R() * 6;
  const RV = MAP.river, [px, py, pw, ph] = MAP.paved;
  for (let y = 0; y < MAP.rows; y++) for (let x = 0; x < MAP.cols; x++) {
    const h = fbm(x, y);
    const river = Math.abs(x - (RV.x + Math.sin(y / RV.wave + bend) * RV.bend));
    let t: Terrain = river < 1.1 ? 'water' : h > 0.68 ? 'stone' : h < 0.38 ? 'soil' : 'grass';
    if (features && x >= px && x < px + pw && y >= py && y < py + ph) t = 'paved';
    tiles.push({ t, o: null, seen: false });
  }
  if (!features) return tiles;
  const d = (x: number, y: number, px: number, py: number) => Math.hypot(x - px, (y - py) * 1.1);
  tiles.forEach((tile, i) => {
    const [x, y] = xy(i);
    if (tile.t === 'paved') tile.o = 'humans';
    if (d(x, y, rx, ry) < 4.2 && tile.t !== 'water') tile.o = 'rival';
    if (d(x, y, sx, sy) < 2.2) tile.o = 'spider';
    if (d(x, y, nx, ny) < MAP.startReveal + 0.5) tile.seen = true;
  });
  const set = (x: number, y: number, o: Owner) => { const t = tiles[idx(x, y)]; t.o = o; t.core = true; if (t.t === 'water') t.t = 'soil'; };
  set(nx, ny, 'you'); set(rx, ry, 'rival'); set(sx, sy, 'spider');
  return tiles;
}

/**
 * Strongholds: one of each kind, placed once per garden (older saves get them too) from the map's seed.
 * They sit on free ground a fair march from the nest and apart from each other. The antlion pits lie by the
 * stream, so a living bridge can stand beside them.
 */
function placeStrongholds(s: MapState) {
  if (s.tiles.some((t) => t.sh)) return;
  const R = rng(s.seed + 77), SH = WAR.strongholds, [nx, ny] = MAP.nest;
  const far = (i: number) => { const [x, y] = xy(i); return Math.max(Math.abs(x - nx), Math.abs(y - ny)); };
  const byWater = (i: number) => { const [x, y] = xy(i); return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => inside(x + dx, y + dy) && s.tiles[idx(x + dx, y + dy)].t === 'water'); };
  const placed: number[] = [];
  const apart = (i: number) => placed.every((j) => { const [x, y] = xy(i), [px, py] = xy(j); return Math.max(Math.abs(x - px), Math.abs(y - py)) >= SH.apart; });
  const free = (i: number) => { const t = s.tiles[i]; return t.o === null && !t.core && !t.w && !t.bst && t.t !== 'water' && t.t !== 'paved'; };
  const want: Record<Stronghold, (i: number) => boolean> = { antlion: byWater, termite: (i) => s.tiles[i].t !== 'grass', wasp: (i) => s.tiles[i].t === 'grass' };
  for (const kind of ['antlion', 'termite', 'wasp'] as Stronghold[]) {
    const ok = (i: number, strict: boolean) => free(i) && apart(i) && far(i) >= SH.ring[0] && (!strict || (far(i) <= SH.ring[1] && want[kind](i)));
    let pool = s.tiles.map((_, i) => i).filter((i) => ok(i, true));
    if (!pool.length) pool = s.tiles.map((_, i) => i).filter((i) => ok(i, false));
    if (!pool.length) continue;
    const i = pool[Math.floor(R() * pool.length)];
    s.tiles[i].sh = kind; placed.push(i);
  }
}

function reveal(ctx: Context, cx: number, cy: number, r: number) {
  const s = S(ctx);
  for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
    if (!inside(x, y) || Math.hypot(x - cx, y - cy) > r + 0.5) continue;
    const t = s.tiles[idx(x, y)];
    if (!t.seen) {
      t.seen = true;
      if (t.o === 'rival' && t.core) ctx.log('Scouts map the rival mound itself. It bristles with guards.', 'warn');
      if (t.o === 'spider' && t.core) ctx.log('A web the size of a field. Something waits at its heart.', 'warn');
      if (t.bst) { const b = beastAt(ctx, idx(x, y)); if (b && !b.seenOnce) { b.seenOnce = true; const K = kindOf(b); ctx.log(`Scouts find a great beast: ${K.name.toLowerCase()}. ${K.real}`, 'story'); ctx.announce(K.name.replace(/^The /, ''), 'A great beast. It takes several assaults to bring down. Select it on the Map to see its catch and what it gives.', { small: true, kicker: 'Scouts report' }); } }
      if (t.sh && t.o !== 'you') { const K = WAR.strongholds.kinds[t.sh]; ctx.log(`Scouts find a stronghold: ${K.name.toLowerCase()}. ${K.catch}`, 'story'); ctx.announce(K.name, 'A stronghold. Select it on the Map to see what it takes, and what it gives.', { small: true, kicker: 'Scouts report' }); }
    }
  }
}

/**
 * Older saves: carry the old 40x24 garden into the 64x64 one, placed so its nest sits on the new nest.
 * Everything outside it is fresh, unowned ground. Tile indices kept elsewhere (a claim in progress, a campaign,
 * land held in world cells) move with their tiles.
 */
function migrateGarden(ctx: Context) {
  const s = S(ctx), [ow, oh] = MAP.oldSize;
  if (s.tiles.length !== ow * oh) return;
  const [ox, oy] = MAP.oldNest, [nx, ny] = MAP.nest;
  const fresh = generate(s.seed, false);
  const move = (i: number) => { const x = i % ow - ox + nx, y = Math.floor(i / ow) - oy + ny; return inside(x, y) ? idx(x, y) : null; };
  s.tiles.forEach((t, i) => { const j = move(i); if (j != null) fresh[j] = t; });
  s.tiles = fresh;
  s.selected = null;
  if (s.claiming) { const j = s.claiming.cell != null ? cellMove(s.claiming.i) : move(s.claiming.i); if (j == null) s.claiming = null; else s.claiming.i = j; }
  const war = ctx.state.war as { campaign?: { target: number } | null } | undefined;
  if (war?.campaign) { const j = move(war.campaign.target); if (j == null) war.campaign = null; else war.campaign.target = j; }
  // world cells grew too: their tiles keep their x, y from the top-left corner
  const w = s.world;
  if (w?.held) for (const c of Object.keys(w.held)) w.held[+c] = w.held[+c].map(cellMove);
  if (w?.assault) w.assault.i = cellMove(w.assault.i);
}
const cellMove = (i: number) => idx(i % MAP.oldSize[0], Math.floor(i / MAP.oldSize[0]));

// ---- tile variants and map loot (Nov 18) ----
type Variant = (typeof MAP.variants)[string][number];
const variantOf = (t: Tile): Variant | null => MAP.variants[t.t]?.[t.v ?? 0] ?? null;
const tileName = (t: Tile) => (t.v ? variantOf(t)?.name : null) ?? TERRAIN_NAME[t.t];
/** What a held tile yields each second: its terrain's yield, with its variant's added (or instead). */
function tileYield(t: Tile): Record<string, number> {
  const v = variantOf(t), out: Record<string, number> = v?.replace ? {} : { ...(MAP.yield[t.t] ?? {}) };
  for (const [r, n] of Object.entries(v?.yield ?? {})) out[r] = (out[r] ?? 0) + n;
  return out;
}
/** Roll every tile's variant once, from the map's seed (older saves too). */
function rollVariants(s: MapState) {
  const R = rng(s.seed + 313), odds = MAP.variantOdds;
  s.tiles.forEach((t) => { let r = R(), v = 0; while (v < odds.length - 1 && r >= odds[v]) { r -= odds[v]; v++; } if (MAP.variants[t.t] && !t.core) t.v = v; });
  s.varV = 1;
}
const nestDist = (i: number) => { const [x, y] = xy(i), [nx, ny] = MAP.nest; return Math.max(Math.abs(x - nx), Math.abs(y - ny)); };
const lootSpot = (t: Tile) => !t.l && !t.core && !t.sh && !t.bst && !t.w && t.o !== 'you' && t.t !== 'paved';
/** Relics: a few new ones each colony, scattered far from the nest on ground that isn't ours. */
function scatterRelics(s: MapState) {
  for (const t of s.tiles) if (t.l?.startsWith('relic:')) delete t.l;
  const ids = Object.keys(MAP.relics).sort(() => Math.random() - 0.5).slice(0, MAP.loot.relics);
  let pool = s.tiles.map((_, i) => i).filter((i) => lootSpot(s.tiles[i]) && nestDist(i) >= MAP.loot.relicDist);
  for (const id of ids) {
    if (!pool.length) break;
    const i = pool[Math.floor(Math.random() * pool.length)];
    s.tiles[i].l = 'relic:' + id; pool = pool.filter((j) => j !== i);
  }
}
/** Caches once per garden, then this colony's relics. */
function placeLoot(s: MapState) {
  const R = rng(s.seed + 919), kinds = Object.keys(MAP.loot.caches);
  s.tiles.forEach((t, i) => { if (lootSpot(t) && nestDist(i) >= MAP.loot.minDist && R() < 1 / MAP.loot.every) t.l = 'cache:' + kinds[Math.floor(R() * kinds.length)]; });
  scatterRelics(s); s.lootV = 1;
}
const lootName = (l: string) => l.startsWith('relic:') ? `${MAP.relics[l.slice(6)]?.name ?? 'A relic'} (relic)` : `A cache of ${({ twig: 'twigs', fibre: 'grass fibre', pebble: 'pebbles' } as Record<string, string>)[l.slice(6)] ?? l.slice(6)}`;
/** Land just taken: pick up what lies on it. */
function collect(ctx: Context, i: number) {
  const s = S(ctx), t = s.tiles[i], l = t.l!;
  delete t.l;
  if (l.startsWith('relic:')) {
    const R = MAP.relics[l.slice(6)]; if (!R) return;
    (s.relics ??= []).push(l.slice(6));
    ctx.log(`In the new ground the scouts find something old: ${R.name.toLowerCase()}. ${R.desc}`, 'story');
    ctx.announce(R.name, `${R.desc} Until the next flight.`, { small: true, kicker: 'A relic' });
    return;
  }
  const r = l.slice(6), n = Math.round(MAP.loot.caches[r] * (1 + nestDist(i) / 10));
  if (!ctx.res.has(r)) return;
  ctx.res.add(r, n);
  ctx.log(`Scouts find a cache in the new ground. (+${n} ${ctx.res.get(r).name.toLowerCase()})`, 'info');
}
/** What the colony's held variants and relics add up to. */
function variantMods(ctx: Context) {
  const s = S(ctx), each: Record<string, number> = {}, out: Record<string, number> = {};
  let living = 0, defence = 0;
  for (const t of s.tiles) {
    if (t.o !== 'you') continue;
    const v = variantOf(t); if (!v) continue;
    living += v.living ?? 0; defence += v.defence ?? 0;
    for (const k of Object.keys(v.each ?? {})) each[k] = Math.min(MAP.variantCap, (each[k] ?? 0) + 1);
  }
  for (const k of ['soil', 'stone', 'water', 'grass']) for (const v of MAP.variants[k]) for (const [m, per] of Object.entries(v.each ?? {})) out[m] = (out[m] ?? 0) + per * (each[m] ?? 0);
  for (const id of s.relics ?? []) for (const [m, n] of Object.entries(MAP.relics[id]?.mods ?? {})) out[m] = (out[m] ?? 0) + n;
  return { out, living, defence };
}
const springBeside = (ctx: Context, i: number) => { const [x, y] = xy(i); return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => { if (!inside(x + dx, y + dy)) return false; const n = S(ctx).tiles[idx(x + dx, y + dy)]; return n.o === 'you' && !!variantOf(n)?.spring; }); };

/** The nest and every outpost: claims reach out from these. */
let baseCache = { at: -1, tiles: null as Tile[] | null, list: [] as number[] };
const bases = (ctx: Context) => {
  // cached for a moment: claim checks run over every tile of the map
  const now = performance.now(), tiles = S(ctx).tiles;
  if (now - baseCache.at < 250 && baseCache.tiles === tiles) return baseCache.list;
  const out: number[] = []; tiles.forEach((t, i) => { if (t.o === 'you' && (t.core || t.outpost)) out.push(i); });
  for (const i of (ctx.state.castes?.bridges ?? []) as number[]) out.push(i); // a living bridge reaches like an outpost
  if (!out.length) out.push(idx(...MAP.nest));
  baseCache = { at: now, tiles, list: out };
  return out;
};
/** Forget the cached bases (an outpost was built or abandoned). */
const basesChanged = () => { baseCache.at = -1; };
/** Seed bank rework: I sows held bare soil with grass, II halves the seed cost, III claims an open tile next to our land. */
type Sow = 'grass' | 'claim';
function sowKind(ctx: Context, i: number | null): Sow | null {
  const L = reworkLevel(ctx, 'granary'), t = i == null ? null : S(ctx).tiles[i];
  if (!L || !t || t.w || t.core) return null;
  if (t.o === 'you') return t.t === 'soil' ? 'grass' : null;
  return L >= 3 && openNeighbour(ctx, i!) != null ? 'claim' : null;
}
const SOW: Record<Sow, { label: string; cost: () => Record<string, number>; desc: string }> = {
  grass: { label: 'Sow it with grass', cost: () => ({ seed: NEST.rw.meadowSeed }), desc: 'The seed bank sows this bare soil. It becomes grass for good, with grass yields.' },
  claim: { label: 'Sow it to claim it', cost: () => ({ seed: NEST.rw.claimSeed }), desc: 'The seed bank sows this open tile next to our land. What grows there smells of us: the tile becomes ours.' },
};
/** Steps (diagonals count as one) from tile i to the nearest nest or outpost. */
const homeDist = (ctx: Context, i: number) => { const [x, y] = xy(i); return Math.min(...bases(ctx).map((b) => { const [bx, by] = xy(b); return Math.max(Math.abs(x - bx), Math.abs(y - by)); })); };
const reachOf = (ctx: Context) => MAP.reach + ctx.mods.get('reach');
export const inReach = (ctx: Context, i: number) => homeDist(ctx, i) <= reachOf(ctx) || nearCamp(ctx, i, true);

// ---- outpost research ----
const cheb = (a: number, b: number) => { const [ax, ay] = xy(a), [bx, by] = xy(b); return Math.max(Math.abs(ax - bx), Math.abs(ay - by)); };
/** Outposts joined to the nest by a chain of outposts, each within reach of the one before (Linked trails). */
function linkedOutposts(ctx: Context) {
  const all = bases(ctx), nest = all.filter((i) => S(ctx).tiles[i].core);
  const linked = new Set<number>(nest), queue = [...nest];
  // Beacon chain (Signal Stones epic): every outpost counts as linked, however far apart
  if (ctx.mods.get('beaconChain') > 0) for (const b of all) linked.add(b);
  while (queue.length) { const a = queue.pop()!; for (const b of all) if (!linked.has(b) && cheb(a, b) <= reachOf(ctx)) { linked.add(b); queue.push(b); } }
  for (const n of nest) linked.delete(n);
  return linked;
}
/** How much more an outpost's own tile yields, from every outpost upgrade. */
function outpostMult(ctx: Context, i: number, linked: Set<number> | null) {
  let m = (1 + MAP.outpost.yieldBoost) * (ctx.flags.has('tech:waystations') ? MAP.waystations : 1);
  if (linked?.has(i)) m *= 1 + MAP.linked * linked.size;
  return m;
}
/** Held tiles next to an outpost (Foraging camps). */
const besideOutpost = (ctx: Context, i: number) => { const [x, y] = xy(i); for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { if ((dx || dy) && inside(x + dx, y + dy) && S(ctx).tiles[idx(x + dx, y + dy)].outpost && S(ctx).tiles[idx(x + dx, y + dy)].o === 'you') return true; } return false; };
/** Every held tile's yield multiplier, outposts and camps included. */
function tileMult(ctx: Context, i: number, linked: Set<number> | null) {
  const t = S(ctx).tiles[i];
  // Paved roads (Signal Stones): tiles near the nest yield a little more
  const road = (ctx.mods.get('roadYield') > 0 && cheb(i, idx(...MAP.nest)) <= 4 ? 1 + ctx.mods.get('roadYield') : 1) * (t.t === 'grass' && springBeside(ctx, i) ? 2 : 1);
  if (t.outpost) return outpostMult(ctx, i, linked) * road;
  return (ctx.flags.has('tech:foragingcamps') && besideOutpost(ctx, i) ? 1 + MAP.camps : 1) * road;
}
/** Lookouts: every few seconds each outpost clears the nearest fog around it, paid for in the chosen resource. */
function lookouts(ctx: Context, dt: number) {
  const s = S(ctx);
  if (s.lookout && !MAP.lookout.costs[s.lookout]) s.lookout = 'pheromone'; // saves from when food and seed could pay too
  const r = s.lookout;
  if (!ctx.flags.has('tech:lookouts') || !r || !MAP.lookout.costs[r]) return;
  s.lookCd = (s.lookCd ?? MAP.lookout.every) - dt;
  if (s.lookCd > 0) return;
  s.lookCd = MAP.lookout.every;
  const far = reachOf(ctx) + MAP.lookout.sight + ctx.mods.get('lookoutSight');
  for (const o of bases(ctx)) {
    if (!s.tiles[o].outpost) continue;
    let best = -1, bd = Infinity;
    s.tiles.forEach((t, i) => { if (t.seen) return; const d = cheb(o, i); if (d <= far && d < bd) { bd = d; best = i; } });
    if (best < 0) continue;
    if (!ctx.mods.get('freeLookouts') && !ctx.res.spend({ [r]: MAP.lookout.costs[r] })) return;
    const [x, y] = xy(best); reveal(ctx, x, y, 1);
  }
}

const adjacentToYou = (ctx: Context, i: number) => {
  const [x, y] = xy(i);
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => inside(x + dx, y + dy) && (S(ctx).tiles[idx(x + dx, y + dy)].o === 'you' || tilePost(ctx, 'bridge', idx(x + dx, y + dy)) === 'there'));
};
/** Next to land you hold yourself (a bridge has to start from your own bank). */
const besideYours = (ctx: Context, i: number) => { const [x, y] = xy(i); return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => inside(x + dx, y + dy) && S(ctx).tiles[idx(x + dx, y + dy)].o === 'you'); };
/** Where the weavers' tile posts can go: a bridge on a free stream tile by your land, a leaf nest on grass you hold. */
const postSpot = (ctx: Context, id: 'bridge' | 'nest', i: number | null) => {
  if (i == null) return false;
  const t = S(ctx).tiles[i];
  return id === 'bridge' ? t.seen && t.t === 'water' && t.o === null && besideYours(ctx, i) : t.t === 'grass' && t.o === 'you' && !t.core && !t.w && !t.sh;
};
const outposts = (ctx: Context) => S(ctx).tiles.filter((t) => t.o === 'you' && t.outpost).length;
/** Claims get dearer in a straight line with the land you hold, so the whole map is reachable in the end. */
const claimCost = (ctx: Context): Costs => {
  const extra = Math.max(0, owned(ctx).length + heldTerrain(ctx).length - MAP.startTiles);
  return Object.fromEntries(Object.entries(MAP.claimCost).map(([k, v]) => [k, Math.ceil(v * (1 + MAP.claimStep * extra) * Math.max(0.2, 1 + ctx.mods.get('claimCost')))]));
};
const outpostCost = (ctx: Context): Costs =>
  Object.fromEntries(Object.entries(MAP.outpost.cost).map(([k, v]) => [k, Math.ceil(v * (1 + MAP.outpost.step * outposts(ctx)) * Math.max(0.3, 1 + ctx.mods.get('outpostCost')))]));
const claimTime = (ctx: Context, i: number) => Math.round(MAP.claimTime + MAP.claimTimePerTile * homeDist(ctx, i));
/** Stream tiles open with Leaf rafts; patio slabs once soldiers can clear the pavement ants (Street fighting). */
const openGround = (ctx: Context, t: Tile) =>
  (t.sh && t.o !== 'you') || t.bst ? false : t.o === null ? t.t !== 'water' || ctx.flags.has('tech:rafts') || !!variantOf(t)?.ford : t.o === 'humans' && !t.core && ctx.flags.has('tech:pavement');
export const canClaim = (ctx: Context, i: number | null) => {
  if (i == null) return false;
  const t = S(ctx).tiles[i];
  // the Bivouac's camp claims anywhere in its reach; the Canopy's tree roads reach any grass tile in reach
  const loose = nearCamp(ctx, i, true) || (t.t === 'grass' && ctx.mods.get('treeRoads') > 0);
  return t.seen && openGround(ctx, t) && (adjacentToYou(ctx, i) || loose) && inReach(ctx, i);
};
/** Scouts a claiming party needs: more for tiles farther from the nest. */
const claimScouts = (ctx: Context, i: number) => MAP.claimParty + Math.floor(MAP.claimScoutsPerTile * homeDist(ctx, i));
const scoutsAll = (ctx: Context) => Math.floor((ctx.state.jobs?.assigned?.scout ?? 0) as number);
/** Scouts at home: not out on a winged sortie. */
const scouts = (ctx: Context) => scoutsAll(ctx) - (S(ctx).world?.sortie?.ants ?? 0);
const scoutsFree = (ctx: Context) => scouts(ctx) - (S(ctx).claiming?.ants ?? 0) - (S(ctx).survey?.ants ?? 0);

// ---- scouting for an outpost ----
/** Held tiles an outpost could stand on, best first: how much new land an outpost there brings within reach
 *  (ground already seen counts double: the colony knows what it is getting). */
function outpostSpots(ctx: Context) {
  const s = S(ctx), R = reachOf(ctx);
  const spots: { i: number; n: number; kinds: Record<string, number>; fog: number }[] = [];
  s.tiles.forEach((t, i) => {
    if (t.o !== 'you' || t.core || t.outpost || t.sh || t.w || crowded(ctx, i)) return;
    const [x, y] = xy(i), kinds: Record<string, number> = {};
    let n = 0, fog = 0;
    for (let dy = -R; dy <= R; dy++) for (let dx = -R; dx <= R; dx++) {
      if (!inside(x + dx, y + dy)) continue;
      const j = idx(x + dx, y + dy), u = s.tiles[j];
      if (u.o === 'you' || inReach(ctx, j)) continue;
      n++;
      if (!u.seen) fog++; else kinds[u.t] = (kinds[u.t] ?? 0) + 1;
    }
    if (n) spots.push({ i, n, kinds, fog });
  });
  const score = (p: { n: number; fog: number }) => 2 * (p.n - p.fog) + p.fog;
  return spots.sort((a, b) => score(b) - score(a));
}
/** Too close to the nest or another outpost for an outpost of its own (MAP.outpost.spacing). */
const crowded = (ctx: Context, i: number) => {
  const [x, y] = xy(i);
  return S(ctx).tiles.some((t, j) => j !== i && t.o === 'you' && (t.core || t.outpost) && Math.max(Math.abs(xy(j)[0] - x), Math.abs(xy(j)[1] - y)) < MAP.outpost.spacing);
};
const flagValid = (ctx: Context, i: number | null | undefined) => { const t = i == null ? null : S(ctx).tiles[i]; return !!t && t.o === 'you' && !t.outpost && !t.core && !crowded(ctx, i!); };
const canSurvey = (ctx: Context) => !S(ctx).survey && scoutsFree(ctx) >= MAP.survey.scouts && owned(ctx).some((t) => !t.core && !t.outpost);
function finishSurvey(ctx: Context) {
  const s = S(ctx);
  s.survey = null;
  // cycle through the best few spots: each new party picks one not shown yet
  const top = outpostSpots(ctx).slice(0, MAP.survey.picks);
  if (!top.length) { ctx.log(`The scouts come home. No held tile is both ${MAP.outpost.spacing} tiles from the nest and every outpost and able to reach new ground. Claim farther out first.`, 'warn'); return; }
  let tried = (s.flagTried ?? []).filter((i) => top.some((p) => p.i === i));
  let pick = top.find((p) => p.i !== s.flag && !tried.includes(p.i));
  if (!pick) { tried = []; pick = top.find((p) => p.i !== s.flag) ?? top[0]; }
  s.flagTried = [...tried, pick.i];
  s.flag = pick.i;
  const parts = Object.entries(pick.kinds).sort((a, b) => b[1] - a[1]).map(([k, n]) => `${n} ${TERRAIN_NAME[k as Terrain].toLowerCase()}`);
  if (pick.fog) parts.push(`${pick.fog} unexplored`);
  s.flagWhy = `Scouts' pick for an outpost.\nFrom here, claims would reach ${pick.n} new tiles: ${parts.join(', ')}.`;
  const [x, y] = xy(pick.i);
  ctx.log(`The scouts plant a flag on the ${TERRAIN_NAME[s.tiles[pick.i].t].toLowerCase()} at ${x},${y}. A good place for an outpost.`, 'info');
}
const canSend = (ctx: Context, i: number | null) => !S(ctx).claiming && i !== null && scouts(ctx) >= claimScouts(ctx, i);
function sendClaim(ctx: Context, i: number) {
  S(ctx).claiming = { i, elapsed: 0, duration: claimTime(ctx, i), ants: claimScouts(ctx, i) };
}
function finishClaim(ctx: Context) {
  const s = S(ctx), c = s.claiming!;
  s.claiming = null;
  ctx.ping('map');
  if (c.cell != null) {
    if (!canClaimAt(ctx, c.cell, c.i)) { ctx.log('The claiming party comes home. That ground is held now, or out of reach.', 'warn'); return; }
    takeTile(ctx, c.cell, c.i); s.claims += 1;
    ctx.log(`Beyond the garden, the party marks a ${TERRAIN_NAME[terrainAt(s.seed, c.cell)[c.i]].toLowerCase()} tile as ours.`, 'info');
    return;
  }
  const t = s.tiles[c.i];
  if (!canClaim(ctx, c.i)) { ctx.log('The claiming party comes home. Someone else holds that ground now.', 'warn'); return; }
  t.o = 'you'; s.claims += 1;
  const [x, y] = xy(c.i); reveal(ctx, x, y, 1);
  if (!s.auto) ctx.log(`The party marks a ${TERRAIN_NAME[t.t].toLowerCase()} tile as ours and comes home.`, 'info');
}
/** Expand on its own: send a party to the claimable tile nearest the nest, when workers and food allow. */
function autoExpand(ctx: Context) {
  const s = S(ctx);
  if (S(ctx).claiming || !ctx.res.canAfford(claimCost(ctx))) return;
  let best = -1, dist = Infinity;
  s.tiles.forEach((_, i) => { if (!canClaim(ctx, i) || !canSend(ctx, i)) return; const d = homeDist(ctx, i); if (d < dist) { dist = d; best = i; } });
  if (best < 0 || !ctx.res.spend(claimCost(ctx))) return;
  sendClaim(ctx, best);
}
const owned = (ctx: Context) => S(ctx).tiles.filter((t) => t.o === 'you');

export const map: GameSystem = {
  id: 'map',

  init(ctx) {
    const seed = Math.floor(Math.random() * 1e9);
    ctx.state.map = { seed, tiles: generate(seed), selected: null, claims: 0, v2: true } satisfies MapState;
    ctx.res.define({ id: 'captmark', name: "Captain's marks", order: 53, integer: true, stepped: true, group: 'Marks' });
    ctx.bus.on('loaded', () => {
      const s = S(ctx);
      if (!s.tiles?.length) s.tiles = generate(s.seed);
      migrateGarden(ctx);
      // older saves: "outposts" were staffed claims. Outposts are buildings now, so those tiles are plain territory.
      if (!s.v2) { s.tiles.forEach((t) => { t.outpost = false; }); s.v2 = true; }
    });
    ctx.bus.on('expedition:return', ({ tile }: { tile: [number, number] }) => {
      const [nx, ny] = MAP.nest;
      // reveal the destination and a corridor toward it
      const tx = nx + tile[0], ty = ny + tile[1];
      const steps = Math.max(Math.abs(tile[0]), Math.abs(tile[1]));
      for (let i = 0; i <= steps; i++) reveal(ctx, Math.round(nx + (tile[0] * i) / steps), Math.round(ny + (tile[1] * i) / steps), 1);
      reveal(ctx, tx, ty, 2);
      // keep pushing the fog back a little further each trip
      const fx = tx + Math.round(Math.random() * 6 - 1), fy = ty + Math.round(Math.random() * 6 - 3);
      if (inside(fx, fy)) reveal(ctx, fx, fy, 1);
    });
    ctx.bus.on('map:capture', ({ x, y }: { x: number; y: number }) => {
      const t = S(ctx).tiles[idx(x, y)];
      t.o = 'you'; t.seen = true; t.outpost = false;
      reveal(ctx, x, y, 1);
    });
  },

  isUnlocked: (ctx) => ctx.flags.has('tech:cartography'),

  // the map is never lost: a new colony keeps every tile you owned and everything you saw,
  // but outposts are left behind and must be built again
  keep(ctx) {
    const s = S(ctx);
    const tiles = s.tiles.map((t) => ({ ...t, outpost: false, w: undefined, dm: undefined }));
    scatterRelics({ ...s, tiles });
    const bs = keepBeasts({ ...s, tiles });
    return { ...s, ...bs, relics: [], selected: null, ups: {}, claiming: null, survey: null, flag: null, flagTried: [], world: s.world ? { ...s.world, sortie: null } : undefined };
  },

  tick(ctx, dt) {
    const mine = owned(ctx);
    const s = S(ctx);
    placeStrongholds(s);
    placeBeasts(ctx);
    for (const b of tickBeasts(ctx, dt)) if (cover(b.i).some((j) => s.tiles[j].seen)) ctx.log(`The ${kindOf(b).name.replace(/^The /, '').toLowerCase()} has moved on.`, 'info');
    { const tm = trophyMods(ctx); for (const k of ['raidSize', 'expSpeed', 'expLoot', 'soldierPower', 'defence', 'outpostCost', 'claimCost', 'majorAtk']) ctx.mods.set(k, 'beasts', tm[k] ?? 0); }
    { const held = (s.beasts ?? []).filter((b) => b.dead && s.tiles[b.i].o === 'you').length; if (held && ctx.res.has('chitin')) ctx.res.add('chitin', held * BK.carcass * dt); }
    if (!s.varV) rollVariants(s);
    // expedition parties map the ground they walk through (Nate, Dec 11): the fog lifts one tile around the head of the column
    for (const e of partiesOf(ctx)) if (e.out) { const [x, y] = partyAt(e, e.q); reveal(ctx, Math.floor(x), Math.floor(y), 1); }
    if (!s.lootV) placeLoot(s);
    s.tiles.forEach((t, i) => { if (t.l && t.o === 'you') collect(ctx, i); });
    const vm = variantMods(ctx);
    for (const k of ['brickRate', 'soldierPower', 'expSpeed', 'expLoot', 'raidSize', 'claimCost', 'outpostCost', 'reach', 'lookoutSight']) ctx.mods.set(k, 'land', vm.out[k] ?? 0);
    if (!ctx.flags.has('stronghold:held') && mine.some((t) => t.sh)) ctx.flags.add('stronghold:held');
    delete ctx.busy.outposts;
    delete ctx.busy.claiming;
    ctx.busy['job:scout'] = (s.claiming?.ants ?? 0) + (s.survey?.ants ?? 0) + (s.world?.sortie?.ants ?? 0); // scouts out claiming or flying don't make pheromone
    const U = WORLD.skyUps;
    ctx.mods.set('sortieSpeed', 'captmarks', U.tailwind.per * skyL(ctx, 'tailwind'));
    ctx.mods.set('sortieLoot', 'captmarks', U.keen.per * skyL(ctx, 'keen'));
    ctx.mods.set('sortieRisk', 'captmarks', U.flock.per * skyL(ctx, 'flock'));
    tickWorld(ctx, dt);
    // scouts out to claim see the ground around them as they go (Nate, Nov 18)
    if (s.claiming && s.claiming.cell == null) { const [nx, ny] = MAP.nest, [tx, ty] = xy(s.claiming.i), f = Math.min(1, s.claiming.elapsed / (s.claiming.duration || 1)); reveal(ctx, Math.round(nx + (tx - nx) * f), Math.round(ny + (ty - ny) * f), 1); }
    if (s.claiming && (s.claiming.elapsed += dt) >= s.claiming.duration) finishClaim(ctx);
    if (s.survey && (s.survey.elapsed += dt) >= s.survey.duration) finishSurvey(ctx);
    if (s.flag != null && !flagValid(ctx, s.flag)) s.flag = null; // built on, or lost
    if (s.auto && ctx.flags.has('tech:frontier')) {
      s.autoCd = (s.autoCd ?? 0) - dt;
      if (s.autoCd <= 0) { s.autoCd = MAP.expandEvery; autoExpand(ctx); }
    }
    // territory pays only once the colony has mapped it; an outpost triples its tile
    const O = MAP.outpost, n = outposts(ctx);
    if (ctx.flags.has('tech:cartography')) {
      const linked = ctx.flags.has('tech:linkedtrails') || ctx.mods.get('beaconChain') > 0 ? linkedOutposts(ctx) : null, works = ctx.flags.has('tech:terrainworks');
      s.tiles.forEach((t, i) => {
        if (t.o !== 'you' || t.w) return; // a wonder's tile gives no yield while it stands
        const m = yieldMult(ctx) * tileMult(ctx, i, linked);
        ctx.res.source = 'Claimed land';
        for (const [rid, per] of Object.entries(tileYield(t))) if (ctx.res.has(rid)) ctx.res.add(rid, per * m * dt);
        ctx.res.source = 'Outposts';
        if (works && t.outpost) for (const [rid, per] of Object.entries(MAP.works[t.t] ?? {})) if (ctx.res.has(rid)) ctx.res.add(rid, per * m * dt);
      });
      ctx.res.source = 'Map';
      lookouts(ctx, dt);
    }
    // land beyond the garden yields by terrain too
    const far = heldTerrain(ctx);
    ctx.res.source = 'Claimed land';
    for (const t of far) for (const [rid, per] of Object.entries(MAP.yield[t] ?? {})) if (ctx.res.has(rid)) ctx.res.add(rid, per * yieldMult(ctx) * dt);
    ctx.mods.set('defence', 'map', mine.filter((t) => t.t === 'stone').length * MAP.stoneDefence + n * O.defence + vm.defence + (vm.out.defence ?? 0));
    ctx.res.setCapBonus('ant', 'outposts', n * O.living + vm.living);
    ctx.mods.set('tiles', 'map', mine.length + far.length);
  },

  panel: (() => {
    let autoBox: HTMLInputElement, autoWrap: HTMLElement;
    let abandonWrap: HTMLElement, flagWrap: HTMLElement, campWarWrap: HTMLElement, campWar: ActionButton, lookBox: HTMLElement, lookCheck: HTMLInputElement, postWrap: HTMLElement;
    const postBtns = {} as Record<'bridge' | 'nest' | 'fort', HTMLButtonElement>;
    let shArt: HTMLCanvasElement, bArt: HTMLCanvasElement;
    let cam: Camera, ccam: Camera, lastLooking = -1;
    let campWrap: HTMLElement, campBtn: ActionButton;
    let info: HTMLElement, hover: HTMLElement, claim: ActionButton, build: ActionButton, claimWrap: HTMLElement, buildWrap: HTMLElement, summary: HTMLElement, plant: ActionButton, plantWrap: HTMLElement;
    let survey: ActionButton, surveyText: HTMLElement, surveyLine: HTMLElement, pointer = { x: 0, y: 0 };
    const surveyBar = progressBar();
    let ups: ReturnType<typeof upgradeList>, upsHead: HTMLElement, skyUps: ReturnType<typeof upgradeList>, skyHead: HTMLElement;
    let hoverI: number | null = null;
    const bar = progressBar();
    let claimLine: HTMLElement, claimText: HTMLElement;
    // the world view (Age of Wings): a Garden/World toggle, the zoomed-out grid, and one foreign cell close up
    type View = 'garden' | 'world' | 'cell';
    let view: View = 'garden', zoomAt = 0, zoomLen = 700, firstZoom = true;
    let toggle: HTMLElement, gBtn: HTMLButtonElement, wBtn: HTMLButtonElement, gardenBox: HTMLElement, worldBox: HTMLElement, cellBox: HTMLElement;
    let wcv: HTMLCanvasElement, wHover: HTMLElement, wSummary: HTMLElement, wInfo: HTMLElement, cInfo: HTMLElement, cTitle: HTMLElement, lmHead: HTMLElement, lmList: HTMLElement;
    let sortie: ActionButton, sortieWrap: HTMLElement, lookWrap: HTMLElement, sortieLine: HTMLElement, sortieText: HTMLElement;
    let wHoverC: number | null = null, wSel: number | null = null, looking = HOME;
    let cHover: number | null = null, cSel: number | null = null, cHoverLine: HTMLElement, cTile: HTMLElement, fClaim: ActionButton, fAssault: ActionButton, fClaimWrap: HTMLElement, fAssaultWrap: HTMLElement, aLine: HTMLElement, aText: HTMLElement;
    const abar = progressBar();
    const sbar = progressBar();
    const winter = (ctx: Context) => ctx.mods.get('winter') > 0 && ctx.mods.get('winterTrails') <= 0;
    const canFly = (ctx: Context, c: number | null) => c != null && frontier(W(ctx), c) && !W(ctx).sortie && !winter(ctx) && scoutsFree(ctx) >= sortieAnts(c);
    const windText = { down: 'with the wind', up: 'into the wind', cross: 'across the wind' };
    const P = {
      title: 'Map',
      group: 'World',
      mount(root: HTMLElement, ctx: Context) {
        cam = makeCamera({ cols: MAP.cols, rows: MAP.rows, zooms: MAP.zooms, zoom: MAP.zoom, T: 8, label: 'Map of the garden', onPick: (i) => { S(ctx).selected = i; } });
        cam.centre(...MAP.nest);
        cam.paintMini = (c) => { paintMini(c, S(ctx)); const m = marchOf(ctx); if (m != null) { const [x, y] = marchAt(m); c.fillStyle = PAL.rival; c.fillRect(Math.floor(x) - 1, Math.floor(y) - 1, 3, 3); } c.fillStyle = PAL.you; for (const e of partiesOf(ctx)) { const [x, y] = partyAt(e, e.q); c.fillRect(Math.floor(x) - 1, Math.floor(y) - 1, 3, 3); } c.fillStyle = SCOUT; for (const sc of scoutsOf(ctx)) { const [x, y] = sc.pts[0] ?? MAP.nest; c.fillRect(Math.floor(x), Math.floor(y), 2, 2); } };
        const homeBtn = el('button.ghost', { type: 'button' }, 'Focus on nest');
        homeBtn.addEventListener('click', () => cam.centre(...MAP.nest));
        hover = el('p.muted.mono');
        info = el('div.ledger');
        summary = el('p.muted');
        claimText = el('span');
        claimLine = el('div.caption', { hidden: true }, claimText, bar.root);
        claim = actionButton({
          ctx, label: 'Send scouts to claim', costs: () => claimCost(ctx),
          desc: `Scouts go out, mark the tile as ours, and come home. Farther tiles need more scouts and take longer. Scouts make no pheromone while away.`,
          enabled: (c) => canClaim(c, S(c).selected) && canSend(c, S(c).selected),
          onBuy: (c) => sendClaim(c, S(c).selected!),
        });
        survey = actionButton({
          ctx, label: 'Scout for an outpost', costs: () => MAP.survey.cost,
          desc: `${MAP.survey.scouts} scouts look for a good place for an outpost and plant a flag there. Outposts can only be built on the flag. Send again for another spot.`,
          enabled: (c) => canSurvey(c),
          onBuy: (c) => { S(c).survey = { elapsed: 0, duration: MAP.survey.time, ants: MAP.survey.scouts }; },
        });
        surveyText = el('span');
        surveyLine = el('div.caption', { hidden: true }, surveyText, surveyBar.root);
        cam.root.addEventListener('pointermove', (e) => { pointer = { x: e.clientX, y: e.clientY }; });
        build = actionButton({
          ctx, label: 'Build an outpost', costs: () => outpostCost(ctx),
          desc: `+${MAP.outpost.living} living space, +${MAP.outpost.defence} nest defence, tile yields x3`,
          enabled: (c) => { const i = S(c).selected; const t = i == null ? null : S(c).tiles[i]; return !!t && i === S(c).flag && t.o === 'you' && !t.core && !t.outpost && !t.sh && !crowded(c, i!); },
          onBuy: (c) => { const t = S(c).tiles[S(c).selected!]; t.outpost = true; basesChanged(); c.log(`An outpost rises on the ${TERRAIN_NAME[t.t].toLowerCase()}.`, 'info'); },
        });
        const abandon = el('button.ghost', { type: 'button', title: 'Pull the workers back. You lose the outpost and what it gives, and its reach for new claims. The land stays yours.' }, 'Abandon outpost') as HTMLButtonElement;
        abandon.addEventListener('click', () => {
          const i = S(ctx).selected, t = i == null ? null : S(ctx).tiles[i];
          if (!t || !t.outpost) return;
          if (abandon.dataset.armed) { delete abandon.dataset.armed; abandon.textContent = 'Abandon outpost'; t.outpost = false; basesChanged(); ctx.log(`The outpost on the ${TERRAIN_NAME[t.t].toLowerCase()} is abandoned. The land stays ours.`, 'info'); return; }
          abandon.dataset.armed = '1'; abandon.textContent = 'Click again to abandon';
          setTimeout(() => { delete abandon.dataset.armed; abandon.textContent = 'Abandon outpost'; }, 3000);
        });
abandonWrap = el('div.row', {}, abandon);
        const flagBtn = el('button.ghost', { type: 'button', title: 'Mark this tile for an outpost yourself. It replaces any flag already planted.' }, 'Plant a flag') as HTMLButtonElement;
        flagBtn.addEventListener('click', () => { const i = S(ctx).selected; if (i == null || !flagValid(ctx, i)) return; S(ctx).flag = i; S(ctx).flagWhy = 'Your flag.\nPlanted here for an outpost.'; });
        flagWrap = el('div.row', {}, flagBtn);
        campWar = actionButton({
          ctx, label: () => (S(ctx).selected != null && beastAt(ctx, S(ctx).selected!) ? 'March on the beast' : 'Launch campaign'), desc: 'All soldiers march on this tile. Win and it is ours. A great beast takes several assaults.',
          enabled: (c) => canCampaign(c, S(c).selected), onBuy: (c) => launchCampaign(c, S(c).selected!),
        });
        campWarWrap = el('div.row', {}, campWar.root);
        for (const id of ['bridge', 'nest', 'fort'] as const) {
          const b = el('button.action', { type: 'button', title: id === 'bridge'
            ? 'Two weavers link legs and hold a bridge here. Scouts and soldiers can cross it, and claims reach out from it like from an outpost. Let go at any time and the weavers walk home.'
            : id === 'nest' ? 'Three weavers pull the grass together and hold a leaf nest here: living space that adds no mould. Let go at any time and the weavers walk home.'
            : 'Two majors man this stronghold. Its rule works only while they stand here. Call them home at any time.' }) as HTMLButtonElement;
          b.addEventListener('click', () => {
            const i = S(ctx).selected; if (i == null) return;
            if (tilePost(ctx, id, i)) recallFrom(ctx, id, i); else if (id === 'fort' ? !!S(ctx).tiles[i].sh && S(ctx).tiles[i].o === 'you' : postSpot(ctx, id, i)) sendToPost(ctx, id, i);
            basesChanged();
          });
          postBtns[id] = b;
        }
        shArt = el('canvas.sh-art', { width: 8, height: 8, hidden: true }) as HTMLCanvasElement;
        bArt = el('canvas.sh-art', { width: 16, height: 16, hidden: true }) as HTMLCanvasElement;
        postWrap = el('div.row', {}, postBtns.bridge, postBtns.nest, postBtns.fort);
        campBtn = actionButton({
          ctx, label: () => (campWait(ctx) > 0 ? `Pitch the camp here (${Math.ceil(campWait(ctx) / ctx.speed)}s)` : 'Pitch the camp here'),
          desc: () => `The Bivouac's camp moves to this tile. Campaigns can march on enemy tiles within ${campReach(ctx)} tiles of it.`,
          enabled: (c) => canPitch(c, S(c).selected), onBuy: (c) => { pitchCamp(c, S(c).selected!); basesChanged(); },
        });
        campWrap = el('div.row', { hidden: true }, campBtn.root);
        lookCheck = el('input', { type: 'checkbox', id: 'map-look' }) as HTMLInputElement;
        lookCheck.addEventListener('change', () => { S(ctx).lookout = lookCheck.checked ? 'pheromone' : null; });
        lookBox = el('label', { for: 'map-look', style: 'white-space: nowrap', hidden: true }, lookCheck, ' Lookouts');
        buildWrap = el('div.row', {}, build.root);
        // Seed bank (a chamber rework): sow a held bare-soil tile and it turns to grass
        const kind = () => sowKind(ctx, S(ctx).selected) ?? 'grass';
        plant = actionButton({
          ctx, label: () => SOW[kind()].label, costs: () => Object.fromEntries(Object.entries(SOW[kind()].cost()).map(([r, n]) => [r, Math.ceil(n * NEST.rw.sowCostBy[reworkLevel(ctx, 'granary')])])),
          desc: () => SOW[kind()].desc,
          enabled: (c) => sowKind(c, S(c).selected) != null,
          onBuy: (c) => {
            const k = sowKind(c, S(c).selected), t = S(c).tiles[S(c).selected!];
            if (k === 'grass') { t.t = 'grass'; t.v = 0; c.log('Seeds from the seed bank take root. The bare soil turns green.', 'info'); }
            else if (k === 'claim') { t.o = 'you'; c.log('The seed bank sows the ground past the border. It smells of us now: the tile is ours.', 'info'); }
            basesChanged();
          },
        });
        plantWrap = el('div.row', {}, plant.root);
        autoBox = el('input', { type: 'checkbox', id: 'map-auto' }) as HTMLInputElement;
        autoBox.addEventListener('change', () => { S(ctx).auto = autoBox.checked; });
        autoWrap = el('label', { for: 'map-auto', style: 'white-space: nowrap', title: 'Send a party to claim the tile nearest the nest whenever no party is out and there are scouts and food for it.' }, autoBox, ' Expand on its own');
        claimWrap = el('div.row', {}, claim.root);
        upsHead = el('h3', {}, 'Outposts');
        ups = upgradeList(ctx, () => (S(ctx).ups ??= {}), UPS);
        skyHead = el('h3', {}, "Captain's marks");
        skyUps = upgradeList(ctx, () => (S(ctx).skyUps ??= {}), SKY_UPS);
        gardenBox = el('div.mapview', {},
          el('p.flavor', {}, 'The garden, as far as your scouts have seen.'),
          cam.root,
          el('div.mapkeysrow', {}, el('p.controls.mapkeys', {}, 'Drag or use the arrow keys to look around. Click a tile to inspect it, or the small map to jump.'), homeBtn),
          el('div.row.mapact', {}, claimWrap, flagWrap, campWarWrap, hover, el('span.grow'), survey.root, buildWrap),
          summary, claimLine, surveyLine, el('div.row', {}, autoWrap, lookBox),
          el('h3', {}, 'Selected tile'), shArt, bArt, info, plantWrap, abandonWrap, postWrap, campWrap,
          upsHead, ups.root,
        );
        // ---- the world ----
        gBtn = el('button.tab', { type: 'button' }, 'Garden') as HTMLButtonElement;
        wBtn = el('button.tab', { type: 'button' }, 'World') as HTMLButtonElement;
        gBtn.addEventListener('click', () => { view = 'garden'; });
        wBtn.addEventListener('click', () => {
          if (view === 'world') return;
          if (view === 'garden') { zoomAt = performance.now(); zoomLen = firstZoom ? 2400 : 700; firstZoom = false; }
          view = 'world';
        });
        toggle = el('div.tabs.maptoggle', {}, gBtn, wBtn);
        const N = WORLD.size;
        wcv = el('canvas.map.world', { width: WIDTH * MAP.cols * 2, height: N * MAP.rows * 2, 'aria-label': 'Map of the world' }) as HTMLCanvasElement;
        const wpick = (e: MouseEvent) => {
          const r = wcv.getBoundingClientRect();
          const x = Math.floor(((e.clientX - r.left) / r.width) * WIDTH), y = Math.floor(((e.clientY - r.top) / r.height) * N);
          return gridCell(x, y);
        };
        wcv.addEventListener('mousemove', (e) => { wHoverC = wpick(e); });
        wcv.addEventListener('mouseleave', () => { wHoverC = null; });
        wcv.addEventListener('click', (e) => { wSel = wpick(e); });
        wcv.addEventListener('dblclick', (e) => { const c = wpick(e); if (c === HOME) view = 'garden'; else if (c != null && (isTown(c) ? shoreSeen(ctx) : isSeen(W(ctx), c))) { looking = c; cSel = null; view = 'cell'; } });
        wHover = el('p.muted.mono'); wSummary = el('p.muted'); wInfo = el('div.ledger');
        sortieText = el('span');
        sortieLine = el('div.caption', { hidden: true }, sortieText, sbar.root);
        sortie = actionButton({
          ctx, label: 'Send a winged sortie', costs: () => (wSel == null ? {} : sortieCost(wSel)),
          desc: 'Winged scouts fly out over the cell, look, and come home with what they find. Farther cells need more scouts. Flying into the wind is slower, and birds hunt the slow.',
          enabled: (c) => canFly(c, wSel),
          onBuy: (c) => sendSortie(c, wSel!),
        });
        sortieWrap = el('div.row', {}, sortie.root);
        const look = el('button.action', { type: 'button' }, el('span.label', {}, 'Look closer'));
        look.addEventListener('click', () => { if (wSel === HOME) view = 'garden'; else if (wSel != null) { looking = wSel; cSel = null; view = 'cell'; } });
        lookWrap = el('div.row', {}, look);
        lmHead = el('h3', {}, 'Landmarks'); lmList = el('div.ledger');
        worldBox = el('div.mapview', {},
          el('p.flavor', {}, 'From the air the garden is a single patch of a much larger world.'),
          el('p.controls', {}, 'Click a cell to inspect it. Double-click to look closer.'),
          wcv, wHover, wSummary, sortieLine,
          el('h3', {}, 'Selected cell'), wInfo, sortieWrap, lookWrap, skyHead, skyUps.root, lmHead, lmList,
        );
        ccam = makeCamera({ cols: MAP.cols, rows: MAP.rows, zooms: MAP.zooms, zoom: MAP.zoom, T: 8, label: 'A cell of the world, close up', onPick: (i) => { cSel = i; } });
        const back = el('button.action', { type: 'button' }, el('span.label', {}, 'Back to the world'));
        back.addEventListener('click', () => { view = 'world'; });
        cTitle = el('p.flavor'); cInfo = el('div.ledger');
        cHoverLine = el('p.muted.mono'); cTile = el('div.ledger');
        aText = el('span'); aLine = el('div.caption', { hidden: true }, aText, abar.root);
        fClaim = actionButton({
          ctx, label: 'Send scouts to claim', costs: () => claimCost(ctx),
          desc: `${WORLD.claim.scouts} scouts go out from the border nests, mark the tile as ours, and come home.`,
          enabled: (c) => cSel != null && canClaimAt(c, looking, cSel) && !S(c).claiming && scoutsFree(c) >= WORLD.claim.scouts,
          onBuy: (c) => { S(c).claiming = { i: cSel!, cell: looking, elapsed: 0, duration: WORLD.claim.time, ants: WORLD.claim.scouts }; },
        });
        fAssault = actionButton({
          ctx, label: 'March on this tile', desc: 'All soldiers march on the tile. Win and it is ours, with loot and war honours. Take their core and the colony falls.',
          enabled: (c) => cSel != null && canAssault(c, looking, cSel) && !W(c).assault && assaultArmy(c) >= 3,
          onBuy: (c) => sendAssault(c, looking, cSel!),
        });
        fClaimWrap = el('div.row', {}, fClaim.root); fAssaultWrap = el('div.row', {}, fAssault.root);
        cellBox = el('div.mapview', {}, cTitle, ccam.root, cHoverLine, aLine, cInfo, el('h3', {}, 'Selected tile'), cTile, fClaimWrap, fAssaultWrap, el('div.row', {}, back));
        root.append(toggle, gardenBox, worldBox, cellBox);
      },
      update(_root: HTMLElement, ctx: Context) {
        const s = S(ctx);
        const sky = skyOpen(ctx);
        if (!sky) view = 'garden';
        toggle.hidden = !sky;
        gBtn.classList.toggle('on', view === 'garden'); wBtn.classList.toggle('on', view !== 'garden');
        gardenBox.hidden = view !== 'garden'; worldBox.hidden = view !== 'world'; cellBox.hidden = view !== 'cell';
        if (view === 'world') { P.world(ctx); skyHead.hidden = !skyUps.update(ctx) || !ctx.res.get('captmark').seen; skyUps.root.hidden = skyHead.hidden; }
        if (view === 'cell') P.cell(ctx);
        if (view !== 'garden') return;
        hoverI = cam.hover;
        drawMap(cam.source, s, (i) => inReach(ctx, i), [ctx.mods.get('firesTier'), ctx.mods.get('watchTier'), ctx.mods.get('roadsTier')], { bridges: ctx.state.castes?.bridges ?? [], nests: ctx.state.castes?.nests ?? [], forts: ctx.state.castes?.forts ?? [], camp: campAt(ctx), home: homeArt(ctx), march: marchOf(ctx), marchKind: (ctx.state.war as { next?: { kind: string } } | undefined)?.next?.kind, parties: partiesOf(ctx), scouts: scoutsOf(ctx) });
        autoWrap.hidden = !ctx.flags.has('tech:frontier');
        lookBox.hidden = !ctx.flags.has('tech:lookouts');
        if (!lookBox.hidden) {
          lookCheck.checked = !!s.lookout;
          lookBox.dataset.tip = `Each outpost clears one fog tile every ${MAP.lookout.every}s, up to ${reachOf(ctx) + MAP.lookout.sight + ctx.mods.get('lookoutSight')} tiles out. Each tile costs ${MAP.lookout.costs.pheromone} pheromone.`;
        }
        autoBox.checked = !!s.auto;
        const describe = (i: number | null) => {
          if (i == null) return '';
          const [x, y] = xy(i); const t = s.tiles[i];
          const bb = t.seen ? beastAt(ctx, i) : undefined;
          if (bb) return `${x},${y}  ${kindOf(bb).name}, a great beast`;
          return t.seen ? `${x},${y}  ${t.sh ? WAR.strongholds.kinds[t.sh].name : tileName(t)}, ${t.sh && t.o !== 'you' ? 'a stronghold' : OWNER_NAME[String(t.o)]}${t.core ? ' (home)' : ''}` : `${x},${y}  Unexplored`;
        };
        hover.textContent = describe(hoverI) || 'Hover a tile.';
        // the scouts' flag: a little pennant on the tile, its reasons in a tooltip when hovered
        if (s.flag != null) {
          const [fx, fy] = xy(s.flag), c2 = cam.source.getContext('2d')!;
          c2.fillStyle = PAL.bone; c2.fillRect(fx * 8 + 2, fy * 8 + 1, 1, 6);
          c2.fillStyle = Math.floor(performance.now() / 600) % 2 ? '#f2c14e' : '#e0a83a'; c2.fillRect(fx * 8 + 3, fy * 8 + 1, 3, 2); c2.fillRect(fx * 8 + 3, fy * 8 + 3, 2, 1);
        }
        pointTip(cam.root, columnTip(ctx, hoverI) ?? (hoverI != null && hoverI === s.flag ? s.flagWhy ?? null : null), pointer.x, pointer.y);
        survey.root.hidden = !ctx.flags.has('tech:cartography');
        survey.update(ctx);
        surveyLine.hidden = !s.survey;
        if (s.survey) { surveyText.textContent = `${s.survey.ants} scouts looking for an outpost spot. ${Math.ceil((s.survey.duration - s.survey.elapsed) / ctx.speed)}s left.`; surveyBar.set(s.survey.elapsed / s.survey.duration); }
        upsHead.hidden = !ups.update(ctx);
        const mine = owned(ctx);
        const income: Record<string, number> = {};
        { const linked = ctx.flags.has('tech:linkedtrails') ? linkedOutposts(ctx) : null;
          s.tiles.forEach((t, i) => {
            if (t.o !== 'you') return;
            const m = yieldMult(ctx) * tileMult(ctx, i, linked);
            for (const [r, v] of Object.entries(tileYield(t))) income[r] = (income[r] ?? 0) + v * m;
            if (t.outpost && ctx.flags.has('tech:terrainworks')) for (const [r, v] of Object.entries(MAP.works[t.t] ?? {})) if (ctx.res.has(r)) income[r] = (income[r] ?? 0) + v * m;
          }); }
        const c = s.claiming;
        summary.textContent = `You hold ${mine.length} tiles` + (outposts(ctx) ? `, with ${outposts(ctx)} outpost${outposts(ctx) > 1 ? 's' : ''}` : '') + '. ' +
          (Object.keys(income).length ? 'Territory gives ' + Object.entries(income).map(([r, v]) => `+${fmt(v)} ${ctx.res.get(r).name.toLowerCase()}/s`).join(', ') + '.' : '');
        claimLine.hidden = !c;
        if (c) { claimText.textContent = `${c.ants} scouts claiming ${c.cell != null ? 'beyond the garden' : xy(c.i).join(',')}. ${Math.ceil((c.duration - c.elapsed) / ctx.speed)}s left.`; bar.set(c.elapsed / c.duration); }
        const i = s.selected;
        if (i == null) { info.replaceChildren(el('span.muted', {}, 'No tile selected.')); claimWrap.hidden = true; buildWrap.hidden = true; plantWrap.hidden = true; abandonWrap.hidden = true; postBtns.bridge.hidden = postBtns.nest.hidden = postBtns.fort.hidden = true; shArt.hidden = true; bArt.hidden = true; campWrap.hidden = true; flagWrap.hidden = true; campWarWrap.hidden = true; return; }
        const t = s.tiles[i];
        const y = tileYield(t);
        const rows: [string, string][] = [['Tile', describe(i)]];
        if (t.seen) {
          const v = variantOf(t);
          if (t.v && v?.desc && !t.bst) rows.push([v.name, v.desc]);
          if (t.l) rows.push(['Lying here', t.l.startsWith('relic:') ? `${lootName(t.l)}: ${MAP.relics[t.l.slice(6)]?.desc ?? ''} Claim the tile to take it.` : `${lootName(t.l)}. Claim the tile to take it.`]);
          const yl = (m: number) => Object.entries(y).map(([r, v]) => `+${fmt(v * m * yieldMult(ctx))} ${r}/s`).join(', ');
          const boost = outpostMult(ctx, i, null);
if (t.sh) {
            const K = WAR.strongholds.kinds[t.sh], on = tilePost(ctx, 'fort', i) === 'there';
            if (t.o !== 'you') { rows.push(['Stronghold', 'Take it with a campaign, once your land touches it.']); rows.push(['The catch', K.catch]); rows.push(['Manned by 2 majors', K.rule]); }
            else rows.push([on ? 'Manned' : 'Not manned', on ? K.rule : `Empty, so it does nothing. With 2 majors here: ${K.rule}`]);
          }
          const bst = beastAt(ctx, i), dead = carcassAt(ctx, i);
          if (bst) {
            const K = kindOf(bst);
            rows.push(['Great beast', K.real]);
            rows.push(['Its catch', K.catch]);
            rows.push(['Wounds', `${bst.hp} of ${K.hp} left. ${bst.hp < K.hp ? `Heals one in ${Math.ceil((healTime(bst) - bst.heal) / ctx.speed / 60)} min.` : `Each ${K.wound} strength in an assault deals one. Wounds stay between assaults.`}`]);
            rows.push(['Each assault', `+${K.per} chitin a wound dealt`]);
            rows.push(['When it falls', `+${K.ivory} beetle ivory, +${K.chitin} chitin, +${BK.honours} war honours` + ((S(ctx).trophies ?? []).includes(bst.id) ? '' : `. Trophy, kept for good: ${K.trophy.name} (${K.trophy.desc.replace(/\.$/, '').toLowerCase()})`)]);
            if (bst.log?.length) rows.push(['Assaults so far', bst.log.slice(-3).join(' ')]);
          }
          if (dead) rows.push(['Carcass', `${kindOf(dead).name.replace(/^The /, 'The picked-clean ')}. ${t.o === 'you' ? `+${BK.carcass} chitin/s while held.` : `Hold its tiles for +${BK.carcass} chitin/s.`}`]);
          if (isWarTarget(ctx, i)) rows.push(campaignNote(ctx, i));
          if (!bst) rows.push(['Yield if held', Object.keys(y).length ? yl(1) : t.t === 'stone' ? `+${MAP.stoneDefence} nest defence` : 'nothing']);
          if (!bst && !t.core && (t.o === null || t.o === 'you' || t.o === 'humans')) rows.push(['Yield with outpost', (Object.keys(y).length ? yl(boost) + ', ' : '') + `+${MAP.outpost.living} living space, +${MAP.outpost.defence} defence`]);
          if (!bst && (t.o === null || t.o === 'humans')) rows.push(['Can claim?', canClaim(ctx, i)
            ? (s.claiming ? 'A party is already out claiming' : scouts(ctx) >= claimScouts(ctx, i) ? `Yes. ${claimScouts(ctx, i)} scouts, about ${claimTime(ctx, i)}s.` : `Needs ${claimScouts(ctx, i)} scouts (you have ${scouts(ctx)})`)
            : !openGround(ctx, t) ? (t.t === 'water' ? 'Needs Leaf rafts' : t.o === 'humans' ? 'Needs Street fighting' : 'No')
            : !inReach(ctx, i) ? `Too far from home. Build an outpost within ${reachOf(ctx)} tiles of here to reach it.` : 'Only tiles next to your territory']);
          if (t.o === 'you' && t.outpost) rows.push([t.dm ? 'Daughter mound' : 'Outpost', `Built. Claims reach ${reachOf(ctx)} tiles from here.`]);
          if (i === s.flag && s.flagWhy) rows.push([s.flagWhy.startsWith('Scouts') ? "Scouts' pick" : 'Flag', s.flagWhy.split('\n')[1]]);
          else if (t.o === 'you' && !t.core && !t.outpost && !t.w && !t.sh) rows.push(['Outpost', crowded(ctx, i) ? `Too close to the nest or another outpost. Outposts need ${MAP.outpost.spacing} tiles between them.` : 'Only on a flagged tile. Plant a flag or use Scout for an outpost.']);
if (tilePost(ctx, 'bridge', i) === 'there') rows.push(['Living bridge', `Held by 2 weavers. Claims reach ${reachOf(ctx)} tiles from here.`]);
          if (tilePost(ctx, 'nest', i) === 'there') rows.push(['Leaf nest', 'Held by 3 weavers. Living space that adds no mould.']);
          if (campAt(ctx) === i) rows.push(['Camp', `The Bivouac's camp. Campaigns reach ${campReach(ctx)} tiles from here.`]);
          if (t.o === 'rival' || t.o === 'spider') rows.push(['Enemy ground', 'Take it with a campaign from the War tab']);
          if (t.o === 'humans' && !ctx.flags.has('tech:pavement')) rows.push(['Humans', 'Too big to fight. For now.']);
        }
        info.replaceChildren(...rows.map(([k, v]) => el('div', {}, el('span.muted', {}, k), el('span', {}, v))));
        claimWrap.hidden = !(t.seen && (t.o === null || t.o === 'humans') && openGround(ctx, t));
        // outposts go only where the scouts have planted their flag
        buildWrap.hidden = !(i === s.flag && t.o === 'you' && !t.core && !t.outpost && !t.w && !t.sh && ctx.flags.has('tech:cartography'));
        if (!buildWrap.hidden) survey.root.hidden = true; // Build outpost takes the Scout button's place on the flag
        campWrap.hidden = !(t.o === 'you' && campReach(ctx) > 0 && (canPitch(ctx, i) || campWait(ctx) > 0) && campAt(ctx) !== i);
        if (!campWrap.hidden) campBtn.update(ctx);
        abandonWrap.hidden = !(t.o === 'you' && t.outpost);
        campWarWrap.hidden = !(isWarTarget(ctx, i) && ctx.flags.has('tech:campaigns')); campWar.update(ctx);
        flagWrap.hidden = !(i !== s.flag && flagValid(ctx, i) && !t.w && !t.sh && ctx.flags.has('tech:cartography'));
        plantWrap.hidden = sowKind(ctx, i) == null; plant.update(ctx);
        claim.update(ctx); build.update(ctx);
        for (const id of ['bridge', 'nest', 'fort'] as const) {
          const b = postBtns[id], at = tilePost(ctx, id, i);
          const spot = id === 'fort' ? !!t.sh && t.o === 'you' : postSpot(ctx, id, i);
          b.hidden = !(at || spot) || (!postOpen(ctx, id) && id !== 'fort');
          b.disabled = !at && !canPost(ctx, id, i);
          const walk = 'On their way (call back)';
          b.textContent = id === 'bridge' ? (at === 'there' ? 'Let the bridge go' : at ? walk : 'Hold a living bridge (2 weavers)')
            : id === 'nest' ? (at === 'there' ? 'Let the leaf nest go' : at ? walk : 'Hold a leaf nest (3 weavers)')
            : (at === 'there' ? 'Call the garrison home' : at ? walk : postOpen(ctx, 'fort') ? 'Man the stronghold (2 majors)' : 'Open the Garrison post on the Castes tab');
        }
        shArt.hidden = !(t.seen && t.sh);
        { const bb = t.seen ? beastAt(ctx, i) ?? carcassAt(ctx, i) : undefined; bArt.hidden = !bb;
          if (bb && bArt.dataset.k !== bb.id + bb.dead + bb.i) { bArt.dataset.k = bb.id + bb.dead + bb.i; const g = bArt.getContext('2d')!; const [ax, ay] = xy(bb.i); g.clearRect(0, 0, 16, 16); cover(bb.i).forEach((j, n) => { g.fillStyle = TERRAIN_COLOR[s.tiles[j].t]; g.fillRect((n % 2) * 8, Math.floor(n / 2) * 8, 8, 8); }); void ax; void ay; drawBeast(g, bb.id, 0, 0, !!bb.dead); } }
        if (t.seen && t.sh && shArt.dataset.k !== t.sh + t.t) { shArt.dataset.k = t.sh + t.t; const g = shArt.getContext('2d')!; g.fillStyle = TERRAIN_COLOR[t.t]; g.fillRect(0, 0, 8, 8); drawStronghold(g, t.sh, 0, 0); }
        void fmt;
      },
      world(ctx: Context) {
        const s = S(ctx), w = W(ctx), cells = layout(s.seed);
        const z = Math.min(1, (performance.now() - zoomAt) / zoomLen);
        const townHeld = TOWN_SITE_IDS.filter((id) => TOWN.sites[id].rival && !ctx.state.town?.cleared?.includes(id));
        drawWorld(wcv, s.seed, w, s.tiles, z, z < 1 ? null : wHoverC, z < 1 ? null : wSel, shoreSeen(ctx), townHome(ctx), townHome(ctx) ? townHeld : []);
        const name = (c: number) => isTown(c) ? (shoreSeen(ctx) ? TOWN.sites[townSite(c)].name : 'The far shore') : isSeen(w, c) ? biomeName(cells[c]) : 'Unexplored';
        wHover.textContent = wHoverC == null ? 'Hover a cell.' : isTown(wHoverC) ? `Across the water  ${name(wHoverC)}` : `${cxy(wHoverC).join(',')}  ${name(wHoverC)}`;
        const winterNote = winter(ctx) ? ' Winter: the scouts\' wings stay folded until spring.' : '';
        wSummary.textContent = `${windName(w)}.${winterNote} ${w.seen.length - 1} cells seen from the air, ${w.found.length} of ${WORLD.landmarks.length} landmarks found` + (w.kin.length ? `, ${w.kin.length} kin colon${w.kin.length > 1 ? 'ies' : 'y'}` : '') + '. ' + (ctx.flags.has('tech:bordernests') ? 'Border nests let your scouts claim in the eight cells around the garden.' : 'Claiming land beyond the garden is beyond this colony. For now.');
        const so = w.sortie;
        sortieLine.hidden = !so;
        if (so) { sortieText.textContent = `${so.ants} winged scouts over the ${name(so.cell) === 'Unexplored' ? 'unknown' : name(so.cell).toLowerCase()}, flying ${windText[so.wind]}. ${Math.ceil((so.duration - so.elapsed) / ctx.speed)}s left.`; sbar.set(so.elapsed / so.duration); }
        const c = wSel;
        lmHead.hidden = !w.found.length;
        lmList.replaceChildren(...w.found.map((id) => { const l = lmName(id); return el('div', {}, el('span.muted', {}, l.name), el('span', {}, l.desc.replace('{p}', Math.round(Math.abs(l.per) * 100) + '%'))); }));
        if (c == null) { wInfo.replaceChildren(el('span.muted', {}, 'No cell selected.')); sortieWrap.hidden = true; lookWrap.hidden = true; return; }
        if (isTown(c)) {
          const d = TOWN.sites[townSite(c)];
          const trows: [string, string][] = shoreSeen(ctx)
            ? [['Cell', `${d.name}, across the water${townHome(ctx) ? ' (home)' : ''}`], ['', d.desc], ['Yields', Object.entries(d.yields).map(([r, v]) => `${r} ${'+'.repeat(Math.max(1, Math.round(v * 2)))}`).join(', ')], ['Now', siteStatus(ctx, c)]]
            : [['Cell', 'The far shore'], ['', 'Something lies across the water. Only a galleon can find out what.']];
          wInfo.replaceChildren(...trows.map(([k, v]) => el('div', {}, el('span.muted', {}, k), el('span', {}, v))));
          sortieWrap.hidden = true; lookWrap.hidden = !shoreSeen(ctx);
          return;
        }
        const cell = cells[c], seen = isSeen(w, c);
        const rows: [string, string][] = [['Cell', `${cxy(c).join(',')}  ${name(c)}${c === HOME ? ' (home)' : ''}`]];
        if (c !== HOME) rows.push(['Distance', `${ring(c)} cell${ring(c) > 1 ? 's' : ''} from the garden`]);
        if (seen && c !== HOME) rows.push(['From the air', WORLD.biomes[cell.biome].note]);
        if (seen && cell.landmark) rows.push(['Landmark', lmName(cell.landmark).name]);
        if (seen && cell.kin) { const k = kinOf(cell.kin); rows.push(['Kin colony', `${k.name}. They are ${k.temper}.`]); }
        if (seen && cell.foe) { const f = foeOf(cell.foe); rows.push([W(ctx).fallen?.includes(f.id) ? 'Fallen colony' : 'Hostile colony', `${f.name}, ${f.kind}`]); }
        if (held(w, c).length) rows.push(['You hold', `${held(w, c).length} tiles`]);
        if (!seen) {
          if (frontier(w, c)) {
            const wd = windFor(w, c);
            rows.push(['Sortie', `${sortieAnts(c)} scouts, about ${sortieTime(w, c)}s, flying ${windText[wd]}`]);
            rows.push(['Birds', `${Math.round(sortieRisk(w, c) * 100)}% chance they take half the sortie`]);
            if (w.sortie) rows.push(['', 'A sortie is already out.']);
            else if (scoutsFree(ctx) < sortieAnts(c)) rows.push(['', `Needs ${sortieAnts(c)} scouts at home (you have ${Math.max(0, scoutsFree(ctx))})`]);
          } else rows.push(['Sortie', 'Too far. See a cell next to it first.']);
        }
        wInfo.replaceChildren(...rows.map(([k, v]) => el('div', {}, el('span.muted', {}, k), el('span', {}, v))));
        sortieWrap.hidden = seen || !frontier(w, c);
        lookWrap.hidden = !seen;
        sortie.update(ctx);
      },
      cell(ctx: Context) {
        const s = S(ctx), w = W(ctx), town = isTown(looking), site = town ? TOWN.sites[townSite(looking)] : null;
        const cell = town ? { biome: 'town', seed: 0 } as ReturnType<typeof layout>[number] : layout(s.seed)[looking], terr = terrainAt(s.seed, looking);
        const a = w.assault, cl = s.claiming;
        if (lastLooking !== looking) { lastLooking = looking; const k = layout(s.seed)[looking]; const at = k?.foeAt ?? k?.kinAt; ccam.centre(...(at ?? [MAP.cols >> 1, MAP.rows >> 1])); }
        cHover = ccam.hover;
        drawCell(ccam.source, s.seed, w, looking, null, cSel, a?.cell === looking ? a.i : cl?.cell === looking ? cl.i : null);
        ccam.paintMini = (c) => { c.imageSmoothingEnabled = false; c.drawImage(ccam.source, 0, 0, ccam.source.width, ccam.source.height, 0, 0, MAP.cols, MAP.rows); };
        cTitle.textContent = site ? `${site.name}, across the water. ${site.desc}` : `${biomeName(cell)}, ${ring(looking)} cell${ring(looking) > 1 ? 's' : ''} from the garden. ${WORLD.biomes[cell.biome]?.note ?? ''}`;
        const ON: Record<string, string> = { you: 'Your colony', foe: town ? 'Pavement ants' : cell.foe ? foeOf(cell.foe).name : 'Enemy', kin: cell.kin ? kinOf(cell.kin).name : 'Kin', null: 'Unclaimed' };
        const describe = (i: number | null) => (i == null ? '' : `${xy(i).join(',')}  ${TERRAIN_NAME[terr[i]]}, ${ON[String(ownerAt(s.seed, w, looking, i))]}${isFoeCore(s.seed, looking, i) && ownerAt(s.seed, w, looking, i) === 'foe' ? ' (their queen)' : ''}`);
        cHoverLine.textContent = describe(cHover) || 'Hover a tile.';
        aLine.hidden = !a;
        if (a) { aText.textContent = `${a.army} soldiers marching. ${Math.ceil((a.duration - a.elapsed) / ctx.speed)}s left.`; abar.set(a.elapsed / a.duration); }
        const rows: [string, string][] = [];
        if (held(w, looking).length) rows.push(['You hold', `${held(w, looking).length} tiles here`]);
        if (cell.landmark) rows.push(['Landmark', lmName(cell.landmark).name]);
        if (cell.kin) { const k = kinOf(cell.kin); rows.push(['Kin colony', `${k.name}. They are ${k.temper}. Their land is not for taking.`]); }
        if (cell.foe) { const f = foeOf(cell.foe); rows.push([w.fallen?.includes(f.id) ? 'Fallen' : 'Hostile', `${f.name}, ${f.kind}. ${f.note}`]); }
        if (town) rows.push(['Now', siteStatus(ctx, looking)]);
        if (town && !reachable(ctx, looking)) rows.push(['Claim', townHome(ctx) ? 'Needs research first.' : 'After a migration.']);
        else if (!reachable(ctx, looking)) rows.push(['Claim', !ctx.flags.has('tech:bordernests') ? 'Not yet. This colony cannot hold land so far from home.' : 'Too far for now. Only the cells around the garden can be claimed.']);
        cInfo.replaceChildren(...rows.map(([k, v]) => el('div', {}, el('span.muted', {}, k), el('span', {}, v))));
        const i = cSel;
        if (i == null) { cTile.replaceChildren(el('span.muted', {}, 'No tile selected.')); fClaimWrap.hidden = true; fAssaultWrap.hidden = true; return; }
        const o = ownerAt(s.seed, w, looking, i), y = MAP.yield[terr[i]] ?? {};
        const trows: [string, string][] = [['Tile', describe(i)], ['Yield if held', Object.keys(y).length ? Object.entries(y).map(([r, v]) => `+${fmt(v * yieldMult(ctx))} ${r}/s`).join(', ') : 'nothing']];
        if (o === null && reachable(ctx, looking)) trows.push(['Can claim?', canClaimAt(ctx, looking, i) ? (s.claiming ? 'A party is already out claiming' : `Yes. ${WORLD.claim.scouts} scouts, about ${WORLD.claim.time}s.`) : terr[i] === 'water' && !ctx.flags.has('tech:rafts') ? 'Needs Leaf rafts' : 'Only tiles next to your land (across a cell\'s edge counts)']);
        if (o === 'foe') {
          trows.push(['Their strength', `about ${Math.round(foeStrength(s.seed, looking, i))}. Yours: ${Math.floor(assaultArmy(ctx) * (1 + ctx.mods.get('soldierPower')))} (${assaultArmy(ctx)} soldiers)`]);
          if (town) trows.pop(), trows.push(['Pavement ants', 'Clear them with soldiers from the Town tab.']);
          else if (!ctx.flags.has('tech:campaigns')) trows.push(['', 'Needs Campaigning']);
          else if (!canAssault(ctx, looking, i)) trows.push(['', reachable(ctx, looking) ? 'Only tiles next to your land' : 'Out of reach for now']);
        }
        cTile.replaceChildren(...trows.map(([k, v]) => el('div', {}, el('span.muted', {}, k), el('span', {}, v))));
        fClaimWrap.hidden = !(o === null && reachable(ctx, looking));
        fAssaultWrap.hidden = o !== 'foe' || !ctx.flags.has('tech:campaigns') || !reachable(ctx, looking);
        fClaim.update(ctx); fAssault.update(ctx);
      },
    };
    return P;
  })(),
};

// ---- drawing: flat colours, 8px tiles, no shading ----
/** Paint the whole garden into the camera's source canvas. Hover is drawn by the camera. */
/** stones: the Signal Stones' trait tiers (beacon fires, watch posts, paved roads), drawn on outposts and near tiles. */
/** Stronghold tile art, 8x8, one letter per pixel ('.' leaves the ground showing). */
/** The home tile's art: this colony's wonder at its kept level, once it has one. */
function homeArt(ctx: Context) {
  const w = ctx.state.wonders as { pick?: string | null; levels?: Record<string, number> } | undefined;
  const a = w?.pick ? WONDER_ART[w.pick] : undefined, L = w?.pick ? w.levels?.[w.pick] ?? 0 : 0;
  return a && L >= 1 ? { rows: a.frames[Math.min(L, a.frames.length) - 1], pal: a.pal } : null;
}
const SH_ART: Record<Stronghold, { rows: string[]; pal: Record<string, string> }> = {
  // a tall mud spire with air holes, wider at the foot
  termite: { pal: { a: '#4a2f1b', b: '#a8733f', c: '#c9955a', k: '#1c1612' }, rows: [
    '...aa...',
    '..abca..',
    '..abba..',
    '.abkbca.',
    '.abbbba.',
    'abcbkbba',
    'abbbbbca',
    'aaaaaaaa'] },
  // a grey paper ball hanging from a stalk, banded, with its hole at the bottom and two wasps out
  wasp: { pal: { t: '#4a3a28', g: '#b9ad98', G: '#8f8474', k: '#1c1612', y: '#f2c14e' }, rows: [
    '...tt...',
    '..gggg..',
    '.gGGGGg.',
    '.gggggg.',
    '.GGGGGG.',
    'y.gggg..',
    '..gkkg.y',
    '........'] },
  // loose pale sand with three cone pits, each dark at the bottom
  antlion: { pal: { s: '#d8c48a', S: '#b8a26a', k: '#2a2014' }, rows: [
    'ssSSSsss',
    'sSSkSSss',
    'ssSSSsSS',
    'sssssSSk',
    'sSSSssSS',
    'SSkSSsss',
    'sSSSssss',
    'ssssssss'] },
};
/** Our own tiles' art, 8x8 like the strongholds: the home mound with its entrance, and an outpost's small mound under our pennant. */
const HOME_ART: Record<'nest' | 'outpost', { rows: string[]; pal: Record<string, string> }> = {
  nest: { pal: { o: '#1c1612', b: '#a8733f', c: '#d9a86a', k: '#0d0a08', r: PAL.you }, rows: [
    '...oor..',
    '..obco..',
    '.obccbo.',
    '.obkkbor',
    'obkkkkbo',
    'obbbbcbo',
    'rbcbbbbo',
    'oooooooo'] },
  outpost: { pal: { o: '#1c1612', b: '#a8733f', c: '#d9a86a', k: '#0d0a08', r: PAL.you, t: PAL.bone }, rows: [
    '....rrt.',
    '.....rt.',
    '......t.',
    '..ooo.t.',
    '.obcbot.',
    'obkkcbo.',
    'obbbbbbo',
    'oooooooo'] },
};
/** Wonder art on the home tile (Nate, Dec 11): once a colony picks its wonder, the nest shows it, growing with the wonder's kept level (1 to 5). */
const WONDER_ART: Record<string, { pal: Record<string, string>; frames: string[][] }> = {
  thatch: { pal: {"N": "#c9a85a", "h": "#e0a030", "k": "#0d0a08", "n": "#6b4a24", "o": "#1c1612", "r": PAL.you, "y": "#f0d36a"}, frames: [
    ['........', '.....r..', '...nnr..', '..nNNn..', '.nNkkNn.', 'nNkkkkNn', 'nNNnNNNn', 'oooooooo'],
    ['.....r..', '...nnr..', '..nNNn..', '.nNnNNn.', '.nNkkNn.', 'nNkkkkNn', 'nNNnNNnN', 'oooooooo'],
    ['...hh...', '..nNNn..', '.nNnNNn.', '.nNNnNn.', 'nNnkkNNn', 'nNkkkkNn', 'NNnNNnNN', 'oooooooo'],
    ['.h.hh.h.', '..nNNn..', '.nNnNNn.', 'nNNNnNNn', 'nNnkkNNn', 'nNkkkkNn', 'NNnNNnNN', 'nnnnnnnn'],
    ['..ryy...', '..nNNn..', '.nNnNNn.', 'nNNNnNNn', 'nNnkkNNn', 'nNkkkkNn', 'NNnNNnNN', 'hnnhnnhn'],
  ] },
  bivouac: { pal: {"A": "#7a2f18", "a": "#c4532f", "b": "#a8733f", "c": "#d9a86a", "g": "#d4b23a", "k": "#0d0a08", "o": "#1c1612", "r": PAL.you}, frames: [
    ['...oor..', '..obco..', '.obccbo.', 'aobkkboa', 'obkkkkbo', 'aobbbcba', 'abcbbbba', 'aoaoaoao'],
    ['...oor..', '..obco..', 'aobccboa', 'aobkkboa', 'obkkkkbo', 'AaAaAaAa', 'aAaAaAaA', 'oooooooo'],
    ['..aoora.', '.aobcoa.', 'aAaAaAaA', 'AaAaAaAa', 'aAkkkkAa', 'AaAaAaAa', 'aAaAaAaA', 'oooooooo'],
    ['...rrg..', '..aArg..', '.aAaAaA.', 'aAaAaAaA', 'AaAkkAaA', 'aAkkkkAa', 'AaAaAaAa', 'aAaAaAaA'],
    ['.rrg.rrg', '.aAgaArg', 'aAaAaAaA', 'AaAaAaAa', 'aAakkaAa', 'AakkkkaA', 'aAaAaAaA', 'AaAaAaAa'],
  ] },
  vault: { pal: {"H": "#f8d070", "b": "#a8733f", "c": "#d9a86a", "g": "#d4b23a", "h": "#e0a030", "k": "#0d0a08", "o": "#1c1612", "r": PAL.you, "y": "#f0d36a"}, frames: [
    ['...oor..', '..obco..', '.obccbo.', '.obhkbor', 'obkkkkbo', 'obbbbcbo', 'rbcbbbbo', 'oooooooo'],
    ['...oor..', '..obco..', '.obccbo.', '.obhhbor', 'obkhkkbo', 'obbbbcbo', 'rbcbbbbo', 'oooooooo'],
    ['...oor..', '..obco..', '.ohHhho.', '.ohhHhor', 'ohkhhkho', 'obbbbcbo', 'rbcbbbbo', 'oooooooo'],
    ['...oor..', '..ohHo..', '.ohHhho.', '.ohhHhor', 'ohHhhHho', 'ohhHhhho', 'rbcbbbbo', 'oooooooo'],
    ['...yyg..', '..ohHo..', '.oHhHHo.', '.ohHhHoy', 'oHhHHhHo', 'ohHhhHho', 'yHhhHhHy', 'hhhhhhhh'],
  ] },
  canopy: { pal: {"L": "#8fb85a", "b": "#a8733f", "c": "#d9a86a", "g": "#d4b23a", "k": "#0d0a08", "l": "#5f8a3a", "o": "#1c1612", "r": PAL.you, "t": "#5a3a22"}, frames: [
    ['..lLl...', '...t.o..', '..otco..', '.obtcbo.', '.obkkbor', 'obkkkkbo', 'rbbbbcbo', 'oooooooo'],
    ['.lLLLl..', '..lLl...', '...t....', '..obto..', '.obktbor', 'obkkkkbo', 'rbbbbcbo', 'oooooooo'],
    ['lLlLLLl.', '.lLLLLl.', '..lLl...', '...tt...', '..ottbo.', '.obkkbor', 'obkkkkbo', 'oooooooo'],
    ['LlLLrLlL', 'lLLlrLLl', '.lLLLLl.', '..lttl..', '...tt...', '..ottbo.', '.obkkbor', 'oooooooo'],
    ['LlLLrgLl', 'lLLlrLLL', 'LlLLLLlL', 'lLlttlLl', '..ltt...', '..ottbo.', '.obkkbor', 'oooooooo'],
  ] },
};
/** Each variant's marks on its terrain colour: [x, y, w, h, colour]. Index 0 (plain) has none. */
type Marks = [number, number, number, number, string][];
const VAR_ART: Record<string, Marks[]> = {
  soil: [[], [[1, 2, 3, 1, '#7a4530'], [4, 5, 3, 1, '#7a4530'], [2, 6, 1, 1, '#7a4530']],
    [[1, 1, 1, 3, '#8a7a5a'], [2, 4, 3, 1, '#8a7a5a'], [5, 2, 1, 3, '#8a7a5a'], [6, 5, 1, 2, '#8a7a5a']],
    [[2, 4, 4, 2, '#5e4632'], [3, 3, 2, 1, '#5e4632'], [3, 4, 1, 1, '#140e0a'], [5, 5, 1, 1, '#140e0a']]],
  stone: [[], [[0, 5, 8, 2, '#3a3a3a'], [1, 4, 6, 1, '#9a9a9a']],
    [[2, 2, 2, 1, '#2c2f38'], [5, 5, 1, 2, '#2c2f38'], [1, 6, 1, 1, '#2c2f38'], [6, 1, 1, 1, '#2c2f38']],
    [[3, 3, 2, 2, '#5f8fa8'], [4, 5, 1, 2, '#5f8fa8'], [3, 3, 1, 1, '#a8d0e0']]],
  water: [[], [[2, 2, 1, 1, '#8a9a96'], [5, 4, 1, 1, '#8a9a96'], [3, 6, 1, 1, '#8a9a96'], [6, 1, 1, 1, '#8a9a96']],
    [[2, 2, 1, 5, '#6f7d3a'], [4, 1, 1, 6, '#6f7d3a'], [6, 3, 1, 4, '#6f7d3a'], [4, 1, 1, 1, '#a08a4a']],
    [[2, 3, 4, 1, '#9fc6d8'], [3, 5, 2, 1, '#9fc6d8'], [4, 4, 1, 1, '#1c1612']]],
  grass: [[], [[2, 2, 1, 1, '#e6e0d0'], [5, 3, 1, 1, '#d48aa8'], [3, 5, 1, 1, '#e6e0d0'], [6, 6, 1, 1, '#d48aa8']],
    [[1, 2, 1, 5, '#5a6b38'], [3, 1, 1, 6, '#5a6b38'], [5, 3, 1, 4, '#5a6b38'], [6, 1, 1, 3, '#5a6b38']],
    [[2, 2, 1, 1, '#9a6ab0'], [5, 5, 1, 1, '#9a6ab0'], [2, 3, 1, 2, '#6a7a40'], [5, 6, 1, 1, '#6a7a40']]],
};
function drawArt(c: CanvasRenderingContext2D, a: { rows: string[]; pal: Record<string, string> }, X: number, Y: number) {
  a.rows.forEach((r, y) => { for (let x = 0; x < 8; x++) if (r[x] !== '.') rect(c, X + x, Y + y, 1, 1, a.pal[r[x]]); });
}
function drawStronghold(c: CanvasRenderingContext2D, kind: Stronghold, X: number, Y: number) {
  const a = SH_ART[kind];
  a.rows.forEach((r, y) => { for (let x = 0; x < 8; x++) if (r[x] !== '.') rect(c, X + x, Y + y, 1, 1, a.pal[r[x]]); });
}
function drawMap(cv: HTMLCanvasElement, s: MapState, reach: (i: number) => boolean, stones: [number, number, number] = [0, 0, 0], posts: { bridges: number[]; nests: number[]; forts: number[]; camp?: number | null; home?: { rows: string[]; pal: Record<string, string> } | null; march?: number | null; marchKind?: string; parties?: PartyOnMap[]; scouts?: ScoutsOnMap[] } = { bridges: [], nests: [], forts: [] }) {
  const c = setup(cv);
  const T = 8;
  const near = s.tiles.map((t, i) => t.seen && reach(i));
  s.tiles.forEach((tile, i) => {
    const [x, y] = xy(i);
    const X = x * T, Y = y * T;
    if (!tile.seen) { rect(c, X, Y, T, T, PAL.fog); return; }
    rect(c, X, Y, T, T, TERRAIN_COLOR[tile.t]);
    if (tile.v) for (const [dx, dy, w, h, col] of VAR_ART[tile.t]?.[tile.v] ?? []) rect(c, X + dx, Y + dy, w, h, col);
    // the edge of what claims can reach: a dotted line on the inside of the last reachable tiles
    if (near[i]) {
      const out = (dx: number, dy: number) => inside(x + dx, y + dy) && s.tiles[idx(x + dx, y + dy)].seen && !near[idx(x + dx, y + dy)];
      for (let k = 0; k < T; k += 2) {
        if (out(0, -1)) rect(c, X + k, Y, 1, 1, PAL.bone);
        if (out(0, 1)) rect(c, X + k, Y + T - 1, 1, 1, PAL.bone);
        if (out(-1, 0)) rect(c, X, Y + k, 1, 1, PAL.bone);
        if (out(1, 0)) rect(c, X + T - 1, Y + k, 1, 1, PAL.bone);
      }
    }
    if (tile.o) {
      const col = OWNER_COLOR[tile.o];
      const n = (dx: number, dy: number) => (inside(x + dx, y + dy) ? s.tiles[idx(x + dx, y + dy)].o : null);
      if (n(0, -1) !== tile.o) rect(c, X, Y, T, 1, col);
      if (n(0, 1) !== tile.o) rect(c, X, Y + T - 1, T, 1, col);
      if (n(-1, 0) !== tile.o) rect(c, X, Y, 1, T, col);
      if (n(1, 0) !== tile.o) rect(c, X + T - 1, Y, 1, T, col);
      if (tile.o === 'you' && tile.core) drawArt(c, posts.home ?? HOME_ART.nest, X, Y);
      else if (tile.o === 'you' && tile.outpost) drawArt(c, HOME_ART.outpost, X, Y);
      else if (tile.core) rect(c, X + 2, Y + 2, 4, 4, col);
      else if (tile.outpost) rect(c, X + 3, Y + 3, 2, 2, col);
      if (tile.o === 'you' && tile.outpost) {
        const [fire, watch] = stones;
        if (watch) rect(c, X + 1, Y + 7 - watch - 2, 1, watch + 2, PAL.bone); // a tower, taller each tier
        if (watch > 2 && Math.floor(performance.now() / 600) % 2) rect(c, X + 1, Y + 7 - watch - 3, 1, 1, '#f2c14e');
        if (fire) { const flick = Math.floor(performance.now() / 250 + i) % 2; rect(c, X + 5, Y + 2 + flick, 1, 2 - flick + (fire > 1 ? 1 : 0), fire > 1 ? '#f2c14e' : PAL.amber); if (fire > 2) rect(c, X + 5, Y, 1, 1, '#8a8a8a'); }
      }
      // Paved roads: road lines running out from the nest, along its row and column
      const roads = stones[2];
      if (roads && tile.o === 'you' && !tile.core && (x === MAP.nest[0] || y === MAP.nest[1]) && Math.max(Math.abs(x - MAP.nest[0]), Math.abs(y - MAP.nest[1])) <= 4) {
        const rc = roads > 2 ? '#a8a29a' : roads > 1 ? '#8f8a82' : '#6f6a62';
        if (Math.abs(x - MAP.nest[0]) >= Math.abs(y - MAP.nest[1])) rect(c, X + 1, Y + 4, T - 2, 1, rc); else rect(c, X + 4, Y + 1, 1, T - 2, rc);
      }
    }
    // weavers' posts: a pale chain of ants across the stream, a pale leaf tent on the grass
    if (posts.bridges.includes(i)) { rect(c, X, Y + 3, T, 1, PAL.bone); rect(c, X + 1, Y + 4, 1, 1, PAL.bone); rect(c, X + 3, Y + 4, 2, 1, PAL.bone); rect(c, X + 6, Y + 4, 1, 1, PAL.bone); }
    if (posts.nests.includes(i)) { rect(c, X + 3, Y + 2, 2, 1, PAL.bone); rect(c, X + 2, Y + 3, 4, 2, PAL.bone); rect(c, X + 3, Y + 5, 2, 1, PAL.bone); }
    if (tile.sh) { drawStronghold(c, tile.sh, X, Y); if (posts.forts.includes(i)) { rect(c, X + 7, Y, 1, 3, PAL.bone); rect(c, X + 5, Y, 2, 2, PAL.you); } }
    if (tile.l && tile.o !== 'you') {
      if (tile.l.startsWith('relic:')) { const on = Math.floor(performance.now() / 500 + i) % 2; rect(c, X + 3, Y + 2, 2, 4, on ? '#f2c14e' : PAL.amber); rect(c, X + 2, Y + 3, 4, 2, on ? '#f2c14e' : PAL.amber); rect(c, X + 3, Y + 3, 1, 1, '#fff3c4'); }
      else { rect(c, X + 2, Y + 4, 4, 2, '#1c1612'); rect(c, X + 3, Y + 3, 2, 2, '#1c1612'); rect(c, X + 3, Y + 4, 2, 1, '#d9a86a'); rect(c, X + 4, Y + 3, 1, 1, '#d9a86a'); }
    }
    if (posts.camp === i) { rect(c, X + 2, Y + 2, 4, 4, '#7a2f18'); rect(c, X + 3, Y + 1, 2, 5, '#c4532f'); rect(c, X + 1, Y + 6, 6, 1, '#c4532f'); }
  });
  // great beasts: 16x16 over their four tiles, carcasses in bone; tiles still under fog stay fogged
  for (const b of s.beasts ?? []) {
    const cv4 = cover(b.i);
    if (!cv4.some((j) => s.tiles[j].seen)) continue;
    const [bx, by] = xy(b.i);
    drawBeast(c, b.id, bx * T, by * T, !!b.dead);
    for (const j of cv4) if (!s.tiles[j].seen) { const [fx, fy] = xy(j); rect(c, fx * T, fy * T, T, T, PAL.fog); }
  }
  const mark = (i: number | null, col: string) => {
    if (i == null) return;
    const [x, y] = xy(i);
    rect(c, x * T, y * T, T, 1, col); rect(c, x * T, y * T + T - 1, T, 1, col);
    rect(c, x * T, y * T, 1, T, col); rect(c, x * T + T - 1, y * T, 1, T, col);
  };
  if (s.claiming && s.claiming.cell == null && Math.floor(performance.now() / 400) % 2) mark(s.claiming.i, PAL.you);
  mark(s.selected, PAL.bone);
  for (const e of posts.parties ?? []) drawParty(c, e);
  for (const sc of posts.scouts ?? []) drawScouts(c, sc);
  if (posts.march != null) drawMarch(c, posts.march, posts.marchKind ?? 'plain');
}

/** Where a marching raid is, in tiles, at progress p (0 at the rival mound, 1 at our entrance). */
let marchFrom: [number, number] = MAP.rival; // the rival mound, or the far corner once wanderers raid instead
const marchAt = (p: number): [number, number] => {
  const [rx, ry] = marchFrom, [nx, ny] = MAP.nest;
  return [rx + (nx - rx) * p + 0.5, ry + (ny - ry) * p + 0.5];
};
/** The rival's raiding column: a file of ants walking from their mound to our nest. Drawn over the fog, so it is always seen. */
function drawMarch(c: CanvasRenderingContext2D, p: number, kindId = 'plain') {
  const kind = WAR.raidKinds[kindId] ?? WAR.raidKinds.plain, big = kindId === 'brutes' || kindId === 'warband', col = kindId === 'night' ? '#3a335e' : PAL.rival;
  const T = 8, len = Math.hypot(MAP.nest[0] - marchFrom[0], MAP.nest[1] - marchFrom[1]);
  for (let k = 0; k < kind.column; k++) {
    const q = p - (k * 0.45) / len;
    if (q < 0) break;
    // every ant keeps its place in the file and glides forward with the march
    const [x, y] = marchAt(q);
    const X = Math.round(x * T) - 1, Y = Math.round(y * T) - 1;
    const sz = big && k % 2 === 0 ? 3 : 2;
    rect(c, X - 1, Y - 1, sz + 2, sz + 2, '#1a1410');
    rect(c, X, Y, sz, sz, col);
  }
}
/** An expedition party on the map: where it is going, how far along the trail it is (0 home, 1 there), and its size. */
interface PartyOnMap { tile: [number, number]; q: number; ants: number; out: boolean; name: string; left: number }
/** Our parties out on the trails, from the expedition state: out to the place in the first half of the trip, home in the second. */
const partiesOf = (ctx: Context): PartyOnMap[] => {
  const ps = (ctx.state.expeditions as { parties?: { at?: [number, number]; dest: string; ants: number; elapsed: number; duration: number }[] } | undefined)?.parties ?? [];
  const all: { id: string; name: string; tile: readonly number[] }[] = [...EXPEDITIONS.destinations, ...EXPEDITIONS.rumours.places];
  return ps.flatMap((p) => {
    const d = all.find((x) => x.id === p.dest);
    if (!d) return [];
    const f = Math.min(1, p.elapsed / (p.duration || 1)), out = f < 0.5;
    return [{ tile: p.at ?? [d.tile[0], d.tile[1]] as [number, number], q: out ? f * 2 : 2 - f * 2, ants: p.ants, out, name: d.name, left: (p.duration - p.elapsed) / ctx.speed }];
  });
};
const partyAt = (e: PartyOnMap, q: number): [number, number] => [MAP.nest[0] + e.tile[0] * q + 0.5, MAP.nest[1] + e.tile[1] * q + 0.5];
/** One of our expedition parties: a short file of our ants on the trail between the nest and its place. */
function drawParty(c: CanvasRenderingContext2D, e: PartyOnMap) {
  const T = 8, len = Math.hypot(e.tile[0], e.tile[1]) || 1, dir = e.out ? 1 : -1;
  for (let k = 0; k < Math.min(e.ants, 6); k++) {
    const q = e.q - (dir * k * 0.45) / len;
    if (q < 0 || q > 1) break;
    const [x, y] = partyAt(e, q);
    const X = Math.round(x * T) - 1, Y = Math.round(y * T) - 1;
    rect(c, X - 1, Y - 1, 4, 4, '#1a1410');
    rect(c, X, Y, 2, 2, PAL.you);
  }
}
const fmtTime = (sec: number) => { sec = Math.max(0, Math.ceil(sec)); const m = Math.floor(sec / 60), r = sec % 60; return m ? (r ? `${m}m ${r}s` : `${m}m`) : `${r}s`; };
/** Scouts out of the nest: a claiming party walking to its tile, or a survey fanning out around the nest. Pale and spread out, unlike a laden column. */
interface ScoutsOnMap { pts: [number, number][]; tip: string }
const SCOUT = '#f2c48a';
const scoutsOf = (ctx: Context): ScoutsOnMap[] => {
  const s = S(ctx), out: ScoutsOnMap[] = [], [nx, ny] = MAP.nest;
  const c = s.claiming;
  if (c && c.cell == null) {
    const [tx, ty] = xy(c.i), f = Math.min(1, c.elapsed / (c.duration || 1)), len = Math.hypot(tx - nx, ty - ny) || 1, pts: [number, number][] = [];
    for (let k = 0; k < Math.min(c.ants, 4); k++) { const q = f - (k * 0.8) / len; if (q < 0) break; pts.push([nx + (tx - nx) * q + 0.5, ny + (ty - ny) * q + 0.5]); }
    out.push({ pts, tip: `${c.ants} scouts on their way to claim this ground. Ours in ${fmtTime((c.duration - c.elapsed) / ctx.speed)}.` });
  }
  const v = s.survey;
  if (v) {
    const f = Math.min(1, v.elapsed / (v.duration || 1)), n = Math.max(1, Math.min(v.ants, 4)), rad = 1 + 6 * Math.sin(Math.PI * f), pts: [number, number][] = [];
    for (let k = 0; k < n; k++) { const a = (2 * Math.PI * k) / n + f * Math.PI; pts.push([nx + 0.5 + Math.cos(a) * rad, ny + 0.5 + Math.sin(a) * rad]); }
    out.push({ pts: pts.filter(([x, y]) => inside(Math.floor(x), Math.floor(y))), tip: `${v.ants} scouts looking for an outpost spot. Back in ${fmtTime((v.duration - v.elapsed) / ctx.speed)}.` });
  }
  return out;
};
function drawScouts(c: CanvasRenderingContext2D, sc: ScoutsOnMap) {
  for (const [x, y] of sc.pts) { const X = Math.round(x * 8) - 1, Y = Math.round(y * 8) - 1; rect(c, X - 1, Y - 1, 4, 4, '#1a1410'); rect(c, X, Y, 2, 2, SCOUT); }
}
/** True when one of a column's ants stands on tile i. */
const onColumn = (i: number, at: (q: number) => [number, number], q0: number, n: number, dq: number) => {
  for (let k = 0; k < n; k++) { const q = q0 - k * dq; if (q < 0 || q > 1) break; const [x, y] = at(q); if (idx(Math.floor(x), Math.floor(y)) === i) return true; }
  return false;
};
/** What a column on the hovered tile is doing, for its tooltip: a raid on its way, or one of our parties. */
const columnTip = (ctx: Context, i: number | null): string | null => {
  if (i == null) return null;
  const m = marchOf(ctx);
  if (m != null) {
    const w = ctx.state.war as { attackIn: number; next?: { kind: string } }, kind = WAR.raidKinds[w.next?.kind ?? 'plain'] ?? WAR.raidKinds.plain;
    const len = Math.hypot(MAP.nest[0] - marchFrom[0], MAP.nest[1] - marchFrom[1]) || 1;
    if (onColumn(i, marchAt, m, kind.column, 0.45 / len)) return `${kind.name}, marching on the nest. At the entrance in ${fmtTime(w.attackIn / ctx.speed)}.`;
  }
  for (const sc of scoutsOf(ctx)) if (sc.pts.some(([x, y]) => idx(Math.floor(x), Math.floor(y)) === i)) return sc.tip;
  for (const e of partiesOf(ctx)) {
    const len = Math.hypot(e.tile[0], e.tile[1]) || 1;
    if (onColumn(i, (q) => partyAt(e, q), e.q, Math.min(e.ants, 6), ((e.out ? 1 : -1) * 0.45) / len))
      return `${e.ants} workers ${e.out ? 'heading to' : 'coming home from'} ${e.name.toLowerCase()}. Home in ${fmtTime(e.left)}.`;
  }
  return null;
};
/** The march's progress from the war state, or null when no raid is on its way. */
const marchOf = (ctx: Context): number | null => {
  const w = ctx.state.war as { attackIn?: number; battle?: unknown; rivalDefeated?: boolean } | undefined;
  marchFrom = w?.rivalDefeated ? [MAP.cols - 1, 0] : MAP.rival;
  if (!w || w.battle || w.attackIn == null || w.attackIn > WAR.attack.march || !ctx.flags.has('tech:martial')) return null;
  return 1 - w.attackIn / WAR.attack.march;
};

/** The whole garden at one pixel per tile, for the camera's minimap. */
function paintMini(c: CanvasRenderingContext2D, s: MapState) {
  s.tiles.forEach((t, i) => {
    const [x, y] = xy(i);
    c.fillStyle = !t.seen ? PAL.fog : t.sh && t.o !== 'you' ? '#f2c14e' : t.o === 'you' && (t.core || t.outpost) ? PAL.bone : t.o ? OWNER_COLOR[t.o] : TERRAIN_COLOR[t.t];
    c.fillRect(x, y, 1, 1);
  });
}
