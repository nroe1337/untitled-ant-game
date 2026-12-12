// Expeditions: send parties to the surface, watch them travel, bring back surface materials.
// Emits "expedition:return" { dest, tile } so the map (if present) can reveal the area.
import type { GameSystem, Context } from '../../core/types';
import { actionButton, el, hoverTip, progressBar, type ActionButton } from '../../core/ui';
import { fmt } from '../../core/resources';
import { fromBalance, upgradeList } from '../../core/upgrades';
import { PAL, blob, rect, setup } from '../../core/pixel';
import { EXPEDITIONS as X, NEST, MAP } from '../../data/balance';
import { canBuyRumour, boughtRumour, rumourPrice, rumourWait, vaultRule, threshold, vaultOf } from '../wonders';

/** What happens to a party on the trail, rolled when it leaves and played out partway (at = share of the trip). */
interface Fate { at: number; lost: number; wipe: boolean; done?: boolean }
interface Party { /** Where on the Map this trip went, as an offset from the nest (a fresh spot each trip). */ at?: [number, number]; dest: string; mules?: number; ants: number; elapsed: number; duration: number; told: number; event?: string; sent?: number; fate?: Fate }
interface ExpState {
  runs: number;
  /** Trail marks ever earned this colony. Unlocks new places and trail upgrades. */
  earned?: number;
  party: number;
  dest: string;
  parties: Party[];
  ups: Record<string, number>;
  /** The place whose trail is marked (true in older saves: any place). */
  marked: boolean | string;
  auto: boolean;
  /** Keep workers back for expeditions between trips, so jobs don't take them. */
  reserve?: boolean;
  /** Mark the trail automatically before each trip, when there is pheromone for it. */
  autoMark?: boolean;
  /** Workers who never came back, this colony. */
  perished?: number;
  /** Where the last party came back from: the quiet trail shows that place. */
  lastDest?: string;
  reserved?: number;
  /** Reserve places still empty after losses on the trail: new idle workers fill them before anything else. */
  short?: number;
  rare: number;
  /** Rumoured places open now: seconds until the trail goes cold, and trips left. */
  rumours?: { id: string; left: number; runs: number }[];
  /** Rumours heard this colony. */
  heard?: number;
  /** The last ordinary destination, to go back to when a rumoured place is used up. */
  homeDest?: string;
  /** Pack mules: majors to send with each party. */
  mules?: number;
  /** legacy single-party saves */
  active?: Party | null;
}
const S = (ctx: Context) => ctx.state.expeditions as ExpState;
const U = X.upgrades;
const lvl = (ctx: Context, id: keyof typeof U) => S(ctx).ups[id] ?? 0;
/** Marks earned so far. Only parties that come home earn them; a lost party adds nothing. */
const earned = (ctx: Context) => S(ctx).earned ?? 0;
/** Marks a trip pays: one per secondsPerMark of the place's base time, so Sure feet and marked trails don't cut it. */
const marksFor = (time: number) => Math.max(1, Math.round(time / X.secondsPerMark));
// Trail upgrades unfold one by one as marks come in ("marks:N" = after N marks earned).
const UPGRADES = fromBalance(U, (ctx, needs) =>
  !needs || (needs.startsWith('marks:') ? earned(ctx) >= Number(needs.slice(6)) : ctx.flags.has(needs)));
/** Soft cap on party size: a base plus some for each Forager's rest dug. */
const partyCap = (ctx: Context) => X.partyCap.base + Math.round(X.partyCap.perRest * Math.sqrt(ctx.state.nest?.built?.rest ?? 0)) + X.partyCap.perChart * (ctx.state.nest?.built?.chartroom ?? 0);
/** Loot multiplier from party size: each worker past the minimum adds lootPerAnt, and past the cap only a share of that. */
const partyMult = (ctx: Context, n: number) => {
  const cap = partyCap(ctx);
  return 1 + (Math.min(n, cap) - X.minParty) * X.lootPerAnt + Math.max(0, n - cap) * X.lootPerAnt * X.partyCap.pastCap;
};

const EVENTS = [
  'The party skirts a beetle the size of a house.',
  'A dewdrop blocks the path. They go around.',
  'One scout finds a crumb and refuses to share.',
  'Shadows pass overhead. The party freezes, then moves on.',
  'They cross a scent trail that is not theirs.',
  'A blade of grass bends under the whole party.',
  'The wind changes. They follow their own trail home.',
  'A worm surfaces beside them, then sinks again.',
  'They wait out a footstep that shakes the ground.',
  'Two workers argue over the way and both are right.',
];

// ---- rumours: rare special places, open for a while and a few trips ----
const RU = X.rumours;
type Dest = { id: string; name: string; time: number; tile: number[]; loss: number; wipe: number; loot: Record<string, number[]>; note?: string; scene?: string };
const destOf = (id: string): Dest => (X.destinations.find((x) => x.id === id) ?? RU.places.find((x) => x.id === id) ?? X.destinations[0]) as unknown as Dest;
const isRumour = (id: string) => RU.places.some((x) => x.id === id);
const openRumours = (ctx: Context) => S(ctx).rumours ?? [];
/** bought: traded for honey (Honey Vault), so no chance roll and no expedition count needed. */
function hearRumour(ctx: Context, bought = false) {
  const s = S(ctx), open = (s.rumours ??= []);
  if (open.length >= RU.max + ctx.mods.get('rumourMax')) return false;
  if (!bought) {
    if (s.runs < RU.afterRuns) return false;
    const chance = (ctx.flags.has('tech:talltales') ? RU.tallTales : RU.chance) * (1 + U.eyes.per * lvl(ctx, 'eyes')) + ctx.mods.get('rumourChance');
    if (Math.random() >= chance) return false;
  }
  const pool = RU.places.filter((p) => !open.some((o) => o.id === p.id));
  if (!pool.length) return false;
  const p = pool[Math.floor(Math.random() * pool.length)];
  const runs = RU.runs + (ctx.flags.has('tech:talltales') ? 1 : 0) + ctx.mods.get('rumourRuns');
  open.push({ id: p.id, left: RU.last, runs });
  s.heard = (s.heard ?? 0) + 1;
  ctx.log(`A rumour: ${p.name}. ${p.note} Open for ${runs} trips before the trail goes cold.`, 'story');
  ctx.announce(p.name, `${p.note} It is on the Surface tab for ${Math.round(RU.last / 60)} minutes and ${runs} trips.`, { small: true, kicker: 'A rumour' });
  ctx.ping('expeditions');
  return true;
}
/** Honey buys news: a passing colony trades a rumour for vault honey. */
const roomForRumour = (ctx: Context) => openRumours(ctx).length < RU.max + ctx.mods.get('rumourMax');
function buyRumour(ctx: Context) {
  if (!canBuyRumour(ctx) || !roomForRumour(ctx)) return;
  if (hearRumour(ctx, true)) boughtRumour(ctx);
}
// ---- pack mules: majors carry for the party ----
const freeMajors = (ctx: Context) => Math.max(0, (ctx.state.jobs?.assigned?.major ?? 0) - (ctx.busy['job:major'] ?? 0));
const mulesOut = (ctx: Context) => S(ctx).parties.reduce((a, p) => a + (p.mules ?? 0), 0);

