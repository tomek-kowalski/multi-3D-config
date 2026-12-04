import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isInsideRoom, modulesOutsideRoom } from "@/domain/arrangement/containment";
import type { CabinetConfiguration } from "@/domain/furniture/types";
import { exportArrangementJson } from "@/domain/serialization/arrangementJson";
import { WALL_IDS } from "@/domain/room/types";
import { bindCabinetSession } from "./cabinetSession";
import { useArrangementStore } from "./useArrangementStore";
import { useConfiguratorStore } from "./useConfiguratorStore";

/**
 * Room containment is a hard rule: an operation that would put any furniture (partly) outside the room
 * is refused and the committed arrangement — positions, configurations, states, the room, the selection —
 * stays exactly as it was.
 */

const store = () => useArrangementStore.getState();
const moduleById = (id: string) => store().arrangement.modules.find((m) => m.id === id)!;

/** Runs a refused operation and proves nothing changed. */
function expectRefused(run: () => { ok: boolean; issues?: readonly { code: string }[] }, code?: string) {
  const before = store().arrangement;
  const selected = store().selectedModuleId;
  const result = run();
  expect(result.ok).toBe(false);
  if (code) expect((result as { issues: readonly { code: string }[] }).issues.map((i) => i.code)).toContain(code);
  expect(store().arrangement).toBe(before);
  expect(store().selectedModuleId).toBe(selected);
}

beforeEach(() => {
  store().reset();
  // An empty 4000 × 3500 × 2600 mm room without windows/doors: only containment is under test.
  store().replaceArrangement({ room: { ...store().arrangement.room, width: 4000, depth: 3500, height: 2600, openings: [] }, modules: [] });
});

describe("room containment — moving and rotating", () => {
  beforeEach(() => {
    expect(store().addModule("cabinet").ok).toBe(true); // module-1, 800 × 1800 × 500 mm, selected
    expect(store().setPlacement("module-1", { x: 2000, z: 1750 }).ok).toBe(true);
  });

  it("refuses positions beyond each of the four walls and accepts them flush against the wall", () => {
    expectRefused(() => store().setPlacement("module-1", { x: 399 }), "outside_room"); // left
    expectRefused(() => store().setPlacement("module-1", { x: 3601 }), "outside_room"); // right
    expectRefused(() => store().setPlacement("module-1", { z: 249 }), "outside_room"); // back
    expectRefused(() => store().setPlacement("module-1", { z: 3251 }), "outside_room"); // front
    for (const p of [{ x: 400 }, { x: 3600 }, { z: 250 }, { z: 3250 }]) expect(store().setPlacement("module-1", p).ok).toBe(true);
  });

  it("refuses corners beyond the room and accepts the exact corners", () => {
    expectRefused(() => store().setPlacement("module-1", { x: 399, z: 249 }), "outside_room");
    expectRefused(() => store().setPlacement("module-1", { x: 3601, z: 3251 }), "outside_room");
    expect(store().setPlacement("module-1", { x: 400, z: 250 }).ok).toBe(true);
    expect(store().setPlacement("module-1", { x: 3600, z: 3250 }).ok).toBe(true);
    expect(isInsideRoom(store().arrangement.room, moduleById("module-1"))).toBe(true);
  });

  it("refuses a mounting height above the ceiling (and below the floor), accepts touching the ceiling", () => {
    expectRefused(() => store().setPlacement("module-1", { y: 801 }), "outside_room");
    expectRefused(() => store().setPlacement("module-1", { y: -1 }));
    expect(store().setPlacement("module-1", { y: 800 }).ok).toBe(true);
  });

  it("refuses rotations (90° and arbitrary angles) that would turn the furniture through a wall", () => {
    expect(store().setPlacement("module-1", { x: 400, z: 250 }).ok).toBe(true); // in the back-left corner
    expectRefused(() => store().rotateModule("module-1", 90), "outside_room");
    expectRefused(() => store().setPlacement("module-1", { rotationDeg: 33 }), "outside_room");
    expect(store().setPlacement("module-1", { x: 2000, z: 1750 }).ok).toBe(true);
    expect(store().rotateModule("module-1", 90).ok).toBe(true);
    expect(store().setPlacement("module-1", { rotationDeg: 33 }).ok).toBe(true);
  });

  it("snaps to every wall flush and inside the room", () => {
    for (const wall of WALL_IDS) {
      expect(store().snapToWall("module-1", wall).ok).toBe(true);
      expect(isInsideRoom(store().arrangement.room, moduleById("module-1"))).toBe(true);
    }
  });

  it("constrains dragging to the room: the furniture stops at (and slides along) the wall, never leaves", () => {
    expect(store().dragTo("module-1", -3000, 1000).ok).toBe(true);
    expect(moduleById("module-1").placement).toMatchObject({ x: 400, z: 1000 });
    expect(store().dragTo("module-1", 9000, 9000).ok).toBe(true);
    expect(moduleById("module-1").placement).toMatchObject({ x: 3600, z: 3250 });
    expect(modulesOutsideRoom(store().arrangement)).toEqual([]);
    // Rotated by an arbitrary angle it is kept inside as well.
    expect(store().setPlacement("module-1", { x: 2000, z: 1750, rotationDeg: 30 }).ok).toBe(true);
    expect(store().dragTo("module-1", -500, -500).ok).toBe(true);
    expect(isInsideRoom(store().arrangement.room, moduleById("module-1"))).toBe(true);
  });
});

