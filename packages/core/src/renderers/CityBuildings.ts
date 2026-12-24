import type * as THREE from 'three';
import { chamfer, CityKit, ngon, PART, place, square, type P2, type P3 } from './CityKit';

/**
 * The neon city's building types. A district keeps one type, so its category is
 * readable from the skyline; the project path seeds every variation inside it.
 *
 * Contract: walls rise to exactly `height` (height encodes priority), only
 * masts and lights go above it, and nothing leaves the footprint's corner circle.
 */

export const BUILDING_TYPES = [
  'twist', 'twin', 'capsule', 'reactor', 'blade', 'hive', 'shard', 'lab', 'stack', 'gate',
] as const;
export type BuildingType = (typeof BUILDING_TYPES)[number];

const CATEGORY_TYPE: Record<string, BuildingType> = {
  'web-apps': 'twist',
  content: 'twin',
  'desktop-apps': 'capsule',
  infrastructure: 'reactor',
  trading: 'blade',
  'obsidian-plugins': 'hive',
  visualization: 'shard',
  art: 'shard',
  research: 'lab',
  personal: 'stack',
};

export interface CityBuildingInput {
  path: string;
  category: string;
  width: number;
  height: number;
  depth: number;
  critical?: boolean;
}

export interface CityBuilding {
  type: BuildingType;
  geometry: THREE.BufferGeometry;
  /** Line segments for the glowing outline. */
  outline: THREE.BufferGeometry;
  floors: number;
  /** Tip of the mast, where a warning light sits. */
  beacon: P3;
}

function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  return h >>> 0;
}

type Random = () => number;
function random(seed: number): Random {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Unknown categories get a stable type of their own, so custom districts differ too. */
export function buildingTypeFor(category: string): BuildingType {
  return Object.prototype.hasOwnProperty.call(CATEGORY_TYPE, category)
    ? CATEGORY_TYPE[category]
    : BUILDING_TYPES[hash(category) % BUILDING_TYPES.length];
}

interface Site {
  kit: CityKit;
  /** Half the footprint. */
  r: number;
  h: number;
  rand: Random;
  /** Sign used on this building faces the default camera, which looks along -z. */
  between(lo: number, hi: number): number;
}

/** Where rooftop equipment may stand: center, deck height and safe radius. */
interface Roof { x: number; z: number; y: number; r: number }

// ------------------------------------------------------------ Shared details

/** Tall flag sign on brackets, turned to face the street. */
function bladeSign({ kit }: Site, x: number, y: number, z: number, height: number, width = 0.46): void {
  kit.box(x, y, z, width, height, 0.1, { part: PART.SIGN, cap: PART.STRUCT });
  kit.box(x, y - 0.06, z, width + 0.08, 0.06, 0.16, { part: PART.STRUCT });
  kit.box(x, y + height, z, width + 0.08, 0.06, 0.16, { part: PART.STRUCT });
}

/** Screen on the front face, framed in metal. */
function screen({ kit }: Site, x: number, y: number, z: number, width: number, height: number): void {
  kit.box(x, y - 0.07, z, width + 0.14, height + 0.14, 0.08, { part: PART.STRUCT });
  kit.box(x, y, z + 0.05, width, height, 0.06, { part: PART.SIGN, cap: PART.STRUCT });
}

function ring({ kit }: Site, points: readonly P2[], y: number, thickness: number, part: 1 | 2 = PART.NEON): void {
  points.forEach(([x, z], i) => {
    const [nx, nz] = points[(i + 1) % points.length];
    kit.beam([x, y, z], [nx, y, nz], thickness, part);
  });
}

/** Lobby, entrance and street lights: what the building stands on. */
function podium(site: Site, height: number, half = site.r * 0.96): void {
  const { kit, r } = site;
  const base = chamfer(half, half * 0.22);
  kit.prism(base, place(base, 0, 0, 0.94), 0, height, { outline: true });
  ring(site, place(base, 0, 0, 0.965), height, 0.07);
  // Entrance: a lit doorway under a canopy, facing the camera.
  kit.box(0, 0, half * 0.97, half * 0.5, height * 0.62, 0.12, { part: PART.LAMP });
  kit.box(0, height * 0.66, half * 0.99, half * 0.72, 0.07, 0.32, { part: PART.STRUCT });
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    const x = sx * r * 0.97, z = sz * r * 0.97;
    kit.box(x, 0, z, 0.1, 0.72, 0.1, { part: PART.STRUCT });
    kit.box(x, 0.72, z, 0.15, 0.1, 0.15, { part: PART.LAMP });
  }
}