const onTrail = (ctx: Context) => S(ctx).parties.reduce((a, p) => a + p.ants, 0);
/** A fresh spot for an ordinary place: as far from the nest as the place's own tile, in whichever direction has the most
 *  unexplored ground, so trips to the same kind of place push the fog back in new directions (Nate, Nov 18). */
function spotFor(ctx: Context, d: Dest): [number, number] {
  const tiles = (ctx.state.map as { tiles?: { seen: boolean }[] } | undefined)?.tiles;
  if (isRumour(d.id) || !tiles?.length) return [d.tile[0], d.tile[1]];
  const [nx, ny] = MAP.nest, rad = Math.hypot(d.tile[0], d.tile[1]), C = MAP.cols, R = MAP.rows;
  const spots: { at: [number, number]; fog: number }[] = [];
  for (let k = 0; k < 32; k++) {
    const a = (k / 32) * Math.PI * 2, x = Math.round(nx + Math.cos(a) * rad), y = Math.round(ny + Math.sin(a) * rad);
    if (x < 0 || y < 0 || x >= C || y >= R) continue;
    let fog = 0;
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) { const X2 = x + dx, Y2 = y + dy; if (X2 >= 0 && Y2 >= 0 && X2 < C && Y2 < R && !tiles[Y2 * C + X2]?.seen) fog++; }
    spots.push({ at: [x - nx, y - ny], fog });
  }
  if (!spots.length) return [d.tile[0], d.tile[1]];
  spots.sort((p, q) => q.fog - p.fog);
  const top = spots.filter((p) => p.fog >= spots[0].fog - 2).slice(0, 5);
  return top[Math.floor(Math.random() * top.length)].at;
}
/** Workers away on trails plus any kept in reserve between trips. */
const away = (ctx: Context) => onTrail(ctx) + (S(ctx).reserve ? S(ctx).reserved ?? 0 : 0);
const ready = (ctx: Context) => idle(ctx) + (S(ctx).reserve ? S(ctx).reserved ?? 0 : 0);
const idle = (ctx: Context) => {
  const assigned = Object.values((ctx.state.jobs?.assigned ?? {}) as Record<string, number>).reduce((a, b) => a + b, 0);
  const busy = Object.entries(ctx.busy).filter(([k]) => k !== 'expeditions' && !k.startsWith('job:')).reduce((a, [, b]) => a + b, 0);
  return Math.floor(ctx.res.amt('ant')) - assigned - busy - away(ctx);
};
const maxParties = (ctx: Context) => 1 + U.columns.per * lvl(ctx, 'columns') + ctx.mods.get('expColumns');
const durationOf = (ctx: Context, time: number, marked = false, mules = 0) =>
  time * Math.max(0.3, 1 + U.feet.per * lvl(ctx, 'feet') + ctx.mods.get('expSpeed')) * (marked ? 1 - X.markTrailCut : 1) * (1 + X.packMules.slow * mules);
/** Marking costs more for longer trails, but grows slower than the time it saves, so it always pays off. */
const markCost = (ctx: Context) => {
  const d = destOf(S(ctx).dest);
  return Object.fromEntries(Object.entries(X.markTrailCost).map(([r, n]) => [r, Math.ceil(n * Math.sqrt(d.time / X.destinations[0].time))]));
};
const available = (ctx: Context) => X.destinations.filter((d) => earned(ctx) >= d.unlockMarks);
const frozen = (ctx: Context) => ctx.mods.get('winter') > 0 && ctx.mods.get('winterTrails') <= 0;
/** What a trip to this place brings home, by name only (the numbers vary with the party). */
const brings = (ctx: Context, d: Dest) => {
  const names = [...Object.keys(d.loot).map((r) => ctx.res.get(r).name.toLowerCase()), 'trail marks'];
  return `Brings home ${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}.`;
};
const canSend = (ctx: Context) => !frozen(ctx) && ctx.mods.get('gatesShut') <= 0 && S(ctx).parties.length < maxParties(ctx) && ready(ctx) >= S(ctx).party;

const safetyOf = (ctx: Context) => Math.max(0.1, 1 + U.instinct.per * lvl(ctx, 'instinct'));
const lossOf = (ctx: Context, d: { loss: number }) => d.loss * safetyOf(ctx) * (1 - ctx.mods.get('nurseHeal')) * Math.max(0.1, 1 + ctx.mods.get('expSafety'));
/** Most a bad trip can cost: up to this share of the party (always at least one). */
const maxLost = (party: number) => Math.max(1, Math.round(party * X.lossShare));
const riskText = (r: number, party: number) => {
  const n = maxLost(party);
  return `${fmt(Math.min(1, r) * 100)}% to lose ${n > 1 ? `1 to ${n} workers` : 'a worker'}`;
};
const wipeOf = (ctx: Context, d: { wipe: number }) => d.wipe * safetyOf(ctx) * Math.max(0.1, 1 + U.scouts.per * lvl(ctx, 'scouts')) * Math.max(0.1, 1 + ctx.mods.get('wipeChance'));