describe("room containment — adding, duplicating, adjacent placement", () => {
  it("refuses duplicating or adding next to furniture standing against a wall on that side", () => {
    expect(store().addModule("cabinet").ok).toBe(true);
    expect(store().setPlacement("module-1", { x: 3600, z: 250 }).ok).toBe(true);
    expectRefused(() => store().duplicateSelected("right"), "no_space_beside");
    expectRefused(() => store().addModuleNextTo("cabinet", "right"), "no_space_beside");
    expect(store().duplicateSelected("left").ok).toBe(true);
    expect(modulesOutsideRoom(store().arrangement)).toEqual([]);
  });

  it("refuses adding furniture larger than the room", () => {
    expect(store().setRoomDimension("width", 2000).ok).toBe(true);
    expect(store().setRoomDimension("depth", 2000).ok).toBe(true);
    // ClickBed O is 2162 mm wide: it fits in no orientation.
    expectRefused(() => store().addModule("clickbed-o"), "outside_room");
    expect(store().arrangement.modules).toHaveLength(0);
  });
});

describe("room containment — configuration, operating state, room size", () => {
  it("refuses a larger cabinet that would grow into the wall", () => {
    expect(store().addModule("cabinet").ok).toBe(true);
    expect(store().setPlacement("module-1", { x: 3600, z: 1750 }).ok).toBe(true); // flush with the right wall
    const config = moduleById("module-1").configuration as CabinetConfiguration;
    expectRefused(() => store().updateModuleConfiguration("module-1", { ...config, width: 900 }), "outside_room");
    expectRefused(() => store().updateModuleConfiguration("module-1", { ...config, height: 2601 }));
    expect(store().updateModuleConfiguration("module-1", { ...config, width: 700 }).ok).toBe(true);
  });

  it("refuses unfolding a ClickBed whose bed would leave the room; unfolds it where it fits", () => {
    expect(store().addModule("clickbed-o").ok).toBe(true); // against the back wall, folded
    expect(store().setModuleState("module-1", "unfolded").ok).toBe(true);
    expect(store().setModuleState("module-1", "folded").ok).toBe(true);
    // Folded against the front wall, but facing it: unfolding would go through the wall.
    expect(store().setPlacement("module-1", { z: 3300 }).ok).toBe(true);
    expectRefused(() => store().setModuleState("module-1", "unfolded"));
    expect(moduleById("module-1").state).toBe("folded");
  });

  it("refuses shrinking the room below the furniture in it, and allows any size that still holds it", () => {
    expect(store().addModule("cabinet").ok).toBe(true);
    expect(store().setPlacement("module-1", { x: 3600, z: 3250 }).ok).toBe(true); // front-right corner
    expectRefused(() => store().setRoomDimension("width", 3999), "room_too_small_for_module");
    expectRefused(() => store().setRoomDimension("depth", 3499), "room_too_small_for_module");
    expect(store().setPlacement("module-1", { y: 800 }).ok).toBe(true);
    expectRefused(() => store().setRoomDimension("height", 2599), "room_too_small_for_module");
    expect(store().setRoomDimension("width", 5000).ok).toBe(true);
    expect(store().setRoomDimension("width", 4000).ok).toBe(true);
  });
});