/** Lattice antenna with crossbars and a red tip. Returns the tip. */
function antenna({ kit, rand }: Site, x: number, y: number, z: number, height: number): P3 {
  const foot = 0.16;
  const waist = y + height * 0.55;
  for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
    kit.beam([x + sx * foot, y, z + sz * foot], [x, waist, z], 0.045);
  }
  kit.beam([x, y + height * 0.4, z], [x, y + height, z], 0.06);
  for (const [at, span] of [[0.62, 0.34], [0.74, 0.25], [0.86, 0.16]] as const) {
    const angle = rand() * Math.PI;
    const dx = Math.cos(angle) * span, dz = Math.sin(angle) * span;
    kit.beam([x - dx, y + height * at, z - dz], [x + dx, y + height * at, z + dz], 0.04);
  }
  kit.box(x, y + height, z, 0.11, 0.11, 0.11, { part: PART.RED });
  return [x, y + height + 0.2, z];
}

function dish({ kit, rand }: Site, x: number, y: number, z: number, radius: number): void {
  const turn = rand() * Math.PI * 2;
  kit.box(x, y, z, 0.12, radius * 0.9, 0.12, { part: PART.STRUCT });
  const cx = x + Math.cos(turn) * radius * 0.2, cz = z + Math.sin(turn) * radius * 0.2;
  kit.prism(ngon(10, radius * 0.25).map(([a, b]) => [a + x, b + z] as const),
    ngon(10, radius).map(([a, b]) => [a + cx, b + cz] as const),
    y + radius * 0.8, y + radius * 1.25, {
      part: PART.STRUCT, topLift: ngon(10, 1).map(([a, b]) => (a * Math.cos(turn) + b * Math.sin(turn)) * radius * -0.45),
    });
  kit.beam([cx, y + radius * 1.2, cz], [cx + Math.cos(turn) * radius * 0.5, y + radius * 1.9, cz + Math.sin(turn) * radius * 0.5], 0.04, PART.STRUCT);
}

function waterTank({ kit }: Site, x: number, y: number, z: number, radius: number): void {
  for (const [a, b] of ngon(4, radius * 0.8, 0.8)) kit.beam([x + a, y, z + b], [x + a, y + radius, z + b], 0.05);
  const drum = place(ngon(8, radius), x, z);
  kit.prism(drum, drum, y + radius, y + radius * 2.4, { part: PART.STRUCT });
  kit.prism(drum, place(ngon(8, radius * 0.1), x, z), y + radius * 2.4, y + radius * 3, { part: PART.STRUCT });
}

function cooling({ kit, rand }: Site, x: number, y: number, z: number, size: number): void {
  const height = size * (0.45 + rand() * 0.3);
  kit.box(x, y, z, size, height, size * 0.75, { part: PART.STRUCT });
  const fan = place(ngon(8, size * 0.27), x, z);
  kit.prism(fan, fan, y + height, y + height + 0.06, { part: PART.STRUCT, cap: PART.NEON });
}

/** Deck furniture plus an antenna, all inside the given radius. */
function rooftop(site: Site, roof: Roof, mast = true): P3 {
  const { kit, h, rand } = site;
  const { x, y, z, r } = roof;
  const size = Math.min(0.62, r * 0.75);
  const spots = ngon(3, r * 0.55, rand() * 6).map(([a, b]) => [a + x, b + z] as const);
  const kinds = [cooling, rand() < 0.5 ? dish : waterTank, cooling];
  if (h > 5) spots.slice(1).forEach(([sx, sz], i) => kinds[i](site, sx, y, sz, i === 1 || kinds[i] === cooling ? size : size * 0.42));
  if (!mast) {
    kit.box(spots[0][0], y, spots[0][1], 0.12, 0.3, 0.12, { part: PART.RED });
    return [spots[0][0], y + 0.5, spots[0][1]];
  }
  return antenna(site, spots[0][0], y, spots[0][1], Math.min(2.6, 0.7 + h * 0.13));
}

// ------------------------------------------------------------ Building types