/** Why a trip came home short. {n} is "one worker" or "3 workers". */
const LOSSES = [
  'A jumping spider struck from above and took {n}.',
  'A gust of wind scattered the column. They found all but {n}.',
  'A beetle crushed {n} under a leaf.',
  'Raiders from another nest cut off {n}.',
  'A drop of dew trapped {n}.',
  'An antlion pit swallowed {n}.',
  'A bird pecked at the trail and took {n}.',
];
const WIPEOUTS = [
  'A bird found the column.',
  'Rain flooded the trail.',
  'A spider was waiting.',
  'Scouts found only their scent, then nothing.',
  'Another colony took them.',
  'A footstep came down on the trail.',
];

function send(ctx: Context) {
  const st = S(ctx);
  const d = destOf(st.dest);
  const rumour = openRumours(ctx).find((r) => r.id === d.id);
  if (isRumour(d.id) && !rumour) { st.dest = st.homeDest ?? 'grass'; return send(ctx); }
  if (rumour && --rumour.runs <= 0) {
    st.rumours = openRumours(ctx).filter((r) => r !== rumour);
    ctx.bus.emit('rumour:done', { id: d.id });
    st.dest = st.homeDest ?? 'grass';
  }
  const mules = ctx.flags.has('tech:packmules') ? Math.min(st.mules ?? 0, X.packMules.max, freeMajors(ctx)) : 0;
  if (st.autoMark && st.marked !== true && st.marked !== d.id && ctx.res.spend(markCost(ctx))) st.marked = d.id;
  const marked = st.marked === true || st.marked === d.id;
  if (st.reserve) st.reserved = Math.max(0, (st.reserved ?? 0) - st.party); // reserve goes first, idle workers top it up
  // The trip's luck is decided as it sets out; the loss itself happens somewhere along the trail.
  // majors walking with the party guard it: each one makes losses less likely
  const guard = Math.max(0, 1 - X.packMules.guard * mules);
  const wipe = !ctx.mods.get('noWipe') && Math.random() < wipeOf(ctx, d) * guard; // a manned wasp nest: wasps fly escort
  const lost = !wipe && Math.random() < lossOf(ctx, d) * guard ? Math.min(st.party, 1 + Math.floor(Math.random() * maxLost(st.party))) : 0;
  const fate: Fate = { at: 0.25 + Math.random() * 0.5, lost, wipe };
  st.parties.push({ at: spotFor(ctx, d), dest: d.id, mules, ants: st.party, sent: st.party, elapsed: 0, duration: durationOf(ctx, d.time, marked, mules), told: 0, fate });
  ctx.busy['job:major'] = mulesOut(ctx);
  ctx.bus.emit('expedition:send', { dest: d.id, marked, ants: st.party });
  if (marked) { if (!st.autoMark) ctx.log('Fresh pheromone marks the way. The party moves quickly.', 'info'); st.marked = false; }
  ctx.busy.expeditions = away(ctx);
}

/** Play out a party's fate partway along the trail: workers vanish from the column, or the whole column does. */
function befall(ctx: Context, p: Party) {
  const s = S(ctx), f = p.fate!;
  f.done = true;
  const d = destOf(p.dest);
  const place = d.name.toLowerCase();
  const n = f.wipe ? p.ants : Math.min(f.lost, p.ants);
  if (!n) return;
  ctx.res.add('ant', -n);
  s.perished = (s.perished ?? 0) + n;
  p.ants -= n;
  // with Reserve workers on, idle workers step in for the ones lost so the next party is still full
  if (s.reserve) {
    const k = Math.max(0, Math.min(n, idle(ctx)));
    s.reserved = (s.reserved ?? 0) + k;
    s.short = Math.min(s.party, (s.short ?? 0) + n - k);
  }
  if (f.wipe) {
    const why = WIPEOUTS[Math.floor(Math.random() * WIPEOUTS.length)];
    ctx.log(`The party to ${place} is gone. ${why} ${n} workers lost.`, 'warn');
    ctx.bus.emit('expedition:wipe', { dest: d.id, ants: n });
  } else {
    const who = n === 1 ? 'one worker' : `${n} workers`;
    const why = LOSSES[Math.floor(Math.random() * LOSSES.length)].replace('{n}', who);
    ctx.log(`${why} The rest of the party to ${place} presses on.`, 'warn');
  }
  ctx.busy.expeditions = away(ctx);
}

