import { describe, expect, it } from "vitest";
import { DEFAULT_ROOM } from "../room/defaults";
import { furnitureAdjacency } from "./adjacency";
import { addModule, adjacentPlacement, setModuleState, setPlacement } from "./operations";
import { placedCollisionBoxes } from "./spatial";
import type { Arrangement } from "./types";

function unwrap<T>(r: { ok: true; value: T } | { ok: false; issues: readonly unknown[] }): T {
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
}

const ROOM = { ...DEFAULT_ROOM, width: 6000, depth: 4500, height: 2700, openings: [] };

/** Cabinet | ClickBed O Desk | cabinet, both cabinets docked to the bed with the configurator's docking. */
function deskBedBetweenCabinets(): Arrangement {
  let a: Arrangement = { room: ROOM, modules: [] };
  a = unwrap(addModule(a, "clickbed-o-desk")).arrangement;
  a = unwrap(setPlacement(a, "module-1", { x: 3000 })).arrangement;
  a = unwrap(addModule(a, "cabinet")).arrangement;
  a = unwrap(setPlacement(a, "module-2", adjacentPlacement(a.modules[0], a.modules[1], "left"))).arrangement;
  a = unwrap(addModule(a, "cabinet")).arrangement;
  return unwrap(setPlacement(a, "module-3", adjacentPlacement(a.modules[0], a.modules[2], "right"))).arrangement;
}

describe("furniture adjacency from real volumes and docking", () => {
  it("ClickBed O Desk between two cabinets: both contacts, their surfaces and the assembly order", () => {
    const { relations, assemblies } = furnitureAdjacency(deskBedBetweenCabinets());
    expect(relations).toEqual([
      { a: "module-1", faceA: "left", b: "module-2", faceB: "right", separationMm: 0, contact: true, docked: true, across: [0, 500], height: [0, 1589] },
      { a: "module-1", faceA: "right", b: "module-3", faceB: "left", separationMm: 0, contact: true, docked: true, across: [0, 500], height: [0, 1589] },
    ]);
    expect(assemblies).toEqual([{ modules: ["module-2", "module-1", "module-3"] }]);
  });

  it("states the exact separation of a facing gap, and nothing for distant or unrelated pieces", () => {
    let a = deskBedBetweenCabinets();
    const right = a.modules[2];
    a = unwrap(setPlacement(a, right.id, { x: right.placement.x + 37 })).arrangement;
    const { relations, assemblies } = furnitureAdjacency(a);
    expect(relations.find((r) => r.b === "module-3")).toMatchObject({ faceA: "right", faceB: "left", separationMm: 37, contact: false, docked: false });
    expect(assemblies).toEqual([{ modules: ["module-2", "module-1"] }]);
    a = unwrap(setPlacement(a, right.id, { x: right.placement.x + 900 })).arrangement;
    expect(furnitureAdjacency(a).relations.some((r) => r.b === "module-3")).toBe(false);
  });

  it("uses the volumes of the displayed state, not the footprint: an unfolded bed platform touching a cabinet front", () => {
    let a: Arrangement = { room: ROOM, modules: [] };
    a = unwrap(addModule(a, "clickbed-o-desk")).arrangement;
    a = unwrap(setPlacement(a, "module-1", { x: 3000 })).arrangement;
    a = unwrap(setModuleState(a, "module-1", "unfolded")).arrangement;
    // A cabinet turned to face the bed, its front against the end of the lowered platform.
    const platformEnd = Math.max(...placedCollisionBoxes(a.modules[0]).flatMap((b) => b.corners.map((c) => c.z)));
    a = unwrap(addModule(a, "cabinet")).arrangement;
    const cabinetDepth = Math.max(...placedCollisionBoxes(a.modules[1]).flatMap((b) => b.corners.map((c) => c.z))) - Math.min(...placedCollisionBoxes(a.modules[1]).flatMap((b) => b.corners.map((c) => c.z)));
    a = { ...a, modules: a.modules.map((m) => (m.id === "module-2" ? { ...m, placement: { x: 3000, y: 0, z: platformEnd + cabinetDepth / 2, rotationDeg: 180 } } : m)) };
    const [relation] = furnitureAdjacency(a).relations;
    expect(relation).toMatchObject({ a: "module-1", faceA: "front", b: "module-2", faceB: "front", separationMm: 0, contact: true, docked: false });
    // Folded, the platform is gone: the same placement leaves open space in front of the carcass.
    a = unwrap(setModuleState(a, "module-1", "folded")).arrangement;
    expect(furnitureAdjacency(a).relations.find((r) => r.b === "module-2")?.contact ?? false).toBe(false);
  });
});