/** Slabs turning around a core, with light running up two corners. */
function twist(site: Site): P3 {
  const { kit, r, h, rand, between } = site;
  const base = Math.min(0.9, h * 0.16);
  podium(site, base);
  const count = Math.max(3, Math.round((h - base) / 1.2));
  const turn = between(1.1, 1.8) * (rand() < 0.5 ? -1 : 1) * Math.min(1, h / 10);
  const plan = chamfer(r * 0.8, r * 0.14);
  const step = (h - base) / count;
  const at = (i: number) => place(plan, 0, 0, 1 - 0.3 * (i / count), turn * (i / count));
  kit.prism(place(plan, 0, 0, 0.82), place(plan, 0, 0, 0.58, turn), base, h - 0.05, { part: PART.STRUCT });
  for (let i = 0; i < count; i++) {
    const y = base + i * step;
    kit.prism(at(i), at(i), y + 0.14, y + step, { outline: true });
    for (const corner of [0, 4]) {
      const [ax, az] = at(i)[corner], [bx, bz] = at(i + 1)[corner];
      kit.beam([ax * 1.03, y, az * 1.03], [bx * 1.03, y + step, bz * 1.03], 0.1, PART.NEON);
    }
  }
  const crown = place(plan, 0, 0, 0.72, turn);
  ring(site, crown, h, 0.08);
  return rooftop(site, { x: 0, z: 0, y: h, r: r * 0.45 });
}

/** Two slabs around a glowing atrium, tied by bridges, with a street screen. */
function twin(site: Site): P3 {
  const { kit, r, h, rand, between } = site;
  const base = Math.min(0.8, h * 0.15);
  podium(site, base);
  const side = rand() < 0.5 ? -1 : 1;
  const short = h * between(0.68, 0.84);
  const tall = place(chamfer(r * 0.36, r * 0.1, r * 0.8), side * r * 0.5, 0);
  const low = place(chamfer(r * 0.36, r * 0.1, r * 0.72), -side * r * 0.5, 0);
  kit.prism(tall, tall, base, h, { outline: true });
  kit.prism(low, low, base, short, { outline: true });
  kit.box(0, base, 0, r * 0.2, short - base - 0.2, r * 0.9, { part: PART.CORE });
  const bridges = h > 12 ? 3 : h > 6 ? 2 : 1;
  for (let i = 0; i < bridges; i++) {
    const y = base + (short - base) * ((i + 0.75) / (bridges + 0.3));
    kit.box(0, y, r * 0.18, r * 0.5, 0.42, r * 0.95, { outline: true });
    kit.box(0, y - 0.07, r * 0.18, r * 0.5, 0.06, r * 0.97, { part: PART.NEON });
  }
  const height = Math.min(short * 0.42, 3.6);
  screen(site, -side * r * 0.5, short - height - 0.35, r * 0.76, r * 0.56, height);
  bladeSign(site, side * r * 0.93, h * 0.45, r * 0.3, h * 0.3);
  kit.beam([side * r * 0.5, h, -r * 0.8], [side * r * 0.5, h, r * 0.8], 0.09, PART.NEON);
  rooftop(site, { x: -side * r * 0.5, z: -r * 0.2, y: short, r: r * 0.28 }, false);
  return antenna(site, side * r * 0.5, h, -r * 0.35, Math.min(2.8, 0.7 + h * 0.13));
}

/** Plug-in living pods hung on a service core. */
function capsule(site: Site): P3 {
  const { kit, r, h, rand } = site;
  const base = Math.min(0.8, h * 0.15);
  podium(site, base);
  kit.box(0, base, 0, r * 0.62, h - base, r * 0.62, { part: PART.STRUCT, outline: true });
  const levels = Math.max(2, Math.min(15, Math.floor((h - base) / 1.05)));
  const step = (h - base) / levels;
  for (let level = 0; level < levels; level++) {
    const y = base + level * step;
    for (let face = 0; face < 4; face++) {
      if (level > 0 && rand() < 0.14) continue;
      const angle = (face * Math.PI) / 2;
      const out = r * (0.54 + rand() * 0.1), slide = (rand() - 0.5) * r * 0.36;
      const x = Math.cos(angle) * out - Math.sin(angle) * slide, z = Math.sin(angle) * out + Math.cos(angle) * slide;
      const pod = chamfer(r * 0.34, r * 0.1, r * 0.42);
      const outline = place(pod, x, z, 1, angle);
      kit.prism(outline, outline, y + 0.1, y + step * 0.9, { outline: rand() < 0.3 });
      if (rand() < 0.3) {
        const ex = Math.cos(angle) * (out + r * 0.35), ez = Math.sin(angle) * (out + r * 0.35);
        kit.box(x + (ex - x) * 0.98, y + 0.12, z + (ez - z) * 0.98, 0.07, step * 0.72, 0.07, { part: PART.NEON });
      }
    }
  }
  for (const s of [-1, 1]) kit.beam([s * r * 0.3, base, r * 0.33], [s * r * 0.3, h, r * 0.33], 0.07, PART.NEON);
  bladeSign(site, r * 0.92, h * 0.4, r * 0.62, Math.min(3.2, h * 0.3));
  return rooftop(site, { x: 0, z: 0, y: h, r: r * 0.3 });
}