function finish(ctx: Context, p: Party) {
  const s = S(ctx);
  const d = destOf(p.dest);
  s.lastDest = p.dest;
  ctx.busy['job:major'] = mulesOut(ctx); // the mules are home (the party has left the list already)
  // a party lost on the trail still holds its column until its time is up
  ctx.ping('expeditions');
  if (p.ants <= 0) { s.runs += 1; return; } // a wiped party earns no marks
  const mult = partyMult(ctx, p.ants) * (1 + U.mandibles.per * lvl(ctx, 'mandibles') + ctx.mods.get('expLoot'));
  // majors carry what workers can't: the rare things (amber, royal sugar, beetle ivory)
  const heavy = 1 + X.packMules.rare * (p.mules ?? 0);
  const got: string[] = [];
  for (const [rid, [lo, hi]] of Object.entries(d.loot)) {
    const n = Math.round((lo + Math.random() * (hi - lo)) * mult * (X.packMules.rareIds.includes(rid) ? heavy : 1));
    if (n > 0) { ctx.res.lump(rid, n); got.push(`${n} ${ctx.res.get(rid).name.toLowerCase()}`); }
  }
  const marks = marksFor(d.time);
  const before = earned(ctx);
  s.earned = before + marks;
  ctx.res.lump('trailmark', marks);
  got.push(`${marks} trail mark${marks === 1 ? '' : 's'}`);
  if (Math.random() < X.rareChance * (1 + U.eyes.per * lvl(ctx, 'eyes')) * heavy) {
    ctx.res.add('amber', 1); s.rare += 1;
    ctx.log('Among the haul: a bead of amber with something tiny trapped inside.');
  }
  s.runs += 1;
  ctx.log(`The party returns from ${d.name.toLowerCase()} with ${got.join(', ')}.` + (p.mules ? ` ${p.mules} major${p.mules > 1 ? 's' : ''} guarded the column and carried the rare finds.` : ''));
  if (isRumour(d.id) && !openRumours(ctx).some((r) => r.id === d.id) && !s.parties.some((q) => q.dest === d.id)) ctx.log(`${d.name} is picked clean.`, 'info');
  if (!isRumour(d.id)) hearRumour(ctx);
  const sent = p.sent ?? p.ants;
  ctx.bus.emit('expedition:return', { dest: d.id, tile: p.at ?? d.tile, ants: sent, lost: sent - p.ants });
  const next = X.destinations.find((x) => x.unlockMarks > before && x.unlockMarks <= s.earned!);
  if (next) ctx.log(`Scouts mention a new place: ${next.name.toLowerCase()}.`, 'info');
  if (s.runs >= X.rivalAfterRuns && !ctx.flags.has('rival')) {
    ctx.flags.add('rival');
    ctx.log('A returning scout is shaking. To the east, a foreign colony. Many of them.', 'warn');
  }
}

