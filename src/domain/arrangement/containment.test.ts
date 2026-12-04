import { describe, expect, it } from "vitest";
import type { ModuleInstance } from "../modules/types";
import { DEFAULT_ROOM } from "../room/defaults";
import type { RoomConfiguration } from "../room/types";
import { constrainIntoRoom, containmentViolations, isInsideRoom, outsideRoomDepthMm } from "./containment";
import { addModule } from "./operations";
import { placedCollisionBoxes } from "./spatial";
import type { Arrangement } from "./types";

const room: RoomConfiguration = { ...DEFAULT_ROOM, width: 4000, depth: 3500, height: 2600, openings: [] };

function cabinet(): ModuleInstance {
  const result = addModule({ room, modules: [] }, "cabinet");
  if (!result.ok) throw new Error("cabinet");
  return result.value.arrangement.modules[0]; // 800 × 1800 × 500 mm
}

const at = (m: ModuleInstance, p: Partial<ModuleInstance["placement"]>): ModuleInstance => ({ ...m, placement: { ...m.placement, ...p } });

describe("room containment (shared mechanism)", () => {
  const c = cabinet();

  it("accepts furniture flush against every wall, in every corner, on the floor and under the ceiling", () => {
    for (const p of [
      { x: 400, z: 250 }, // back-left corner
      { x: 3600, z: 250 }, // back-right corner
      { x: 400, z: 3250 }, // front-left corner
      { x: 3600, z: 3250 }, // front-right corner
      { x: 2000, z: 1750, y: 800 }, // top exactly at the 2600 mm ceiling
    ]) {
      expect(isInsideRoom(room, at(c, p)), JSON.stringify(p)).toBe(true);
      expect(outsideRoomDepthMm(room, at(c, p))).toBe(0);
    }
  });

  it("rejects 1 mm beyond each wall, the floor and the ceiling, and measures how far", () => {
    expect(outsideRoomDepthMm(room, at(c, { x: 399 }))).toBe(1); // left
    expect(outsideRoomDepthMm(room, at(c, { x: 3601 }))).toBe(1); // right
    expect(outsideRoomDepthMm(room, at(c, { z: 249 }))).toBe(1); // back
    expect(outsideRoomDepthMm(room, at(c, { z: 3251 }))).toBe(1); // front
    expect(outsideRoomDepthMm(room, at(c, { y: 801 }))).toBe(1); // ceiling
    expect(outsideRoomDepthMm(room, at(c, { y: -1 }))).toBe(1); // floor
  });

  it("uses the real rotated geometry, not the centre or the unrotated footprint", () => {
    // Centre well inside, but turned by 45° the corners reach behind the left wall.
    const turned = at(c, { x: 450, z: 1750, rotationDeg: 45 });
    expect(isInsideRoom(room, turned)).toBe(false);
    const xs = placedCollisionBoxes(turned).flatMap((b) => b.corners.map((p) => p.x));
    expect(Math.min(...xs)).toBeLessThan(0);
    expect(isInsideRoom(room, at(c, { x: 2000, z: 1750, rotationDeg: 45 }))).toBe(true);
  });

  it("allows a change only when no module ends up (further) outside the room", () => {
    const inside: Arrangement = { room, modules: [at(c, { x: 2000 })] };
    expect(containmentViolations(inside, { room, modules: [at(c, { x: 3601 })] })).toEqual([c.id]);
    expect(containmentViolations(inside, { room, modules: [at(c, { x: 3600 })] })).toEqual([]);
    // A new module must be inside from the start.
    expect(containmentViolations(inside, { room, modules: [...inside.modules, { ...at(c, { x: -100 }), id: "module-9" }] })).toEqual(["module-9"]);
    // Already outside (loaded design): moving back in or leaving it is fine, moving further out is not.
    const outside: Arrangement = { room, modules: [at(c, { x: 300 })] };
    expect(containmentViolations(outside, { room, modules: [at(c, { x: 350 })] })).toEqual([]);
    expect(containmentViolations(outside, { room, modules: [at(c, { x: 300, z: 800 })] })).toEqual([]);
    expect(containmentViolations(outside, { room, modules: [at(c, { x: 200 })] })).toEqual([c.id]);
    // A smaller room is checked against the furniture already in it.
    const flushRight: Arrangement = { room, modules: [at(c, { x: 3600 })] };
    expect(containmentViolations(flushRight, { room: { ...room, width: 3999 }, modules: flushRight.modules })).toEqual([c.id]);
  });

  it("constrains a requested position to the room by sliding along the walls, flush and in whole millimetres", () => {
    expect(constrainIntoRoom(room, c, { ...c.placement, x: -5000, z: 1000 })).toMatchObject({ x: 400, z: 1000 });
    expect(constrainIntoRoom(room, c, { ...c.placement, x: 9000, z: 9000 })).toMatchObject({ x: 3600, z: 3250 });
    expect(constrainIntoRoom(room, c, { ...c.placement, x: 2000, z: 1000 })).toMatchObject({ x: 2000, z: 1000 });
    // Rotated by an arbitrary angle: the result is inside and touches the wall (no artificial gap).
    const turned = constrainIntoRoom(room, c, { ...c.placement, x: -800, z: 1750, rotationDeg: 30 })!;
    const moved = at(c, turned);
    expect(isInsideRoom(room, moved)).toBe(true);
    const minX = Math.min(...placedCollisionBoxes(moved).flatMap((b) => b.corners.map((p) => p.x)));
    expect(minX).toBeGreaterThanOrEqual(0);
    expect(minX).toBeLessThan(1);
  });

  it("returns null for furniture larger than the room in that orientation", () => {
    const narrow: RoomConfiguration = { ...room, width: 1000, depth: 1000, height: 1800 };
    const wide = { ...c, configuration: { ...(c.configuration as object), width: 1200 } } as ModuleInstance;
    expect(constrainIntoRoom(narrow, wide)).toBeNull();
  });
});