/** Battered terraces around a reactor shaft, with pipes and exhaust stacks. */
function reactor(site: Site): P3 {
  const { kit, r, h, rand, between } = site;
  podium(site, Math.min(0.6, h * 0.12));
  const tiers = h > 6 ? 3 : 2;
  const tops = tiers === 3 ? [0.4, 0.74, 1] : [0.6, 1];
  const sizes = tiers === 3 ? [0.92, 0.7, 0.5] : [0.92, 0.6];
  let y = Math.min(0.6, h * 0.12);
  tops.forEach((top, i) => {
    const half = r * sizes[i], y1 = h * top;
    const plan = chamfer(half, half * 0.3);
    kit.prism(plan, place(plan, 0, 0, 0.88), y, y1, { outline: true });
    ring(site, place(plan, 0, 0, 0.9), y1, 0.08, i === tiers - 1 ? PART.NEON : PART.STRUCT);
    // Buttress fins on the sides that stay clear of the shaft.
    for (const s of [-1, 1]) for (const f of [-0.42, 0, 0.42]) {
      kit.beam([s * half * 1.02, y, f * half], [s * half * 0.9, y1 - 0.1, f * half * 0.9], 0.12);
    }
    // Reactor shaft: a lit slit in every terrace.
    kit.box(0, y + 0.15, half * 0.9, half * 0.24, (y1 - y) * 0.78, half * 0.24, { part: PART.CORE });
    for (const s of [-1, 1]) kit.box(s * half * 0.17, y, half * 0.94, 0.09, (y1 - y) * 0.94, half * 0.22, { part: PART.STRUCT });
    y = y1;
  });
  const pipes = rand() < 0.5 ? -1 : 1;
  for (const k of [0.52, 0.66, 0.8]) {
    kit.beam([pipes * r * k * 0.8, 0, r * 0.86], [pipes * r * k * 0.8, h * tops[0], r * 0.8], 0.1);
    kit.beam([pipes * r * k * 0.8, h * tops[0], r * 0.8], [pipes * r * k * 0.5, h * tops[0] + 0.3, r * 0.4], 0.1);
  }
  const deck = h * (tiers === 3 ? tops[1] : tops[0]);
  for (const s of [-1, 1]) {
    const height = Math.min(h - deck, between(1, 2.2));
    const stack = place(ngon(8, r * 0.1), s * r * 0.5, -r * 0.42);
    kit.prism(stack, place(ngon(8, r * 0.075), s * r * 0.5, -r * 0.42), deck, deck + height * 0.92, { part: PART.STRUCT, cap: PART.CORE });
  }
  return rooftop(site, { x: 0, z: 0, y: h, r: r * 0.32 });
}

/** Two knife slabs with slashed roofs, wrapped in ticker bands. */
function blade(site: Site): P3 {
  const { kit, r, h, rand, between } = site;
  const base = Math.min(0.7, h * 0.14);
  podium(site, base);
  const side = rand() < 0.5 ? -1 : 1;
  const slab = (z: number, half: number, thick: number, top: number, lean: number) => {
    const plan: P2[] = [[-half, z - thick * 0.35], [half, z - thick], [half, z + thick], [-half, z + thick * 0.35]];
    const drop = Math.min(top * 0.22, 2.6);
    const up = lean > 0 ? [-drop, 0, 0, -drop] : [0, -drop, -drop, 0];
    kit.prism(plan, plan, base, top, { outline: true, topLift: up });
    const tip = lean * half;
    const near = lean > 0 ? thick : thick * 0.35;
    kit.beam([tip, base, z + near], [tip, top, z + near], 0.1, PART.NEON);
    kit.beam([tip, top, z], [-tip, top - drop, z], 0.1, PART.NEON);
    return drop;
  };
  const front = h * between(0.62, 0.76);
  slab(-r * 0.32, r * 0.88, r * 0.3, h, side);
  slab(r * 0.42, r * 0.78, r * 0.24, front, -side);
  for (const at of h > 6 ? [0.3, 0.56] : [0.42]) {
    kit.box(0, base + (front - base) * at, r * 0.42, r * 1.68, 0.34, r * 0.56, { part: PART.SIGN, cap: PART.STRUCT });
  }
  return antenna(site, side * r * 0.62, h - Math.min(h * 0.22, 2.6) * 0.16, -r * 0.32, Math.min(2.4, 0.6 + h * 0.12));
}