export const expeditions: GameSystem = {
  id: 'expeditions',

  init(ctx) {
    ctx.res.define({ id: 'twig', name: 'Twigs', cap: NEST.baseMaterialCap.twig, order: 20, integer: true, group: 'Surface' });
    ctx.res.define({ id: 'fibre', name: 'Grass fibre', cap: NEST.baseMaterialCap.fibre, order: 20.5, integer: true, group: 'Surface' });
    ctx.res.define({ id: 'pebble', name: 'Pebbles', cap: NEST.baseMaterialCap.pebble, order: 20.6, integer: true, group: 'Surface' });
    ctx.res.define({ id: 'seed', name: 'Seeds', cap: NEST.baseMaterialCap.seed, order: 21, integer: true, group: 'Surface' });
    ctx.res.define({ id: 'resin', name: 'Resin', cap: NEST.baseMaterialCap.resin, order: 22, integer: true, group: 'Surface' });
    ctx.res.define({ id: 'amber', name: 'Amber', order: 24, integer: true, stepped: true, group: 'Surface' });
    ctx.res.define({ id: 'sugar', name: 'Royal sugar', order: 25, integer: true, stepped: true, group: 'Surface' });
    ctx.res.define({ id: 'ivory', name: 'Beetle ivory', order: 26, integer: true, stepped: true, group: 'Surface' });
    ctx.res.define({ id: 'trailmark', name: 'Trail marks', order: 50, integer: true, stepped: true, group: 'Marks' });
    ctx.state.expeditions = { runs: 0, party: X.minParty, dest: 'grass', parties: [], ups: {}, marked: false, auto: true, rare: 0, earned: 0 } satisfies ExpState;
    ctx.bus.on('loaded', () => {
      const s = S(ctx);
      if (s.active) { s.parties = [s.active]; s.active = null; }
      s.parties ??= [];
      ctx.busy.expeditions = away(ctx);
    });
  },

  isUnlocked: (ctx) => ctx.flags.has('surface'),

  tick(ctx, dt) {
    const s = S(ctx);
    if (s.rumours?.length) {
      for (const r of s.rumours) r.left -= dt;
      for (const r of s.rumours.filter((x) => x.left <= 0)) ctx.log(`The trail to ${destOf(r.id).name.toLowerCase()} goes cold.`, 'info');
      s.rumours = s.rumours.filter((x) => x.left > 0);
      if (isRumour(s.dest) && !s.rumours.some((r) => r.id === s.dest)) s.dest = s.homeDest ?? 'grass';
    }
    ctx.busy['job:major'] = mulesOut(ctx);
    for (const p of [...s.parties]) {
      p.elapsed += dt;
      const quarter = Math.floor((p.elapsed / p.duration) * 4);
      if (quarter > p.told && quarter < 4) { p.told = quarter; p.event = EVENTS[Math.floor(Math.random() * EVENTS.length)]; }
      if (p.fate && !p.fate.done && p.elapsed >= p.fate.at * p.duration) befall(ctx, p);
      if (p.elapsed >= p.duration) {
        s.parties.splice(s.parties.indexOf(p), 1);
        const before = Math.floor(ctx.res.amt('ant'));
        finish(ctx, p);
        if (s.reserve) s.reserved = (s.reserved ?? 0) + Math.max(0, p.ants - (before - Math.floor(ctx.res.amt('ant'))));
        if (lvl(ctx, 'memory') && s.auto && canSend(ctx)) send(ctx);
      }
    }
    if (s.reserve && s.short) {
      // places lost on the trail are filled by the next idle workers, before the default job takes them
      const k = Math.max(0, Math.min(s.short, idle(ctx)));
      s.reserved = (s.reserved ?? 0) + k;
      s.short -= k;
    }
    if (s.reserve) {
      // starvation or raids can leave fewer workers than are held back
      const others = Object.entries(ctx.busy).filter(([k]) => k !== 'expeditions' && !k.startsWith('job:')).reduce((a, [, b]) => a + b, 0);
      const assigned = Object.values((ctx.state.jobs?.assigned ?? {}) as Record<string, number>).reduce((a, b) => a + b, 0);
      s.reserved = Math.max(0, Math.min(s.reserved ?? 0, Math.floor(ctx.res.amt('ant')) - onTrail(ctx) - others - assigned));
    } else { s.reserved = 0; s.short = 0; }
    ctx.busy.expeditions = away(ctx);
  },

  panel: (() => {
    let sendBtn: ActionButton, markBtn: ActionButton, partyEl: HTMLElement, capEl: HTMLElement, destSel: HTMLSelectElement, statusEl: HTMLElement;
    let viewer: HTMLCanvasElement, captions: HTMLElement, autoBox: HTMLInputElement, autoWrap: HTMLElement, ledger: HTMLElement;
    let markBox: HTMLInputElement, markWrap: HTMLElement;
    let reserveBox: HTMLInputElement, reserveWrap: HTMLElement, reserveCount: HTMLElement;
    let rumourList: HTMLElement, rumourBox: HTMLElement, buyBtn: HTMLButtonElement, buyNote: HTMLElement, mulesEl: HTMLElement, mulesRow: HTMLElement;
    let nextBox: HTMLElement, nextTxt: HTMLElement; const nextBar = progressBar();
    let bonusEl: HTMLElement, partyHint: HTMLElement, idleEl: HTMLElement, upsHead: HTMLElement;
    let ups: ReturnType<typeof upgradeList>;
    const bars: ReturnType<typeof progressBar>[] = [];
    return {
      title: 'Surface',
      group: 'World',
      mount(root, ctx) {
        const s = S(ctx);
        partyEl = el('span.count', { style: 'display: inline-block; font-variant-numeric: tabular-nums; min-width: 3ch; text-align: center' });
        capEl = el('span.muted', { style: 'display: inline-block; font-variant-numeric: tabular-nums; min-width: 6ch', title: "The most workers a party can take. Forager\'s rests and Chart rooms raise it." });
        destSel = el('select', { id: 'exp-dest' }) as HTMLSelectElement;
        destSel.addEventListener('change', () => { s.dest = destSel.value; if (!isRumour(s.dest)) s.homeDest = s.dest; });
        rumourList = el('div.rumours');
        buyBtn = el('button.ghost', { type: 'button', onclick: () => buyRumour(ctx) }) as HTMLButtonElement;
        buyNote = el('span.muted');
        rumourBox = el('div.section', { hidden: true }, el('h3', {}, 'Rumours'), rumourList, el('div.row', {}, buyBtn, buyNote));
        mulesEl = el('span.count');
        const mule = (d: number) => el('button.small', { type: 'button', onclick: () => { s.mules = Math.max(0, Math.min(X.packMules.max, (s.mules ?? 0) + d)); } }, d > 0 ? '+' : '−');
        mulesRow = el('div.row', { hidden: true, title: `Each major guards the party (${X.packMules.guard * 100}% less chance of losing workers or the whole party) and carries rare finds (${X.packMules.rare * 100}% more amber, royal sugar and beetle ivory), but slows it ${X.packMules.slow * 100}%. They never fall on the trail.` },
          el('span', {}, 'Pack mules (majors)'), mule(-1), mulesEl, mule(1));
        const party = (d: number) => el('button.small', { type: 'button', onclick: (e: MouseEvent) => {
          const step = e.shiftKey ? d * 5 : d;
          s.party = Math.max(X.minParty, Math.min(s.party + step, partyCap(ctx), Math.max(X.minParty, ready(ctx))));
        }, title: 'Shift-click moves 5.' }, d > 0 ? '+' : '−');
        sendBtn = actionButton({
          ctx, label: 'Send expedition',
          desc: () => 'Idle workers leave the nest and come back with whatever they find. Not all of them come back.\n' +
            (() => { const d = destOf(S(ctx).dest);
              return `Risk each trip to ${d.name.toLowerCase()}: ${riskText(lossOf(ctx, d), S(ctx).party)}, ${fmt(wipeOf(ctx, d) * 100)}% to lose the whole party. Farther places are more dangerous.`; })(),
          enabled: canSend, onBuy: (c) => send(c),
        });
        markBtn = actionButton({
          ctx, label: () => (S(ctx).marked ? 'Trail marked' : 'Mark the trail'), costs: () => markCost(ctx),
          desc: () => {
            const d = destOf(S(ctx).dest);
            return `Lay pheromone along the way. The next expedition to ${d.name.toLowerCase()} is ${Math.round(X.markTrailCut * 100)}% shorter. ` +
              'Longer trails take more pheromone to mark.';
          },
          enabled: (c) => !S(c).marked && !S(c).autoMark && !S(c).parties.length, onBuy: (c) => { S(c).marked = S(c).dest; },
        });
        statusEl = el('p.muted');
        captions = el('div.captions');
        viewer = el('canvas.viewer', { width: 320, height: 40, 'aria-label': 'Your expeditions on the trail' }) as HTMLCanvasElement;
        autoBox = el('input', { type: 'checkbox', id: 'exp-auto' }) as HTMLInputElement;
        autoBox.addEventListener('change', () => { s.auto = autoBox.checked; });
        autoWrap = el('label', { for: 'exp-auto', style: 'margin-left: 16px' }, autoBox, ' Send again on return');
        markBox = el('input', { type: 'checkbox', id: 'exp-automark' }) as HTMLInputElement;
        markBox.addEventListener('change', () => { s.autoMark = markBox.checked; });
        markWrap = el('label', { for: 'exp-automark', title: 'Mark the trail before every trip, whenever you have the pheromone for it.' }, markBox, ' Mark every trip');
        reserveBox = el('input', { type: 'checkbox', id: 'exp-reserve' }) as HTMLInputElement;
        reserveBox.addEventListener('change', () => { s.reserve = reserveBox.checked; if (!s.reserve) { s.reserved = 0; s.short = 0; } });
        reserveWrap = el('label', { for: 'exp-reserve', style: 'white-space: nowrap', title: "Workers who come back from a trip wait for the next one instead of going idle, so jobs can't take them. Workers lost on the trail are replaced by idle workers, and by new workers as they hatch, before the default job gets any." },
          reserveBox, ' reserve workers', reserveCount = el('span.muted', { style: 'margin-left: 4px; display: inline-block; font-variant-numeric: tabular-nums; min-width: 11ch' }));
        ledger = el('div.ledger');
        ups = upgradeList(ctx, () => S(ctx).ups, UPGRADES, { research: true });
        hoverTip(destSel, () => { const d = destOf(S(ctx).dest); return d ? [brings(ctx, d), ...(isRumour(d.id) ? ['A rumoured place: only a few trips before it is picked clean.'] : [])] : []; });
        nextTxt = el('span');
        nextBox = el('div.nextplace', { title: 'Trail marks open new, richer places.' }, nextTxt, nextBar.root);
        partyHint = el('p.muted');
        idleEl = el('strong', { style: 'display: inline-block; font-variant-numeric: tabular-nums; min-width: 3ch' });
        upsHead = el('h3', {}, 'Trail upgrades');
        root.append(
          el('p.flavor', {}, 'Above the nest the world is enormous. Send parties out and see what they bring home.'),
          rumourBox,
          nextBox,
          el('div.row', {}, el('label', { for: 'exp-dest' }, 'Destination'), destSel),
          el('div.row', {}, el('span', {}, 'Party size'), party(-1), partyEl, party(1), capEl, bonusEl = el('span.muted', { style: 'display: inline-block; font-variant-numeric: tabular-nums; min-width: 9ch', title: `Each worker past ${X.minParty} adds ${Math.round(X.lootPerAnt * 100)}% loot.` }), el('span', { title: 'Workers with no job, free to go.' }, 'Idle: ', idleEl), reserveWrap),
          mulesRow,
          el('div.row', {}, sendBtn.root, markBtn.root, markWrap, autoWrap),
          el('div.viewerwrap', {}, viewer, captions),
          statusEl,
          partyHint,
          ledger,
          upsHead,
          ups.root,
        );
      },
      update(_root, ctx) {
        const s = S(ctx);
        const opts: Dest[] = [...(available(ctx) as unknown as Dest[]), ...openRumours(ctx).map((r) => destOf(r.id))];
        const label = (d: Dest) => `${isRumour(d.id) ? '★ ' : ''}${d.name} (${fmtTime(durationOf(ctx, d.time))})`;
        const okey = opts.map((d) => d.id).join() + label(opts[0]);
        if (destSel.dataset.key !== okey) {
          destSel.dataset.key = okey;
          destSel.replaceChildren(...opts.map((d) => el('option', isRumour(d.id) ? { value: d.id, class: 'rumour', title: brings(ctx, d) } : { value: d.id, title: brings(ctx, d) }, label(d))));
        }
        if (destSel.value !== s.dest) destSel.value = s.dest;
        destSel.classList.toggle('rumour', isRumour(s.dest));
        // the rumour board
        const rs = openRumours(ctx);
        // Honey buys news (Honey Vault threshold)
        const honey = ctx.state.wonders?.pick === 'vault';
        rumourBox.hidden = !rs.length && !(s.heard ?? 0) && !honey;
        buyBtn.parentElement!.hidden = !honey;
        if (honey) {
          const need = threshold(ctx, 'rumour'), wait = rumourWait(ctx);
          buyBtn.textContent = `Buy a rumour (${fmt(rumourPrice(ctx))} honey)`;
          buyBtn.disabled = !canBuyRumour(ctx) || !roomForRumour(ctx);
          buyNote.textContent = !vaultRule(ctx, 'rumour') ? ` The vault needs ${need.toLocaleString('en-US')} honey first (it holds ${fmt(vaultOf(ctx, 'food'))}).`
            : wait > 0 ? ` A passing colony comes by again in ${fmtTime(wait / ctx.speed)}.`
            : !roomForRumour(ctx) ? ` At most ${RU.max + ctx.mods.get('rumourMax')} rumours at once.` : ' A passing colony trades news of a special place.';
        }
        const rkey = rs.map((r) => r.id + r.runs + Math.ceil(r.left / ctx.speed / 60)).join() + s.dest;
        if (rumourList.dataset.key !== rkey) {
          rumourList.dataset.key = rkey;
          rumourList.replaceChildren(...(rs.length ? rs.map((r) => {
            const d = destOf(r.id);
            const go = el('button.ghost', { type: 'button', disabled: s.dest === r.id, onclick: () => { s.dest = r.id; } }, s.dest === r.id ? 'Chosen' : 'Go there');
            return el('div.rumourrow', {},
              el('div', {}, el('strong.rumour', {}, d.name), el('span.muted', {}, ` ${d.note ?? ''}`)),
              el('div.muted', {}, `${r.runs} trip${r.runs > 1 ? 's' : ''} left, the trail goes cold in ${fmtTime(r.left / ctx.speed)}. Finds: ` +
                Object.keys(d.loot).map((k) => ctx.res.get(k).name.toLowerCase()).join(', ') + '.'), go);
          }) : [el('p.muted', {}, 'No rumours right now. Parties hear of special places now and then.')]));
        }
        // pack mules
        mulesRow.hidden = !ctx.flags.has('tech:packmules');
        mulesEl.textContent = String(s.mules ?? 0);
        partyEl.textContent = String(s.party);
        capEl.textContent = `of ${partyCap(ctx)}`;
        capEl.classList.toggle('bad', s.party > partyCap(ctx));
        idleEl.textContent = String(Math.max(0, idle(ctx)));
        const dest = destOf(s.dest);
        bonusEl.textContent = s.party > X.minParty ? ` +${Math.round((partyMult(ctx, s.party) - 1) * 100)}% loot` : '';
        {
          const n = X.destinations.find((d) => d.unlockMarks > earned(ctx)), prev = [...X.destinations].reverse().find((d) => d.unlockMarks <= earned(ctx));
          nextBox.hidden = !n;
          if (n) {
            nextTxt.replaceChildren('Next place: ', el('strong', {}, n.name), `, at ${n.unlockMarks} total trail marks (${earned(ctx)}).`);
            nextBar.set((earned(ctx) - (prev?.unlockMarks ?? 0)) / (n.unlockMarks - (prev?.unlockMarks ?? 0)));
          }
        }
        if (s.party > partyCap(ctx)) s.party = Math.max(X.minParty, partyCap(ctx)); // the cap is hard (Nate, Nov 18)
        partyHint.textContent = (s.party < partyCap(ctx) && 'twig' in dest.loot
              ? `Short on twigs? Bigger parties bring home far more. Forager's rests and Chart rooms raise the cap.`
              : '');
        sendBtn.update(ctx); markBtn.update(ctx);
        autoWrap.hidden = !lvl(ctx, 'memory');
        autoBox.checked = s.auto;
        reserveBox.checked = !!s.reserve;
        markBox.checked = !!s.autoMark;
        reserveCount.textContent = s.reserve ? ` (${s.reserved ?? 0} waiting${s.short ? `, ${s.short} to fill` : ''})` : '';

        // one caption + bar per party
        while (bars.length < s.parties.length) bars.push(progressBar());
        captions.replaceChildren(...(s.parties.length ? s.parties.map((p, i) => {
          const d = destOf(p.dest);
          bars[i].set(p.elapsed / p.duration);
          return el('div.caption', {},
            el('span', {}, p.ants <= 0
              ? `No word from the party to ${d.name.toLowerCase()}. The column clears in ${fmtTime((p.duration - p.elapsed) / ctx.speed)}.`
              : `${p.ants} workers to ${d.name.toLowerCase()}, ${p.elapsed / p.duration < 0.5 ? 'outbound' : 'returning'}. ${fmtTime((p.duration - p.elapsed) / ctx.speed)} left.`),
            bars[i].root,
            p.event ? el('span.muted', {}, p.event) : null);
        }) : [el('div.caption', {}, el('span.muted', {}, 'The trail is quiet.'))]));

        statusEl.textContent = frozen(ctx) ? 'Winter: the trails are frozen. Parties wait for spring.' : ctx.mods.get('gatesShut') > 0 ? 'The gates are shut. Parties wait until you open them (Nest tab).' : !canSend(ctx) && s.parties.length < maxParties(ctx)
          ? `Need ${s.party} idle workers. Take some off their jobs.`
          : s.parties.length >= maxParties(ctx) ? 'Every column is out on the trail.' : '';
        ledger.replaceChildren(...[
          ['Expeditions so far', String(s.runs)],
          ['Workers lost on the trail', String(s.perished ?? 0)],
          ['Columns', `${s.parties.length} of ${maxParties(ctx)} out`],
          ['Party cap', `${partyCap(ctx)} (soft)`],
          ['Loot bonus', `+${fmt(((1 + U.mandibles.per * lvl(ctx, 'mandibles') + ctx.mods.get('expLoot')) * partyMult(ctx, s.party) - 1) * 100)}%`],
          ['Trail marks earned', String(earned(ctx))],
          ['Next destination', (() => { const n = X.destinations.find((d) => d.unlockMarks > earned(ctx)); return n ? `${earned(ctx)}/${n.unlockMarks} marks` : 'all found'; })()],
          ['Rare finds', String(s.rare)],
        ].map(([k, v]) => el('div', {}, el('span.muted', {}, k), el('span', {}, v))));
        upsHead.hidden = !ups.update(ctx);
        drawTrail(viewer, s.parties, s.lastDest, ctx.mods.get('fordTier'));
      },
    };
  })(),
};

