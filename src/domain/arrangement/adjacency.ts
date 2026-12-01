import type { ModuleId, ModuleInstance } from "../modules/types";
import { localAxes, normalizeRotation, roomToLocal } from "../spatial/geometry";
import { adjacentPlacement } from "./operations";
import { moduleFootprint, placedCollisionBoxes } from "./spatial";
import type { Arrangement, Side } from "./types";

/**
 * Physical relationships between placed modules, derived from their real volumes in the displayed state
 * (the furniture type's collision boxes: for a desk bed, the carcass and the desk block separately) and
 * from the docking calculation (adjacentPlacement). Never from centre positions or overall bounding
 * boxes alone: two modules are in contact only where one of their volumes meets one of the other's,
 * face to face, with an overlapping area of contact.
 *
 * Used to tell the image model which surfaces touch, how far apart facing surfaces are, which modules
 * form one connected assembly and in what order.
 */

/** Positions are whole millimetres (a footprint of odd size is centred on a half): within this, surfaces touch. */
export const ADJACENCY_CONTACT_MM = 1;
/** Facing surfaces further apart than this are open floor space, not a relationship. */
export const ADJACENCY_RANGE_MM = 600;
/** Rotations that differ by a multiple of 90° within this are axis-aligned to each other. */
const ALIGNED_DEG = 0.5;

/** A module's face, seen from its own front. */
export type ModuleFace = "left" | "right" | "front" | "back";

export interface ModuleRelation {
  readonly a: ModuleId;
  readonly faceA: ModuleFace;
  readonly b: ModuleId;
  readonly faceB: ModuleFace;
  /** Surface-to-surface distance between the facing volumes (mm); 0 when in contact. */
  readonly separationMm: number;
  readonly contact: boolean;
  /** b stands exactly at the docking position beside a (or a beside b), per adjacentPlacement. */
  readonly docked: boolean;
  /**
   * The contact area (or, with a gap, the area where the surfaces face each other), in a's frame:
   * `across` along the shared boundary in plan (from a's back for a side face, from a's left for the
   * front or back), `height` above the floor.
   */
  readonly across: readonly [number, number];
  readonly height: readonly [number, number];
}

export interface FurnitureAssembly {
  /** Connected modules, ordered from left to right seen from the front of the first module in it. */
  readonly modules: readonly ModuleId[];
}

export interface FurnitureAdjacency {
  readonly relations: readonly ModuleRelation[];
  readonly assemblies: readonly FurnitureAssembly[];
}

interface LocalBox {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly yMin: number;
  readonly yMax: number;
}

function quarterTurns(a: number, b: number): boolean {
  const d = normalizeRotation(a - b) % 90;
  return Math.min(d, 90 - d) < ALIGNED_DEG;
}

/** The module's volumes in the displayed state, in `frame`'s local plan coordinates. */
function boxesIn(module: ModuleInstance, frame: ModuleInstance): LocalBox[] {
  const fp = moduleFootprint(frame);
  return placedCollisionBoxes(module).map((b) => {
    const pts = b.corners.map((c) => roomToLocal(c, frame.placement, fp));
    return {
      minX: Math.min(...pts.map((p) => p.x)),
      maxX: Math.max(...pts.map((p) => p.x)),
      minZ: Math.min(...pts.map((p) => p.z)),
      maxZ: Math.max(...pts.map((p) => p.z)),
      yMin: b.yMin,
      yMax: b.yMax,
    };
  });
}

/** The face of `module` whose outward normal points along the room-plan direction (dx, dz). */
function faceToward(module: ModuleInstance, dx: number, dz: number): ModuleFace {
  const { right, front } = localAxes(module.placement.rotationDeg);
  const r = dx * right.x + dz * right.z;
  const f = dx * front.x + dz * front.z;
  return Math.abs(r) >= Math.abs(f) ? (r > 0 ? "right" : "left") : f > 0 ? "front" : "back";
}

const near = (p: { x: number; y: number; z: number }, q: { x: number; y: number; z: number }) =>
  Math.abs(p.x - q.x) <= ADJACENCY_CONTACT_MM && Math.abs(p.y - q.y) <= ADJACENCY_CONTACT_MM && Math.abs(p.z - q.z) <= ADJACENCY_CONTACT_MM;

function isDocked(a: ModuleInstance, b: ModuleInstance, faceA: ModuleFace, faceB: ModuleFace): boolean {
  if (normalizeRotation(a.placement.rotationDeg) !== normalizeRotation(b.placement.rotationDeg)) return false;
  const side = (f: ModuleFace): Side | null => (f === "left" || f === "right" ? f : null);
  const sa = side(faceA);
  const sb = side(faceB);
  return (sa !== null && near(adjacentPlacement(a, b, sa), b.placement)) || (sb !== null && near(adjacentPlacement(b, a, sb), a.placement));
}

