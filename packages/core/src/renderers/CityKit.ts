import * as THREE from 'three';

/**
 * CityKit: assembles one building from many small parts and merges them into a
 * single geometry, so a detailed building still costs one draw call.
 *
 * Every vertex carries `aPart`, which tells the building shader what it belongs
 * to. Wall UVs are in window units (one unit = one window, one floor), so
 * windows keep the same real size on every face of every building.
 */

export const PART = {
  /** Facade with windows. */
  WALL: 0,
  /** Dark metal: frames, ducts, masts, decks. */
  STRUCT: 1,
  /** Light strip in the status color. */
  NEON: 2,
  /** Sign or screen in the district color. */
  SIGN: 3,
  /** Glowing interior in the status color. */
  CORE: 4,
  /** White street or door light. */
  LAMP: 5,
  /** Red aircraft light. */
  RED: 6,
} as const;
export type Part = (typeof PART)[keyof typeof PART];

export type P2 = readonly [x: number, z: number];
export type P3 = readonly [x: number, y: number, z: number];

/** Brightness of each part when shaders are off and only vertex color remains. */
const FALLBACK_SHADE = [0.5, 0.18, 1.5, 1.2, 1.3, 1.4, 1.4];
const WINDOW_WIDTH = 0.36;
const GLYPH = 0.2;

export interface PrismOptions {
  part?: Part;
  /** Part for the top cap; defaults to dark metal on walls, else the side part. */
  cap?: Part;
  /** Draw the rim and vertical edges as glowing outlines. */
  outline?: boolean;
  /** Extra height per top vertex, for slanted roofs. */
  topLift?: readonly number[];
}

export function square(half: number, halfZ = half): P2[] {
  return [[-half, -halfZ], [half, -halfZ], [half, halfZ], [-half, halfZ]];
}

/** Square with cut corners. */
export function chamfer(half: number, cut: number, halfZ = half): P2[] {
  return [
    [-half + cut, -halfZ], [half - cut, -halfZ], [half, -halfZ + cut], [half, halfZ - cut],
    [half - cut, halfZ], [-half + cut, halfZ], [-half, halfZ - cut], [-half, -halfZ + cut],
  ];
}

export function ngon(sides: number, radius: number, phase = 0): P2[] {
  return Array.from({ length: sides }, (_, i) => {
    const t = (i / sides) * Math.PI * 2 + phase;
    return [Math.cos(t) * radius, Math.sin(t) * radius] as const;
  });
}

export function place(points: readonly P2[], dx: number, dz: number, scale = 1, angle = 0): P2[] {
  const c = Math.cos(angle), s = Math.sin(angle);
  return points.map(([x, z]) => [(x * c - z * s) * scale + dx, (x * s + z * c) * scale + dz] as const);
}

export class CityKit {
  private readonly position: number[] = [];
  private readonly normal: number[] = [];
  private readonly uv: number[] = [];
  private readonly part: number[] = [];
  private readonly color: number[] = [];
  private readonly lines: number[] = [];
  private faceSeed = 0;

  constructor(readonly floorHeight: number) {}

  line(a: P3, b: P3): void {
    this.lines.push(...a, ...b);
  }

  private triangle(points: readonly [P3, P3, P3], uvs: readonly [P2, P2, P2], n: P3, part: Part): void {
    const shade = FALLBACK_SHADE[part];
    points.forEach((p, i) => {
      this.position.push(...p);
      this.normal.push(...n);
      this.uv.push(...uvs[i]);
      this.part.push(part);
      this.color.push(shade, shade, shade);
    });
  }

  /** Flat face as a fan, wound so its normal points away from `inside`. */
  private face(points: readonly P3[], uvs: readonly P2[], inside: P3, part: Part): void {
    // Newell's method: stays correct when a tapering side collapses to a triangle.
    let nx = 0, ny = 0, nz = 0, cx = 0, cy = 0, cz = 0;
    points.forEach((p, i) => {
      const q = points[(i + 1) % points.length];
      nx += (p[1] - q[1]) * (p[2] + q[2]);
      ny += (p[2] - q[2]) * (p[0] + q[0]);
      nz += (p[0] - q[0]) * (p[1] + q[1]);
      cx += p[0] / points.length; cy += p[1] / points.length; cz += p[2] / points.length;
    });
    const length = Math.hypot(nx, ny, nz);
    if (length < 1e-9) return;
    const outward = nx * (cx - inside[0]) + ny * (cy - inside[1]) + nz * (cz - inside[2]) >= 0 ? 1 : -1;
    const n: P3 = [(nx / length) * outward, (ny / length) * outward, (nz / length) * outward];
    for (let i = 1; i < points.length - 1; i++) {
      const [b, c] = outward > 0 ? [i, i + 1] : [i + 1, i];
      this.triangle([points[0], points[b], points[c]], [uvs[0], uvs[b], uvs[c]], n, part);
    }
  }