function fmtTime(sec: number) {
  sec = Math.max(0, Math.ceil(sec));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60), r = sec % 60;
  return r ? `${m}m ${r}s` : `${m}m`;
}

// ---- the watchable trail: one flat lane per party, with scenery for each place ----
type Scene = { sky: string; ground: string; draw: (c: CanvasRenderingContext2D, y0: number, W: number, near: (i: number, gap: number) => number, far: (i: number, gap: number) => number) => void };
const GROUND = 32; // y of the ground line inside a 40px lane
const SCENES: Record<string, Scene> = {
  grass: { sky: PAL.bg, ground: PAL.grass, draw(c, y0, W, near) {
    for (let i = 0; i < 40; i++) {
      const x = near(i, 53), h = 6 + ((i * 17) % 18);
      rect(c, x, y0 + GROUND - h, 2, h, PAL.grass);
      if (i % 7 === 0) rect(c, x + 6, y0 + GROUND - 4, 6, 4, PAL.stone);
    }
  } },
  leaf: { sky: '#16140f', ground: '#3a3a22', draw(c, y0, W, near, far) {
    for (let i = 0; i < 8; i++) blob(c, far(i, 70), y0 + 6, 22, 5, i % 2 ? '#5a4a22' : '#4a3d1c'); // the old leaf overhead
    for (let i = 0; i < 24; i++) {
      const x = near(i, 61);
      if (i % 3 === 0) blob(c, x, y0 + GROUND - 1, 7, 2, i % 2 ? '#7a5a2a' : '#6a4a22'); // fallen leaves
      else rect(c, x, y0 + GROUND - 8 - (i % 5) * 2, 2, 8 + (i % 5) * 2, '#3a3a22');
    }
  } },
  stump: { sky: '#17130f', ground: '#3a2a1c', draw(c, y0, W, near, far) {
    for (let i = 0; i < 6; i++) { const x = far(i, 90); rect(c, x, y0, 26, GROUND, '#2e2216'); rect(c, x + 4, y0, 2, GROUND, '#3a2c1c'); rect(c, x + 16, y0, 1, GROUND, '#3a2c1c'); }
    for (let i = 0; i < 18; i++) {
      const x = near(i, 67);
      if (i % 3 === 0) { rect(c, x + 2, y0 + GROUND - 6, 2, 6, '#c9b89a'); blob(c, x + 3, y0 + GROUND - 7, 5, 2, '#a0522d'); } // mushrooms
      else rect(c, x, y0 + GROUND - 3, 10, 3, '#4a3626'); // bark chips
    }
  } },
  stream: { sky: '#121516', ground: '#3a3a2a', draw(c, y0, W, near, far) {
    for (let i = 0; i < 30; i++) { const x = far(i, 41), h = 14 + ((i * 13) % 14); rect(c, x, y0 + GROUND - h, 1, h, '#4a5a2a'); rect(c, x - 1, y0 + GROUND - h, 3, 4, '#5a4a2a'); } // reeds
    rect(c, 0, y0 + GROUND + 3, W, 5, PAL.water);
    for (let i = 0; i < 20; i++) rect(c, near(i, 37), y0 + GROUND + 4 + (i % 2), 4, 1, '#4a6a7a'); // ripples
  } },
  patio: { sky: '#151514', ground: '#5d5b57', draw(c, y0, W, near, far) {
    for (let i = 0; i < 7; i++) { const x = far(i, 64); rect(c, x, y0 + 14, 40, GROUND - 14, '#3a3936'); rect(c, x, y0 + 14, 40, 2, '#4a4946'); } // the step of the next stone
    for (let i = 0; i < 16; i++) {
      const x = near(i, 46);
      rect(c, x, y0 + GROUND, 2, 8, '#3a3936'); // cracks between the stones
      if (i % 4 === 1) { rect(c, x + 1, y0 + GROUND - 5, 1, 5, PAL.grass); rect(c, x - 1, y0 + GROUND - 3, 2, 1, PAL.grass); } // weeds in the cracks
    }
  } },
  hedge: { sky: '#101410', ground: '#2e3a22', draw(c, y0, W, near, far) {
    for (let i = 0; i < 10; i++) { const x = far(i, 48); blob(c, x, y0 + 12, 20, 14, i % 2 ? '#2a3a20' : '#24331c'); }
    for (let i = 0; i < 20; i++) {
      const x = near(i, 59);
      if (i % 2) rect(c, x, y0 + GROUND - 2, 12, 1, '#5a4228'); // twigs
      else blob(c, x, y0 + GROUND - 3, 3, 2, '#3d4a2a');
    }
  } },
};