/** Hexagonal cells of different heights, banded with light. */
function hive(site: Site): P3 {
  const { kit, r, h, rand, between } = site;
  podium(site, Math.min(0.55, h * 0.1));
  const start = Math.min(0.55, h * 0.1);
  const cell = r * 0.4;
  const cells: { x: number; z: number; top: number }[] = [{ x: 0, z: 0, top: h }];
  const offset = rand() * 6;
  ngon(6, cell * 1.52, Math.PI / 6).forEach(([x, z], i) => {
    const wave = 0.5 + 0.5 * Math.sin(offset + i * 1.05);
    if (h > 5 || i % 2 === 0) cells.push({ x, z, top: h * (0.28 + 0.52 * wave) * between(0.9, 1.05) });
  });
  for (const { x, z, top } of cells) {
    const plan = place(ngon(6, cell * 0.86), x, z);
    kit.prism(plan, plan, start, top, { outline: true });
    const collar = place(ngon(6, cell * 0.93), x, z);
    for (let y = start + 1.6; y < top - 0.4; y += 2.6) {
      kit.prism(collar, collar, y, y + 0.08, { part: PART.NEON });
    }
    kit.prism(collar, place(ngon(6, cell * 0.7), x, z), top - 0.14, top, { part: PART.STRUCT, cap: PART.CORE });
  }
  bladeSign(site, cell * 0.95, h * 0.62, cell * 0.55, h * 0.26, 0.34);
  return antenna(site, 0, h, 0, Math.min(2.6, 0.7 + h * 0.13));
}

/** Four crystal splinters around a burning core. */
function shard(site: Site): P3 {
  const { kit, r, h, rand, between } = site;
  const base = Math.min(0.6, h * 0.12);
  podium(site, base);
  const order = rand() * 4 | 0;
  const heights = [1, between(0.78, 0.88), between(0.56, 0.7), between(0.66, 0.8)];
  for (let i = 0; i < 4; i++) {
    const angle = (i * Math.PI) / 2 + Math.PI / 4;
    const top = h * heights[(i + order) % 4];
    const plan: P2[] = [[r * 0.13, -r * 0.12], [r * 0.78, -r * 0.42], [r * 1.02, 0], [r * 0.78, r * 0.42], [r * 0.13, r * 0.12]];
    const tip: P2[] = [[r * 0.12, -r * 0.05], [r * 0.22, -r * 0.08], [r * 0.28, 0], [r * 0.22, r * 0.08], [r * 0.12, r * 0.05]];
    const shoulder = base + (top - base) * 0.34;
    const wide = plan.map(([x, z]) => [x * 0.92, z * 0.94] as const);
    kit.prism(place(plan, 0, 0, 1, angle), place(wide, 0, 0, 1, angle), base, shoulder, { outline: true });
    kit.prism(place(wide, 0, 0, 1, angle), place(tip, 0, 0, 1, angle), shoulder, top, { outline: true });
  }
  kit.prism(place(ngon(4, r * 0.3), 0, 0), place(ngon(4, r * 0.1), 0, 0), base, h * 0.94, { part: PART.CORE });
  const [tx, tz] = place([[r * 0.18, 0]], 0, 0, 1, (((4 - order) % 4) * Math.PI) / 2 + Math.PI / 4)[0];
  kit.beam([tx, h - 0.1, tz], [tx, h + Math.min(1.8, h * 0.12), tz], 0.06);
  kit.box(tx, h + Math.min(1.8, h * 0.12), tz, 0.11, 0.11, 0.11, { part: PART.RED });
  return [tx, h + Math.min(1.8, h * 0.12) + 0.2, tz];
}

