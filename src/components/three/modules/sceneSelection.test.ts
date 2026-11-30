import { BoxGeometry, Group, Mesh, type Object3D } from "three";
import { beforeEach, describe, expect, it } from "vitest";
import { ROOT_COMPARTMENT_ID } from "@/domain/furniture/defaults";
import { useArrangementStore } from "@/store/useArrangementStore";
import { useConfiguratorStore } from "@/store/useConfiguratorStore";
import { handleSceneMiss, isFrontmostHit } from "./sceneSelection";

const store = () => useArrangementStore.getState();
const LEFT = { button: 0 };
const RIGHT = { button: 2 };

/** A mesh inside a group tagged like ModuleObject / an opening (userData.moduleId). */
function tagged(id: string): Mesh {
  const group = new Group();
  group.userData = { moduleId: id };
  const inner = new Group();
  const mesh = new Mesh(new BoxGeometry());
  inner.add(mesh);
  group.add(inner);
  return mesh;
}
const hits = (...objects: Object3D[]) => objects.map((object) => ({ object }));

beforeEach(() => {
  store().reset();
  store().addModule("cabinet");
  store().addModule("cabinet");
});

describe("clicking outside the furniture (empty space, floor, wall)", () => {
  it("deselects the selected module and selects nothing else", () => {
    const [first, second] = store().arrangement.modules.map((m) => m.id);
    store().selectModule(second);
    handleSceneMiss(LEFT);
    expect(store().selectedModuleId).toBeNull();
    // No automatic fallback to another module, even after repeated misses.
    handleSceneMiss(LEFT);
    expect(store().selectedModuleId).toBeNull();
    expect(store().arrangement.modules.map((m) => m.id)).toEqual([first, second]);
  });

  it("leaves the arrangement (positions) untouched", () => {
    store().selectModule(store().arrangement.modules[0].id);
    const before = JSON.stringify(store().arrangement);
    handleSceneMiss(LEFT);
    expect(JSON.stringify(store().arrangement)).toBe(before);
  });

  it("also clears the cabinet compartment selection", () => {
    store().selectModule(store().arrangement.modules[0].id);
    useConfiguratorStore.getState().selectCompartment(ROOT_COMPARTMENT_ID);
    expect(useConfiguratorStore.getState().selectedCompartmentId).toBe(ROOT_COMPARTMENT_ID);
    handleSceneMiss(LEFT);
    expect(useConfiguratorStore.getState().selectedCompartmentId).toBeNull();
  });

  it("a right click on empty space keeps the selection (camera pan button)", () => {
    const id = store().arrangement.modules[0].id;
    store().selectModule(id);
    handleSceneMiss(RIGHT);
    expect(store().selectedModuleId).toBe(id);
  });

  it("with nothing selected stays with nothing selected", () => {
    store().selectModule(null);
    handleSceneMiss(LEFT);
    expect(store().selectedModuleId).toBeNull();
  });
});

describe("dragging starts only on the module actually pressed", () => {
  it("the selected module is the nearest hit: drag allowed", () => {
    expect(isFrontmostHit(hits(tagged("module-1"), tagged("module-2")), "module-1")).toBe(true);
  });

  it("another module stands in front of the selected one: no drag", () => {
    expect(isFrontmostHit(hits(tagged("module-2"), tagged("module-1")), "module-1")).toBe(false);
  });

  it("a window or door in front of the selected module: no drag", () => {
    expect(isFrontmostHit(hits(tagged("opening:window-1"), tagged("module-1")), "module-1")).toBe(false);
  });

  it("nothing hit, or an untagged object: no drag", () => {
    expect(isFrontmostHit([], "module-1")).toBe(false);
    expect(isFrontmostHit(hits(new Mesh()), "module-1")).toBe(false);
  });
});