const TRAILMARK = '#a69be6'; // the trail mark colour used in text
const CARRY = [PAL.food, PAL.seed, '#b8966a']; // crumbs, seeds and twig bits carried home

/** raft: the Dew Ford's Leaf rafts tier (0-3): the party rides leaves, bigger ones at each tier. */
function drawTrail(cv: HTMLCanvasElement, parties: Party[], lastDest?: string, raft = 0) {
  const LANE = 40;
  const H = LANE * Math.max(1, parties.length);
  if (cv.height !== H) cv.height = H;
  const c = setup(cv);
  const W = cv.width;
  const t = performance.now() / 1000;
  rect(c, 0, 0, W, H, PAL.bg);
  const lanes = parties.length ? parties : [null];
  lanes.forEach((p, li) => {
    const y0 = li * LANE;
    const prog = p ? Math.min(1, p.elapsed / p.duration) : 0;
    // the ground slides past the ants: away from home on the way out, back toward home on the way back
    // (distance from home, so it turns smoothly at the halfway point and keeps moving on long trips)
    const fromHome = p ? Math.min(p.elapsed, p.duration - p.elapsed) : 0;
    const scroll = Math.floor(fromHome * 4 + (fromHome / (p?.duration || 1)) * 1200);
    const wrapX = (x: number) => ((x % (W + 40)) + W + 40) % (W + 40) - 20;
    const near = (i: number, gap: number) => wrapX(i * gap + li * 17 - scroll);
    const far = (i: number, gap: number) => wrapX(i * gap + li * 11 - Math.floor(scroll / 2)); // background drifts slower
    const id = p?.dest ?? lastDest ?? 'grass';
    const scene = SCENES[id] ?? SCENES[destOf(id).scene ?? 'grass'] ?? SCENES.grass;
    rect(c, 0, y0, W, LANE, scene.sky);
    rect(c, 0, y0 + GROUND, W, LANE - GROUND, scene.ground);
    scene.draw(c, y0, W, near, far);
    if (!p) return;
    const out = prog < 0.5;
    const base = out ? 40 + prog * 2 * 200 : 240 - (prog - 0.5) * 2 * 200;
    // a big party walks as a column several abreast; on the way home each ant carries a crumb of loot
    const shown = Math.min(p.ants, 48);
    const rows = shown > 24 ? 3 : shown > 10 ? 2 : 1;
    for (let i = 0; i < shown; i++) {
      const row = i % rows, col = Math.floor(i / rows);
      const x = base - (out ? 1 : -1) * (col * 7 + row * 3);
      const y = y0 + GROUND - 3 + row * 3; // back row on the ground line, nearer rows lower down the ground band, so none float
      const bob = Math.floor(t * 8 + i) % 2;
      if (raft && row === rows - 1) { // a leaf under each ant of the bottom row; at III the lead leaf has a sail
        rect(c, x - 1, y + 2, 6 + raft, 1, '#6f9a3a');
        if (raft > 1) rect(c, x, y + 3, 4 + raft, 1, '#557a2c');
      }
      if (raft > 2 && i === 0) { rect(c, x + 1, y - 8, 1, 6, '#b8966a'); rect(c, x + 2, y - 8, 3, 4, PAL.bone); }
      rect(c, x, y - bob, 4, 2, PAL.bone);
      rect(c, x + (out ? 4 : -1), y - 1 - bob, 1, 1, PAL.bone);
      if (i === 0) { // the lead ant holds the trail mark, both ways
        const mx = out ? x + 5 : x - 3;
        rect(c, mx, y - 2 - bob, 2, 3, TRAILMARK);
        rect(c, mx, y - 2 - bob, 1, 1, '#d4ccff');
      } else if (!out) rect(c, x - 2, y - 1 - bob, 2, 2, CARRY[i % CARRY.length]);
    }
  });
}