/** Round tower ringed with observation decks, under a glowing dome. */
function lab(site: Site): P3 {
  const { kit, r, h, rand } = site;
  const base = Math.min(0.8, h * 0.15);
  podium(site, base);
  const dome = Math.min(1.1, h * 0.14);
  const top = h - dome;
  const drum = ngon(14, r * 0.62);
  kit.prism(drum, place(drum, 0, 0, 0.9), base, top);
  const decks = h > 12 ? 4 : h > 6 ? 3 : 2;
  for (let i = 0; i < decks; i++) {
    const y = i === decks - 1 ? top - 0.5 : base + (top - base) * ((i + 0.7) / decks);
    const radius = i === decks - 1 ? 0.98 : 0.74 + rand() * 0.2;
    const deck = ngon(14, r * radius);
    kit.prism(place(deck, 0, 0, 0.72), deck, y, y + 0.2, { part: PART.STRUCT });
    kit.prism(deck, deck, y + 0.2, y + 0.5, { outline: i === decks - 1 });
    ring(site, deck, y + 0.2, 0.06);
  }
  // Four external lift shafts tie the decks together.
  for (const [x, z] of ngon(4, r * 0.68, Math.PI / 4)) {
    kit.beam([x, base, z], [x, top, z], 0.12);
    kit.box(x, base + (top - base) * rand() * 0.7, z, 0.2, 0.36, 0.2, { part: PART.LAMP });
  }
  const levels = [[0.6, 0], [0.5, 0.5], [0.28, 0.85], [0.06, 1]] as const;
  for (let i = 0; i < 3; i++) {
    const [r0, y0] = levels[i], [r1, y1] = levels[i + 1];
    kit.prism(ngon(14, r * r0), ngon(14, r * r1), top + dome * y0, top + dome * y1, { part: PART.CORE });
  }
  dish(site, r * 0.7, top, -r * 0.42, r * 0.24);
  return antenna(site, -r * 0.7, top, r * 0.2, Math.min(3, dome + 0.6 + h * 0.1));
}

/** Homes piled on homes: balconies, tanks, cables and too many signs. */
function stack(site: Site): P3 {
  const { kit, r, h, rand, between } = site;
  podium(site, Math.min(0.6, h * 0.12));
  const start = Math.min(0.6, h * 0.12);
  const columns = [[-0.45, -0.42, 1], [0.45, -0.42, 0.82], [-0.45, 0.42, 0.62], [0.45, 0.42, 0.74]] as const;
  const swap = rand() < 0.5 ? -1 : 1;
  const roofs: Roof[] = [];
  for (const [cx, cz, share] of columns) {
    const top = h * (share === 1 ? 1 : share * between(0.86, 1.08));
    let y = start;
    while (y < top - 0.05) {
      const height = top - y < 1.7 ? top - y : between(0.8, 1.6);
      const x = (cx * swap + (rand() - 0.5) * 0.12) * r, z = (cz + (rand() - 0.5) * 0.12) * r;
      const w = r * between(0.8, 0.96), d = r * between(0.8, 0.96);
      kit.box(x, y, z, w, height, d, { outline: rand() < 0.35 });
      if (cz > 0) {
        kit.box(x, y + height * 0.12, z + d / 2 + 0.07, w * 0.8, 0.05, 0.2, { part: PART.STRUCT });
        if (rand() < 0.38) {
          const width = w * between(0.45, 0.8);
          kit.box(x + (rand() - 0.5) * (w - width), y + height * 0.45, z + d / 2 + 0.05, width, 0.32, 0.1, { part: PART.SIGN, cap: PART.STRUCT });
        }
      }
      if (rand() < 0.4) kit.box(x + Math.sign(cx * swap) * (w / 2 + 0.05), y + height * 0.4, z, 0.16, 0.24, 0.3, { part: PART.STRUCT });
      y += height;
      if (y >= top - 0.05) roofs.push({ x, z, y: top, r: r * 0.36 });
    }
  }
  bladeSign(site, swap * r * 0.96, h * 0.26, r * 0.72, Math.min(3, h * 0.32), 0.38);
  waterTank(site, roofs[1].x, roofs[1].y, roofs[1].z, r * 0.17);
  cooling(site, roofs[2].x, roofs[2].y, roofs[2].z, r * 0.42);
  dish(site, roofs[3].x, roofs[3].y, roofs[3].z, r * 0.22);
  for (let i = 1; i < roofs.length; i++) {
    kit.beam([roofs[0].x, roofs[0].y - 0.1, roofs[0].z], [roofs[i].x, roofs[i].y + 0.5, roofs[i].z], 0.03);
  }
  return antenna(site, roofs[0].x, roofs[0].y, roofs[0].z, Math.min(2.6, 0.7 + h * 0.13));
}

