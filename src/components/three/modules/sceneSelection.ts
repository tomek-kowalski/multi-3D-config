import type { Object3D } from "three";
import { useArrangementStore } from "@/store/useArrangementStore";
import { useConfiguratorStore } from "@/store/useConfiguratorStore";

/**
 * A click in the room that hit nothing selectable (empty space, floor, walls: these are not raycast).
 * Clears the cabinet compartment selection; a left click also deselects the furniture module, leaving
 * no module selected (nothing else is selected in its place). Orbit drags never get here: the canvas
 * reports a miss only for a click without pointer movement.
 */
export function handleSceneMiss(event: Pick<MouseEvent, "button">): void {
  useConfiguratorStore.getState().selectCompartment(null);
  if (event.button === 0) useArrangementStore.getState().selectModule(null);
}

/** The module (or opening outline id) an object belongs to: the nearest ancestor tagged with `moduleId`. */
function ownerId(object: Object3D | null): string | null {
  for (let o = object; o; o = o.parent) {
    const id = (o.userData as { moduleId?: unknown } | undefined)?.moduleId;
    if (typeof id === "string") return id;
  }
  return null;
}

/**
 * Whether the nearest object under the pointer belongs to `moduleId`. A drag may only start on the
 * module the customer actually pressed, never on a selected module behind another module or a window.
 */
export function isFrontmostHit(intersections: readonly { object: Object3D }[], moduleId: string): boolean {
  return intersections.length > 0 && ownerId(intersections[0].object) === moduleId;
}