/**
 * The closest face-to-face relationship of two modules, or null (overlapping, out of range, not
 * axis-aligned to each other, or no volumes that face each other).
 */
function relate(a: ModuleInstance, b: ModuleInstance): ModuleRelation | null {
  if (!quarterTurns(a.placement.rotationDeg, b.placement.rotationDeg)) return null;
  const boxesA = boxesIn(a, a);
  const boxesB = boxesIn(b, a);
  const tol = ADJACENCY_CONTACT_MM;
  type Hit = { axis: "x" | "z"; sign: 1 | -1; gap: number; across: [number, number]; height: [number, number] };
  const hits: Hit[] = [];
  for (const p of boxesA)
    for (const q of boxesB) {
      const height: [number, number] = [Math.max(p.yMin, q.yMin), Math.min(p.yMax, q.yMax)];
      if (height[1] - height[0] <= tol) continue;
      const overlapZ: [number, number] = [Math.max(p.minZ, q.minZ), Math.min(p.maxZ, q.maxZ)];
      const overlapX: [number, number] = [Math.max(p.minX, q.minX), Math.min(p.maxX, q.maxX)];
      // Side by side (a's left / right face) or one in front of / behind the other.
      if (overlapZ[1] - overlapZ[0] > tol) {
        const right = q.minX - p.maxX;
        const left = p.minX - q.maxX;
        if (right >= -tol) hits.push({ axis: "x", sign: 1, gap: right, across: overlapZ, height });
        else if (left >= -tol) hits.push({ axis: "x", sign: -1, gap: left, across: overlapZ, height });
      }
      if (overlapX[1] - overlapX[0] > tol) {
        const front = q.minZ - p.maxZ;
        const back = p.minZ - q.maxZ;
        if (front >= -tol) hits.push({ axis: "z", sign: 1, gap: front, across: overlapX, height });
        else if (back >= -tol) hits.push({ axis: "z", sign: -1, gap: back, across: overlapX, height });
      }
    }
  if (hits.length === 0) return null;
  const min = Math.min(...hits.map((h) => h.gap));
  if (min > ADJACENCY_RANGE_MM) return null;
  const best = hits.find((h) => h.gap === min)!;
  // The whole area at that distance on that face (several volumes may share it).
  const same = hits.filter((h) => h.axis === best.axis && h.sign === best.sign && h.gap <= min + tol);
  const across: [number, number] = [Math.min(...same.map((h) => h.across[0])), Math.max(...same.map((h) => h.across[1]))];
  const height: [number, number] = [Math.min(...same.map((h) => h.height[0])), Math.max(...same.map((h) => h.height[1]))];
  const { right, front } = localAxes(a.placement.rotationDeg);
  const dir = best.axis === "x" ? right : front;
  const faceA = faceToward(a, dir.x * best.sign, dir.z * best.sign);
  const faceB = faceToward(b, -dir.x * best.sign, -dir.z * best.sign);
  const contact = min <= tol;
  return {
    a: a.id,
    faceA,
    b: b.id,
    faceB,
    separationMm: contact ? 0 : Math.round(min),
    contact,
    docked: isDocked(a, b, faceA, faceB),
    across: [Math.round(across[0]), Math.round(across[1])],
    height: [Math.round(height[0]), Math.round(height[1])],
  };
}

/**
 * Every face-to-face relationship within ADJACENCY_RANGE_MM between the arrangement's modules, and the
 * connected assemblies (modules in contact or docked, transitively), each ordered left to right.
 * Deterministic: pairs in arrangement order.
 */
export function furnitureAdjacency(arrangement: Pick<Arrangement, "modules">): FurnitureAdjacency {
  const modules = arrangement.modules;
  const relations: ModuleRelation[] = [];
  for (let i = 0; i < modules.length; i++)
    for (let j = i + 1; j < modules.length; j++) {
      const r = relate(modules[i], modules[j]);
      if (r) relations.push(r);
    }
  // Connected assemblies: union of modules in contact or docked.
  const parent = new Map(modules.map((m) => [m.id, m.id]));
  const root = (id: ModuleId): ModuleId => (parent.get(id) === id ? id : root(parent.get(id)!));
  for (const r of relations) if (r.contact || r.docked) parent.set(root(r.b), root(r.a));
  const groups = new Map<ModuleId, ModuleInstance[]>();
  for (const m of modules) groups.set(root(m.id), [...(groups.get(root(m.id)) ?? []), m]);
  const assemblies: FurnitureAssembly[] = [];
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    // Left to right along the first member's width axis, by each member's real volumes.
    const ref = members[0];
    const along = (m: ModuleInstance) => {
      const boxes = boxesIn(m, ref);
      return (Math.min(...boxes.map((b) => b.minX)) + Math.max(...boxes.map((b) => b.maxX))) / 2;
    };
    assemblies.push({ modules: [...members].sort((x, y) => along(x) - along(y)).map((m) => m.id) });
  }
  return { relations, assemblies };
}

