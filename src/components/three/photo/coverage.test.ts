import { describe, expect, it } from "vitest";
import { addModule, setPlacement } from "@/domain/arrangement/operations";
import type { Arrangement } from "@/domain/arrangement/types";
import { DEFAULT_ROOM } from "@/domain/room/defaults";
import { coverageCamera, moduleCoverage, planCoverage, planPhotoViews } from "./photoCamera";

const ASPECT = 16 / 9;

function place(a: Arrangement, type: string, placement: { x: number; z: number; rotationDeg: number }): Arrangement {
  const added = addModule(a, type);
  if (!added.ok) throw new Error(JSON.stringify(added.issues));
  const placed = setPlacement(added.value.arrangement, added.value.id, placement);
  if (!placed.ok) throw new Error(JSON.stringify(placed.issues));
  return placed.value.arrangement;
}

const room = { ...DEFAULT_ROOM, width: 6000, depth: 4500 };

describe("camera coverage for AI source views", () => {
  it("one view when every front faces the same way along one wall", () => {
    let a: Arrangement = { room, modules: [] };
    a = place(a, "cabinet", { x: 1200, z: 400, rotationDeg: 0 });
    a = place(a, "cabinet", { x: 2400, z: 400, rotationDeg: 0 });
    const plan = planCoverage(a, ASPECT);
    expect(plan.views).toHaveLength(1);
    expect(plan.views[0]).toMatchObject({ kind: "standard" });
    expect(plan.uncovered).toEqual([]);
  });

  it("two complementary views when furniture stands on opposite walls facing each other", () => {
    let a: Arrangement = { room, modules: [] };
    a = place(a, "cabinet", { x: 1500, z: 400, rotationDeg: 0 }); // back wall, front towards +Z
    a = place(a, "cabinet", { x: 4500, z: 4100, rotationDeg: 180 }); // front wall, front towards −Z
    // No standard view shows both fronts: one of them is always turned away.
    for (const v of planPhotoViews(a, 3, ASPECT)) expect(moduleCoverage(v.camera, a.modules)).toContain("front_turned_away");
    const plan = planCoverage(a, ASPECT);
    expect(plan.views).toHaveLength(2);
    expect(plan.uncovered).toEqual([]);
    // Each module is presented by one of the proposed views, with its own camera.
    expect(new Set(plan.views.flatMap((v) => v.moduleIds))).toEqual(new Set(a.modules.map((m) => m.id)));
  });

  it("frames a complementary view on its group only, and checks fronts, not just the frustum", () => {
    let a: Arrangement = { room, modules: [] };
    a = place(a, "cabinet", { x: 1500, z: 400, rotationDeg: 0 });
    a = place(a, "cabinet", { x: 4500, z: 4100, rotationDeg: 180 });
    const [back, front] = a.modules;
    const facingBack = coverageCamera(a, [back.id], 0, 18, ASPECT);
    expect(facingBack.id).toBe("coverage");
    const misses = moduleCoverage(facingBack.camera, a.modules);
    expect(misses[0]).toBeNull();
    expect(misses[1]).not.toBeNull(); // the other module is behind the camera or turned away
    // Looking at the back of a module is not coverage even when it is in the frame.
    const behind = coverageCamera(a, [front.id], 0, 18, ASPECT);
    expect(moduleCoverage(behind.camera, a.modules)[1]).toBe("front_turned_away");
  });

  it("an empty room needs one view and leaves nothing uncovered", () => {
    expect(planCoverage({ room, modules: [] }, ASPECT)).toMatchObject({ views: [{ kind: "standard" }], uncovered: [] });
  });
});