  /** Convex prism between two outlines with the same number of points. */
  prism(bottom: readonly P2[], top: readonly P2[], y0: number, y1: number, options: PrismOptions = {}): void {
    const part = options.part ?? PART.WALL;
    const cap = options.cap ?? (part === PART.WALL ? PART.STRUCT : part);
    const count = bottom.length;
    const lift = (i: number) => options.topLift?.[i] ?? 0;
    const low = bottom.map(([x, z]) => [x, y0, z] as const);
    const high = top.map(([x, z], i) => [x, y1 + lift(i), z] as const);
    const middle = [...low, ...high].reduce<[number, number, number]>(
      (sum, p) => [sum[0] + p[0] / (2 * count), sum[1] + p[1] / (2 * count), sum[2] + p[2] / (2 * count)], [0, 0, 0]);

    for (let i = 0; i < count; i++) {
      const j = (i + 1) % count;
      const width = Math.hypot(low[j][0] - low[i][0], low[j][2] - low[i][2]);
      const unit = part === PART.SIGN ? GLYPH : WINDOW_WIDTH;
      const cells = Math.max(1, Math.round(width / unit));
      // A new range per face keeps neighboring faces from lighting the same windows.
      const u0 = part === PART.WALL || part === PART.SIGN ? this.faceSeed : 0;
      this.faceSeed = (this.faceSeed + cells + 3) % 997;
      const v = (y: number) => (part === PART.SIGN ? (y - y0) / GLYPH : y / this.floorHeight);
      this.face(
        [low[i], low[j], high[j], high[i]],
        [[u0, v(y0)], [u0 + cells, v(y0)], [u0 + cells, v(high[j][1])], [u0, v(high[i][1])]],
        middle, part,
      );
      if (options.outline) {
        this.line(low[i], high[i]);
        this.line(high[i], high[j]);
      }
    }
    const flat = high.map(() => [0.5, 0.5] as const);
    this.face(high, flat, middle, cap);
    this.face(low, flat, middle, cap);
  }

  /** Box centered on (x, z) standing on y. */
  box(x: number, y: number, z: number, w: number, h: number, d: number, options: PrismOptions & { angle?: number } = {}): void {
    const outline = place(square(w / 2, d / 2), x, z, 1, options.angle ?? 0);
    this.prism(outline, outline, y, y + h, options);
  }

  /** Thin square bar between two points: masts, pipes, struts, light strips. */
  beam(a: P3, b: P3, thickness: number, part: Part = PART.STRUCT): void {
    const direction = new THREE.Vector3(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
    if (direction.lengthSq() < 1e-9) return;
    direction.normalize();
    const side = new THREE.Vector3(0, 1, 0).cross(direction);
    if (side.lengthSq() < 1e-6) side.set(1, 0, 0);
    side.normalize().multiplyScalar(thickness / 2);
    const up = direction.clone().cross(side);
    const ring = (p: P3) => [[1, 1], [-1, 1], [-1, -1], [1, -1]].map(([s, t]) =>
      [p[0] + side.x * s + up.x * t, p[1] + side.y * s + up.y * t, p[2] + side.z * s + up.z * t] as const);
    const from = ring(a), to = ring(b);
    const middle: P3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
    const uvs: P2[] = [[0, 0], [1, 0], [1, 1], [0, 1]];
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      this.face([from[i], from[j], to[j], to[i]], uvs, middle, part);
    }
    this.face(from, uvs, middle, part);
    this.face(to, uvs, middle, part);
  }

  build(): { geometry: THREE.BufferGeometry; outline: THREE.BufferGeometry } {
    const attribute = (values: number[], size: number) => new THREE.BufferAttribute(new Float32Array(values), size);
    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', attribute(this.position, 3));
    geometry.setAttribute('normal', attribute(this.normal, 3));
    geometry.setAttribute('uv', attribute(this.uv, 2));
    geometry.setAttribute('aPart', attribute(this.part, 1));
    geometry.setAttribute('color', attribute(this.color, 3));
    geometry.computeBoundingBox();
    const outline = new THREE.BufferGeometry();
    outline.setAttribute('position', attribute(this.lines, 3));
    return { geometry, outline };
  }
}
