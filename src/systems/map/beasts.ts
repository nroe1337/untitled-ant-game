// Great beasts (Nate, Dec 12): huge animals on the Map, 2x2 tiles each. Campaigns wound them over several assaults.
// State lives in the map's state (ctx.state.map.beasts); the assault itself is resolved by the war system.
// This file imports neither map nor war, so both can use it.
import type { Context } from '../../core/types';
import { rect } from '../../core/pixel';
import { MAP, WAR, type BeastKind } from '../../data/balance';

export const BK = WAR.beasts;
export const BEAST_IDS = Object.keys(BK.kinds);
export interface Beast { id: string; i: number; hp: number; heal: number; moveCd?: number; dead?: boolean; seenOnce?: boolean; assaults?: number; log?: string[] }
interface Tiles { t: string; o: string | null; seen: boolean; core?: boolean; w?: string; sh?: string; l?: string; bst?: string }
interface BeastState { seed: number; tiles: Tiles[]; beasts?: Beast[]; beastsPlaced?: boolean; lastBeasts?: string[]; trophies?: string[] }
const M = (ctx: Context) => ctx.state.map as BeastState | undefined;

export const kindOf = (b: Beast): BeastKind => BK.kinds[b.id];
const xy = (i: number) => [i % MAP.cols, Math.floor(i / MAP.cols)] as const;
const idx = (x: number, y: number) => y * MAP.cols + x;
/** The four tiles of a beast anchored at i (its top-left tile). */
export const cover = (i: number) => { const [x, y] = xy(i); return [idx(x, y), idx(x + 1, y), idx(x, y + 1), idx(x + 1, y + 1)]; };
export const beastsOf = (ctx: Context) => M(ctx)?.beasts ?? [];
/** The living beast standing on this tile, if any. */
export const beastAt = (ctx: Context, i: number) => beastsOf(ctx).find((b) => !b.dead && cover(b.i).includes(i));
export const carcassAt = (ctx: Context, i: number) => beastsOf(ctx).find((b) => b.dead && cover(b.i).includes(i));
export const healTime = (b: Beast) => kindOf(b).heal ?? BK.heal;
export const trophiesOf = (ctx: Context) => M(ctx)?.trophies ?? [];
/** Trophy mods, summed (published by the map under the source 'beasts'). */
export function trophyMods(ctx: Context) {
  const out: Record<string, number> = {};
  for (const id of trophiesOf(ctx)) for (const [k, v] of Object.entries(BK.kinds[id]?.trophy.mods ?? {})) out[k] = (out[k] ?? 0) + v;
  return out;
}

