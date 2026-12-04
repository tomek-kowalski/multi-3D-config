import type { ModuleId, ModuleInstance } from "../modules/types";
import type { RoomConfiguration } from "../room/types";
import type { PlacedBox, Placement } from "../spatial/geometry";
import { placedCollisionBoxes } from "./spatial";
import { GEOMETRY_EPSILON_MM, insideRoom } from "./wallContact";
import type { Arrangement } from "./types";

/**
 * Room containment: the one hard rule every committed arrangement obeys — each module's physical
 * volume in its displayed state (the authoritative collision boxes: real dimensions, rotation,
 * geometry offsets, operating state and mounting height) lies inside the room's interior, between the
 * four walls, above the floor and below the ceiling. Touching a wall, the floor or the ceiling is
 * inside (same tolerance as `insideRoom`). The operation envelope (the space swept while unfolding) is
 * operational clearance, not physical geometry, and stays a warning of the collision report.
 *
 * Every arrangement change is validated here before it is committed (see the arrangement store).
 */

interface Bounds {
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  readonly minY: number;
  readonly maxY: number;
}

function boundsOf(boxes: readonly PlacedBox[]): Bounds | null {
  if (boxes.length === 0) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  let minZ = Infinity;
  let maxZ = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const box of boxes) {
    for (const c of box.corners) {
      minX = Math.min(minX, c.x);
      maxX = Math.max(maxX, c.x);
      minZ = Math.min(minZ, c.z);
      maxZ = Math.max(maxZ, c.z);
    }
    minY = Math.min(minY, box.yMin);
    maxY = Math.max(maxY, box.yMax);
  }
  return { minX, maxX, minZ, maxZ, minY, maxY };
}

/**
 * How far (mm) the module's physical volume reaches beyond the room at its worst point: behind a wall,
 * below the floor or above the ceiling. 0 when it is inside (contact included).
 */
export function outsideRoomDepthMm(room: RoomConfiguration, module: ModuleInstance): number {
  const boxes = placedCollisionBoxes(module);
  if (insideRoom(room, boxes)) return 0;
  const b = boundsOf(boxes);
  if (!b) return 0;
  return Math.max(0, -b.minX, b.maxX - room.width, -b.minZ, b.maxZ - room.depth, -b.minY, b.maxY - room.height);
}

export function isInsideRoom(room: RoomConfiguration, module: ModuleInstance): boolean {
  return insideRoom(room, placedCollisionBoxes(module));
}

/** Modules of the arrangement that are (partly) outside the room. */
export function modulesOutsideRoom(arrangement: Arrangement): ModuleId[] {
  return arrangement.modules.filter((m) => !isInsideRoom(arrangement.room, m)).map((m) => m.id);
}

/**
 * The modules a candidate arrangement would put outside the room, compared with the committed one: a
 * module that was inside (or is new) must stay inside; a module that is already outside (an imported or
 * previously saved arrangement) may change only without reaching further out, so every edit that brings
 * it back — or leaves its placement alone — is still possible. Empty: the candidate may be committed.
 */
export function containmentViolations(previous: Arrangement | null, candidate: Arrangement): ModuleId[] {
  const before = new Map<ModuleId, number>();
  if (previous) for (const m of previous.modules) before.set(m.id, outsideRoomDepthMm(previous.room, m));
  const violations: ModuleId[] = [];
  for (const instance of candidate.modules) {
    const depth = outsideRoomDepthMm(candidate.room, instance);
    if (depth === 0) continue;
    const was = before.get(instance.id) ?? 0;
    if (depth > was + GEOMETRY_EPSILON_MM) violations.push(instance.id);
  }
  return violations;
}

/** Shift (mm) along one axis that brings [min, max] into [0, size]; null when it is longer than the room. */
function axisShift(min: number, max: number, size: number): number | null {
  if (max - min > size + GEOMETRY_EPSILON_MM) return null;
  if (min < -GEOMETRY_EPSILON_MM) return -min;
  if (max > size + GEOMETRY_EPSILON_MM) return size - max;
  return 0;
}

/** Whole millimetres, rounded away from the boundary that was crossed (never back into it). */
const wholeShift = (shift: number) => (shift > 0 ? Math.ceil(shift - GEOMETRY_EPSILON_MM) : shift < 0 ? Math.floor(shift + GEOMETRY_EPSILON_MM) : 0);

/**
 * The placement nearest to `placement` (same rotation and state; moved straight in, per axis, by whole
 * millimetres) at which the module lies completely inside the room — `placement` itself when it already
 * does. Walls are axis-aligned, so this is the exact constrained position (it slides along a wall
 * instead of stopping). null when the module cannot fit in this orientation at all (larger than the
 * room). Used to constrain dragging and to bring furniture that is outside back into the room.
 */
export function constrainIntoRoom(room: RoomConfiguration, module: ModuleInstance, placement: Placement = module.placement): Placement | null {
  const candidate = { ...module, placement };
  const b = boundsOf(placedCollisionBoxes(candidate));
  if (!b) return placement;
  const dx = axisShift(b.minX, b.maxX, room.width);
  const dz = axisShift(b.minZ, b.maxZ, room.depth);
  const dy = axisShift(b.minY, b.maxY, room.height);
  if (dx === null || dz === null || dy === null) return null;
  const next: Placement = {
    ...placement,
    x: placement.x + wholeShift(dx),
    z: placement.z + wholeShift(dz),
    y: Math.max(0, placement.y + wholeShift(dy)),
  };
  return isInsideRoom(room, { ...module, placement: next }) ? next : null;
}
