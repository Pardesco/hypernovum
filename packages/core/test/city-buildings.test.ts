import { describe, expect, it } from 'vitest';
import { BUILDING_TYPES, buildingTypeFor, createCityBuilding, createCityFoundation } from '../src/renderers/CityBuildings';

const HEIGHTS = [3.75, 7.5, 12.5, 17.5];
const SIZES = [2, 3, 4];
const make = (type: (typeof BUILDING_TYPES)[number], height = 12.5, size = 3, path = 'Projects/a.md', critical = false) =>
  createCityBuilding({ path, category: 'x', width: size, depth: size, height, critical }, type);

describe('building types', () => {
  it('gives every built-in category a fixed type and custom ones a stable type', () => {
    expect(buildingTypeFor('trading')).toBe('blade');
    expect(buildingTypeFor('My topic')).toBe(buildingTypeFor('My topic'));
    expect(BUILDING_TYPES).toContain(buildingTypeFor('constructor'));
  });

  for (const type of BUILDING_TYPES) {
    it(`${type}: valid at every size, inside its plot, as tall as its priority`, () => {
      for (const height of HEIGHTS) for (const size of SIZES) for (const path of ['a.md', 'b.md', 'c.md']) {
        const { geometry, outline, beacon } = make(type, height, size, path, height > 15);
        const position = geometry.getAttribute('position'), part = geometry.getAttribute('aPart');
        for (const name of ['position', 'normal', 'uv', 'aPart']) {
          expect((geometry.getAttribute(name).array as Float32Array).every(Number.isFinite)).toBe(true);
        }
        expect(outline.getAttribute('position').count % 2).toBe(0);
        let walls = 0, reach = 0;
        for (let i = 0; i < position.count; i++) {
          reach = Math.max(reach, Math.hypot(position.getX(i), position.getZ(i)));
          if (part.getX(i) === 0) walls = Math.max(walls, position.getY(i));
        }
        expect(reach).toBeLessThanOrEqual((size / 2) * Math.SQRT2 + 0.2);
        expect(geometry.boundingBox!.min.y).toBeGreaterThan(-0.02); // slanted pipes may sink into the base
        expect(walls).toBeLessThanOrEqual(height + 1e-3);
        expect(walls).toBeGreaterThan(height * 0.8);
        expect(beacon[1]).toBeGreaterThan(height * 0.9);
        expect(position.count / 3).toBeLessThan(3500);
        geometry.dispose();
        outline.dispose();
      }
    });
  }

  it('builds the same project the same way, and two projects differently', () => {
    const data = (path: string) => Array.from(make('stack', 12.5, 3, path).geometry.getAttribute('position').array);
    expect(data('a.md')).toEqual(data('a.md'));
    expect(data('a.md')).not.toEqual(data('b.md'));
  });

  it('puts the top of the base where buildings stand', () => {
    const geometry = createCityFoundation(3, 3, 0.8);
    expect(geometry.boundingBox!.min.y).toBeCloseTo(0);
    expect(geometry.boundingBox!.max.y).toBeCloseTo(0.8);
  });

  it('builds a 300 project city quickly', () => {
    const start = performance.now();
    for (let i = 0; i < 300; i++) make(BUILDING_TYPES[i % 10], HEIGHTS[i % 4], 3, `${i}.md`);
    const ms = performance.now() - start;
    console.log(`300 buildings: ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(5000);
  });
});