function rng(seed: number) {
  return () => { seed |= 0; seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const far = (i: number) => { const [x, y] = xy(i); return Math.max(Math.abs(x - MAP.nest[0]), Math.abs(y - MAP.nest[1])); };
const cheb = (a: number, b: number) => { const [ax, ay] = xy(a), [bx, by] = xy(b); return Math.max(Math.abs(ax - bx), Math.abs(ay - by)); };
/** Can a beast stand with its top-left on tile i? All four tiles free ground, nothing else on them. */
function fits(s: BeastState, i: number, self?: Beast) {
  const [x, y] = xy(i);
  if (x + 1 >= MAP.cols || y + 1 >= MAP.rows) return false;
  return cover(i).every((j) => {
    const t = s.tiles[j];
    return t.o === null && !t.core && !t.w && !t.sh && !t.l && t.t !== 'water' && t.t !== 'paved' && (!t.bst || (self && beastAtState(s, j) === self)) && !(s.beasts ?? []).some((b) => b.dead && cover(b.i).includes(j));
  });
}
const beastAtState = (s: BeastState, j: number) => (s.beasts ?? []).find((b) => !b.dead && cover(b.i).includes(j));
const byWater = (s: BeastState, i: number) => cover(i).some((j) => { const [x, y] = xy(j); return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => x + dx >= 0 && y + dy >= 0 && x + dx < MAP.cols && y + dy < MAP.rows && s.tiles[idx(x + dx, y + dy)].t === 'water'); });
const mark = (s: BeastState, b: Beast, on: boolean) => { for (const j of cover(b.i)) { if (on) s.tiles[j].bst = b.id; else delete s.tiles[j].bst; } };

/** Which beasts this colony meets: the first colony always the same ones, later colonies a fresh draw (never the same set twice running). */
function pick(ctx: Context, s: BeastState) {
  if (!ctx.flags.has('legacy:flown')) return [...BK.first];
  const last = [...(s.lastBeasts ?? [])].sort().join();
  for (let n = 0; n < 20; n++) {
    const ids = [...BEAST_IDS].sort(() => Math.random() - 0.5).slice(0, BK.show);
    if ([...ids].sort().join() !== last) return ids;
  }
  return BEAST_IDS.slice(0, BK.show);
}

/** Place this colony's beasts once (and again after each flight), a fair march from the nest and apart. */
export function placeBeasts(ctx: Context) {
  const s = M(ctx);
  if (!s?.tiles?.length || s.beastsPlaced) return;
  s.beastsPlaced = true;
  s.beasts = (s.beasts ?? []).filter((b) => b.dead);
  const R = rng(s.seed + 131 + (s.beasts.length * 7)), ids = pick(ctx, s), placed: number[] = [];
  const strongholds = s.tiles.map((t, i) => (t.sh ? i : -1)).filter((i) => i >= 0);
  for (const id of ids) {
    const K = BK.kinds[id];
    const ok = (i: number, strict: boolean) => fits(s, i) && far(i) >= BK.ring[0] && placed.every((j) => cheb(i, j) >= BK.apart) && strongholds.every((j) => cheb(i, j) >= 3)
      && (!strict || (far(i) <= BK.ring[1] && (!K.water || byWater(s, i))));
    let pool = s.tiles.map((_, i) => i).filter((i) => ok(i, true));
    if (!pool.length) pool = s.tiles.map((_, i) => i).filter((i) => ok(i, false));
    if (!pool.length) continue;
    const i = pool[Math.floor(R() * pool.length)];
    const b: Beast = { id, i, hp: K.hp, heal: 0, moveCd: K.move ? BK.move : undefined };
    s.beasts.push(b); mark(s, b, true); placed.push(i);
  }
  s.lastBeasts = ids;
}

/** Wounds heal slowly; the centipede wanders. Returns the beasts that moved (so the map can say so if seen). */
export function tickBeasts(ctx: Context, dt: number): Beast[] {
  const s = M(ctx), moved: Beast[] = [];
  if (!s?.beasts) return moved;
  for (const b of s.beasts) {
    if (b.dead) continue;
    const K = kindOf(b);
    if (b.hp < K.hp) { b.heal += dt; if (b.heal >= healTime(b)) { b.heal = 0; b.hp++; } } else b.heal = 0;
    if (K.move && (b.moveCd = (b.moveCd ?? BK.move) - dt) <= 0) {
      b.moveCd = BK.move;
      const [x, y] = xy(b.i), spots: number[] = [];
      for (let dy = -BK.moveBy; dy <= BK.moveBy; dy++) for (let dx = -BK.moveBy; dx <= BK.moveBy; dx++) {
        const nx = x + dx, ny = y + dy;
        if ((dx || dy) && nx >= 0 && ny >= 0 && nx < MAP.cols - 1 && ny < MAP.rows - 1 && far(idx(nx, ny)) >= BK.ring[0] - 2 && fits(s, idx(nx, ny), b)) spots.push(idx(nx, ny));
      }
      if (spots.length) { mark(s, b, false); b.i = spots[Math.floor(Math.random() * spots.length)]; mark(s, b, true); moved.push(b); }
    }
  }
  return moved;
}

/** A flight: living beasts are left behind (the next colony meets a new draw); carcasses and trophies stay. */
export function keepBeasts(s: BeastState) {
  const live = (s.beasts ?? []).filter((b) => !b.dead);
  const tiles = s.tiles.map((t, j) => (t.bst && live.some((b) => cover(b.i).includes(j)) ? { ...t, bst: undefined } : t));
  return { tiles, beasts: (s.beasts ?? []).filter((b) => b.dead), beastsPlaced: false };
}

/** The kill: the beast is a carcass now, and its four tiles are free to take. */
export function killBeast(ctx: Context, b: Beast) {
  const s = M(ctx)!;
  b.dead = true; b.hp = 0; mark(s, b, false);
  const first = !(s.trophies ??= []).includes(b.id);
  if (first) s.trophies.push(b.id);
  return first;
}

// ---- art: 16x16, drawn over its four tiles ----
export const BEAST_ART: Record<string, { pal: Record<string, string>; rows: string[] }> = {
  beetle: { pal: { k: '#141210', K: '#2a2a33', s: '#4b4f62', e: '#c4532f', l: '#1c1612' }, rows: ['......l..l......', '.......ll.......', '.....KKKKKK.....', '....KsKKKKsK....', '...KKKKKKKKKK...', '.l.KsKKKKKKsK.l.', '..lKKKKKKKKKKl..', '...KKKKKKKKKK...', '.l.KsKKKKKKsK.l.', '..lKKKKKKKKKKl..', '...KKKKKKKKKK...', '....KKKKKKKK....', '.....KKKKKK.....', '....l......l....', '...l........l...', '................'] },
  centipede: { pal: { r: '#a8452e', R: '#6e2a1a', y: '#f0d36a', l: '#3a1a10' }, rows: ['................', '..l.l.l.l.l.....', '.yRrRrRrRrRrr...', '..l.l.l.l.l.r...', '............R...', '...l.l.l.l.lr...', '..rRrRrRrRrRR...', '..rl.l.l.l.l....', '..R.............', '..rl.l.l.l.l....', '..rRrRrRrRrRr...', '...l.l.l.l.l.Rr.', '..............yy', '................', '................', '................'] },
  toad: { pal: { g: '#6f7d3a', G: '#4f5a28', y: '#d4b23a', k: '#141210', p: '#c9955a' }, rows: ['................', '................', '....yk....yk....', '...gggg..gggg...', '..gggggggggggg..', '.gGggggggggggGg.', '.ggggggggggggggg', 'gggGgggggggGgggg', 'ggggppppppppgggg', '.ggppppppppppgg.', '..gpppppppppg...', '.gg.........gg..', 'gg............gg', '................', '................', '................'] },
  mantis: { pal: { m: '#8fae4a', M: '#5f7a2e', y: '#e8d25a', l: '#3e4a22' }, rows: ['................', '.....y....y.....', '......mmmm......', '.......MM.......', '...mm..mm..mm...', '....mm.mm.mm....', '.....m.mm.m.....', '.......mm.......', '..l...mmmm...l..', '...l.mMMMMm.l...', '.....mmmmmm.....', '..l.mmMMMMmm.l..', '.l..mmmmmmmm..l.', '.....mMMMMm.....', '......mmmm......', '.......mm.......'] },
  wolf: { pal: { p: '#7a5a3a', P: '#4a3424', e: '#f0d36a', l: '#2e2018', s: '#b08a5a' }, rows: ['................', '.l....e..e....l.', '..l..pppppp..l..', '...l.pPsPPp.l...', 'll..lpPsPPpl..ll', '..lllppppppllll.', '.l...lppppl...l.', 'l...l.pppp.l...l', '...l.pPPPPp.l...', '..l.pPPsPPPp.l..', '....pPPsPPPp....', '....pPPsPPPp....', '.....pPsPPp.....', '......pppp......', '................', '................'] },
  molecricket: { pal: { c: '#8a6a48', C: '#5a4230', d: '#c9a070', l: '#3a2a1c' }, rows: ['................', '......dccd......', '..CC..cccc..CC..', '.CCCC.cCCc.CCCC.', '..CCCCccccCCCC..', '.....CccccC.....', '.....cccccc.....', '..l..cCCCCc..l..', '...llcccccclll..', '.....cCCCCc.....', '..l..cccccc..l..', '.ll..cCCCCc..ll.', 'l....cccccc....l', '......cCCc......', '......c..c......', '.....c....c.....'] },
  slug: { pal: { u: '#9a8a6a', U: '#6e624a', s: '#c8d0c8', k: '#2a2420' }, rows: ['................', '................', '....k....k......', '.....u..u.......', '.....uuuu.......', '....uuuuuu......', '....uUUUUu......', '...uuuuuuuu.....', '...uUuUuUuu.....', '...uuuuuuuu.....', '...uuUuUuuu.....', '....uuuuuu......', '....uuuuuu......', '.....uuuu.......', '.....ssss.......', '......ss........'] },
  earwig: { pal: { e: '#8a4a2a', E: '#5a2e1a', y: '#d0a060', l: '#2e1a10' }, rows: ['......l..l......', '.......ll.......', '.......ee.......', '..l...eeee...l..', '...l..eyye..l...', '.l..l.eeee.l..l.', '..l..eEEEEe..l..', '.....eEEEEe.....', '.....eeeeee.....', '.....eEeeEe.....', '......eeee......', '......eEEe......', '......e..e......', '.....e....e.....', '.....e....e.....', '......e..e......'] },
};
/** A carcass is the same shape, picked clean: bone for the light parts, shadow for the dark ones. */
const lum = (h: string) => { const n = parseInt(h.slice(1), 16); return ((n >> 16) & 255) * 0.3 + ((n >> 8) & 255) * 0.59 + (n & 255) * 0.11; };
const boneOf = (h: string) => { const l = lum(h); return l > 110 ? '#e4dbc4' : l > 60 ? '#b8ac92' : l > 35 ? '#8a7f6c' : '#4e463c'; };
export function drawBeast(c: CanvasRenderingContext2D, id: string, X: number, Y: number, dead = false) {
  const a = BEAST_ART[id];
  if (!a) return;
  a.rows.forEach((r, y) => { for (let x = 0; x < 16; x++) { const k = r[x]; if (k === '.') continue; rect(c, X + x, Y + y, 1, 1, dead ? boneOf(a.pal[k]) : a.pal[k]); } });
}