describe("room containment — cabinet editing session", () => {
  let unbind: () => void;
  beforeEach(() => {
    useConfiguratorStore.getState().reset();
    unbind = bindCabinetSession();
  });
  afterEach(() => unbind());

  it("rejects a cabinet dimension that would reach through a wall at the edited field; both stores keep the last valid configuration", () => {
    expect(store().addModule("cabinet").ok).toBe(true);
    expect(store().setPlacement("module-1", { x: 3600, z: 1750 }).ok).toBe(true);
    const before = store().arrangement;
    const result = useConfiguratorStore.getState().setNumericField("width", 900);
    expect(result.ok).toBe(false);
    expect(useConfiguratorStore.getState().pendingInputs.width?.errors.map((e) => e.code)).toEqual(["outside_room"]);
    expect(useConfiguratorStore.getState().configuration.width).toBe(800);
    expect(store().arrangement).toBe(before);
    // Away from the wall the same change is fine.
    expect(store().setPlacement("module-1", { x: 2000 }).ok).toBe(true);
    expect(useConfiguratorStore.getState().setNumericField("width", 900).ok).toBe(true);
    expect((moduleById("module-1").configuration as CabinetConfiguration).width).toBe(900);
  });
});

describe("room containment — loaded designs that are already invalid", () => {
  function importOutside() {
    expect(store().addModule("cabinet").ok).toBe(true);
    expect(store().addModule("cabinet").ok).toBe(true);
    const json = exportArrangementJson({
      ...store().arrangement,
      modules: store().arrangement.modules.map((m) => (m.id === "module-2" ? { ...m, placement: { ...m.placement, x: -300, z: 1750 } } : m)),
    });
    expect(store().importJson(json).ok).toBe(true);
  }

  it("keeps the imported design unaltered, selects the piece outside and explains it", () => {
    importOutside();
    expect(moduleById("module-2").placement.x).toBe(-300);
    expect(store().selectedModuleId).toBe("module-2");
    expect(store().notice?.map((i) => i.code)).toEqual(["loaded_outside_room"]);
  });

  it("allows only edits that do not push it further out, and brings it back on request", () => {
    importOutside();
    expectRefused(() => store().setPlacement("module-2", { x: -400 }), "outside_room");
    expect(store().setPlacement("module-2", { z: 1500 }).ok).toBe(true); // along the wall, no further out
    expect(store().setPlacement("module-1", { x: 2000 }).ok).toBe(true); // other furniture stays editable
    expect(store().bringIntoRoom("module-2").ok).toBe(true);
    expect(moduleById("module-2").placement).toMatchObject({ x: 400, z: 1500 });
    expect(modulesOutsideRoom(store().arrangement)).toEqual([]);
    expect(store().selectedModuleId).toBe("module-2");
    expect(store().notice).toBeNull();
  });

  it("dragging an outside piece brings it into the room", () => {
    importOutside();
    expect(store().dragTo("module-2", -300, 1750).ok).toBe(true);
    expect(isInsideRoom(store().arrangement.room, moduleById("module-2"))).toBe(true);
  });

  it("explains when a loaded piece cannot fit the room at all", () => {
    store().replaceArrangement({ ...store().arrangement, room: { ...store().arrangement.room, width: 1000, depth: 1000 } });
    expect(store().addModule("cabinet").ok).toBe(true);
    const json = exportArrangementJson({
      ...store().arrangement,
      modules: store().arrangement.modules.map((m) => ({ ...m, configuration: { ...(m.configuration as CabinetConfiguration), width: 1200 } })),
    });
    expect(store().importJson(json).ok).toBe(true);
    expectRefused(() => store().bringIntoRoom("module-1"), "cannot_fit_room");
  });
});