/** A tower standing on two legs, with a lit void you can see through. */
function gate(site: Site): P3 {
  const { kit, r, h, rand, between } = site;
  const base = Math.min(0.6, h * 0.12);
  podium(site, base);
  const open = base + (h - base) * between(0.36, 0.46);
  for (const s of [-1, 1]) {
    const leg = place(chamfer(r * 0.24, r * 0.07, r * 0.7), s * r * 0.62, 0);
    kit.prism(leg, leg, base, open, { outline: true });
    kit.beam([s * r * 0.37, base, r * 0.7], [s * r * 0.37, open, r * 0.7], 0.08, PART.NEON);
  }
  kit.box(0, open - 0.1, 0, r * 0.98, 0.1, r * 1.2, { part: PART.CORE });
  const body = chamfer(r * 0.88, r * 0.16, r * 0.74);
  const step = open + (h - open) * between(0.45, 0.62);
  kit.prism(body, body, open, step, { outline: true });
  const side = rand() < 0.5 ? -1 : 1;
  const upper = place(chamfer(r * 0.52, r * 0.12, r * 0.62), side * r * 0.26, 0);
  kit.prism(upper, upper, step, h, { outline: true });
  ring(site, body, open + 0.05, 0.08);
  // Hanging lantern in the void.
  kit.beam([0, open, 0], [0, open - 0.5, 0], 0.05);
  kit.prism(ngon(6, r * 0.05), ngon(6, r * 0.2), base + (open - base) * 0.42, open - 0.5, { part: PART.SIGN });
  const height = (h - open) * 0.34;
  screen(site, side * r * 0.26, h - height - 0.4, r * 0.66, r * 0.72, height);
  rooftop(site, { x: -side * r * 0.56, z: 0, y: step, r: r * 0.28 }, false);
  return antenna(site, side * r * 0.26, h, -r * 0.2, Math.min(2.8, 0.7 + h * 0.13));
}

const BUILDERS: Record<BuildingType, (site: Site) => P3> = {
  twist, twin, capsule, reactor, blade, hive, shard, lab, stack, gate,
};

export function createCityBuilding(input: CityBuildingInput, type = buildingTypeFor(input.category)): CityBuilding {
  const { height } = input;
  const floors = Math.max(4, Math.round(height / 0.5));
  const kit = new CityKit(height / floors);
  const rand = random(hash(input.path));
  const site: Site = {
    kit, rand, h: height, r: Math.min(input.width, input.depth) / 2,
    between: (lo, hi) => lo + rand() * (hi - lo),
  };
  const beacon = BUILDERS[type](site);
  if (input.critical) {
    // Critical work wears a halo that reads from across the city.
    ring(site, place(ngon(18, site.r * 0.5), beacon[0], beacon[2]), beacon[1] - 0.55, 0.07);
  }
  return { type, floors, beacon, ...kit.build() };
}

/** Two-step plinth with cut corners. Top face sits at `height`. */
export function createCityFoundation(width: number, depth: number, height: number): THREE.BufferGeometry {
  const kit = new CityKit(1);
  const half = width / 2 + 0.5, halfZ = depth / 2 + 0.5;
  const lower = chamfer(half, 0.5, halfZ), upper = chamfer(half - 0.22, 0.42, halfZ - 0.22);
  kit.prism(lower, lower, 0, height * 0.45, { part: PART.STRUCT });
  kit.prism(upper, upper, height * 0.45, height, { part: PART.STRUCT });
  // Front steps up to the entrance.
  for (let i = 0; i < 3; i++) {
    const top = height * (0.75 - i * 0.25);
    kit.prism(square(half * 0.34, 0.12).map(([x, z]) => [x, z + halfZ + 0.02 + i * 0.16] as const),
      square(half * 0.34, 0.12).map(([x, z]) => [x, z + halfZ + 0.02 + i * 0.16] as const), 0, top, { part: PART.STRUCT });
  }
  return kit.build().geometry;
}
