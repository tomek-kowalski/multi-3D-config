"use client";

import { Edges } from "@react-three/drei";
import { useFrame, useThree, type ThreeEvent } from "@react-three/fiber";
import { Suspense, useEffect, useRef } from "react";
import { Group, Mesh, Plane, Raycaster, Vector2, Vector3 } from "three";
import type { BoxMm } from "@/domain/compartments/types";
import { getFurnitureType } from "@/domain/modules/registry";
import type { ModuleInstance } from "@/domain/modules/types";
import { useArrangementStore } from "@/store/useArrangementStore";
import { CLICK_TOLERANCE_PX } from "../PanelMesh";
import { technicalOverlays } from "../debug";
import { photoTag } from "../photo/tags";
import { mmToM } from "../units";
import { getModuleRenderer } from "./moduleRenderers";
import { isFrontmostHit } from "./sceneSelection";

/** A right-drag pans the camera; only a right click (no pointer movement) opens the furniture menu. */
export function opensContextMenu(pointerTravelPx: number): boolean {
  return pointerTravelPx <= CLICK_TOLERANCE_PX;
}

const SELECT_COLOR = "#2563eb";
const COLLISION_COLOR = "#dc2626";
const ENVELOPE_COLOR = "#f59e0b";
/** Drag positions snap to this grid (mm); exact values are typed in the menu. */
const DRAG_SNAP_MM = 10;

function VolumeBox({ box, color, opacity, edges = true, loading = false }: { box: BoxMm; color: string; opacity: number; edges?: boolean; loading?: boolean }) {
  const { position: p, dimensions: d } = box;
  return (
    <mesh
      position={[mmToM(p.x + d.width / 2), mmToM(p.y + d.height / 2), mmToM(p.z + d.depth / 2)]}
      scale={[mmToM(d.width) + 0.004, mmToM(d.height) + 0.004, mmToM(d.depth) + 0.004]}
      raycast={() => null}
      userData={loading ? photoTag("loading") : undefined}
    >
      <boxGeometry />
      <meshBasicMaterial color={color} transparent opacity={opacity} depthWrite={false} />
      {edges && <Edges color={color} />}
    </mesh>
  );
}


/** Id of the docking preview in the status outlines (FurnitureOutlines). */
export const DOCKING_PREVIEW_ID = "docking-preview";
const PREVIEW_OPACITY = 0.45;

/** Makes the preview's own (per-instance) materials translucent; the real furniture is never touched. */
function Translucent({ children }: { children: React.ReactNode }) {
  const ref = useRef<Group>(null);
  useFrame(() => {
    ref.current?.traverse((o) => {
      if (!(o instanceof Mesh)) return;
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
        if (m.opacity === PREVIEW_OPACITY && m.transparent) continue;
        m.transparent = true;
        m.opacity = PREVIEW_OPACITY;
        m.depthWrite = false;
        m.needsUpdate = true;
      }
    });
  });
  return <group ref={ref}>{children}</group>;
}

/**
 * Preview of a docking proposal (next to another module or against a wall): the furniture itself at the
 * proposed position, translucent, with a green outline (red when the position is impossible; see
 * FurnitureOutlines). The module stays where it is until the customer confirms. Never part of photos.
 */
export function DockingPreview() {
  const proposal = useArrangementStore((s) => s.dockingProposal);
  const docked = useArrangementStore((s) => s.arrangement.modules.find((m) => m.id === s.dockingProposal?.moduleId));
  if (!proposal || !docked) return null;
  const type = getFurnitureType(docked.typeId);
  const footprint = type.footprint(docked.configuration);
  const { placement } = proposal;
  const renderModule = getModuleRenderer(docked.typeId);
  return (
    <group
      position={[mmToM(placement.x), mmToM(placement.y), mmToM(placement.z)]}
      rotation={[0, (placement.rotationDeg * Math.PI) / 180, 0]}
      userData={{ moduleId: DOCKING_PREVIEW_ID, photoExclude: true }}
      raycast={() => null}
    >
      <group position={[-mmToM(footprint.width) / 2, 0, -mmToM(footprint.depth) / 2]}>
        <Suspense fallback={null}>
          <Translucent>{renderModule({ module: { ...docked, placement }, editing: false })}</Translucent>
        </Suspense>
      </group>
    </group>
  );
}

/** Placeholder while a model loads. */
function LoadingBox({ box }: { box: BoxMm }) {
  return <VolumeBox box={box} color="#a8a29e" opacity={0.25} loading />;
}

/** The active drag, if any. Kept outside React: it only lives between pointer down and up. */
const drag: { moduleId: string | null; offsetX: number; offsetZ: number; startX: number; startY: number; moved: boolean } = {
  moduleId: null,
  offsetX: 0,
  offsetZ: 0,
  startX: 0,
  startY: 0,
  moved: false,
};

type ControlsLike = { enabled: boolean } | null;

/**
 * Moves the selected module while the pointer is down: intersects the pointer ray with the floor and
 * writes the new centre through `dragTo`: the same validated `setPlacement` as the numeric inputs, kept
 * inside the room (at a wall the module stops and slides along it, it never leaves the room).
 */
function useDrag(instance: ModuleInstance) {
  const get = useThree((s) => s.get);
  const dragTo = useArrangementStore((s) => s.dragTo);
  const id = instance.id;

  useEffect(() => {
    const { gl } = get();
    const element = gl.domElement;
    const raycaster = new Raycaster();
    const plane = new Plane(new Vector3(0, 1, 0), 0);
    const hit = new Vector3();
    const ndc = new Vector2();
    const onMove = (event: PointerEvent) => {
      if (drag.moduleId !== id) return;
      if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < CLICK_TOLERANCE_PX) return;
      if (!drag.moved) useArrangementStore.getState().setDragging(id);
      drag.moved = true;
      const rect = element.getBoundingClientRect();
      ndc.set(((event.clientX - rect.left) / rect.width) * 2 - 1, -((event.clientY - rect.top) / rect.height) * 2 + 1);
      raycaster.setFromCamera(ndc, get().camera);
      const point = raycaster.ray.intersectPlane(plane, hit);
      if (!point) return;
      const snap = (v: number) => Math.round(v / DRAG_SNAP_MM) * DRAG_SNAP_MM;
      dragTo(id, snap(point.x * 1000 + drag.offsetX), snap(point.z * 1000 + drag.offsetZ));
      // Live docking preview (the question is asked once, on drop).
      useArrangementStore.getState().proposeDockingFor(id);
      get().invalidate();
    };
    const onUp = () => {
      if (drag.moduleId !== id) return;
      const moved = drag.moved;
      drag.moduleId = null;
      const store = useArrangementStore.getState();
      store.setDragging(null);
      // A moved module may now be next to another one: offer docking once (applied only on confirmation).
      if (moved) store.proposeDockingFor(id);
      const controls = get().controls as unknown as ControlsLike;
      if (controls) controls.enabled = true;
      element.style.cursor = "";
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
    return () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
  }, [get, id, dragTo]);

  return (event: ThreeEvent<PointerEvent>) => {
    if (event.button !== 0) return;
    // Something in front of this module was pressed: no drag (the press belongs to that object).
    if (!isFrontmostHit(event.intersections, id)) return;
    event.stopPropagation();
    const point = event.ray.intersectPlane(new Plane(new Vector3(0, 1, 0), 0), new Vector3());
    if (!point) return;
    const { placement } = useArrangementStore.getState().arrangement.modules.find((m) => m.id === id) ?? instance;
    Object.assign(drag, {
      moduleId: id,
      offsetX: placement.x - point.x * 1000,
      offsetZ: placement.z - point.z * 1000,
      startX: event.nativeEvent.clientX,
      startY: event.nativeEvent.clientY,
      moved: false,
    });
    const { controls, gl } = get();
    if (controls) (controls as unknown as { enabled: boolean }).enabled = false;
    gl.domElement.style.cursor = "grabbing";
  };
}

/**
 * One placed module: positioned and rotated by its placement, drawn by its type's renderer (the
 * technical volumes only in geometry debugging). Click selects (the open menu tab stays: in A the
 * selected card shows its action toolbar, B shows the selected module); dragging the selected module moves
 * it on the floor.
 */
export function ModuleObject({ module, selected, colliding }: { module: ModuleInstance; selected: boolean; colliding: boolean }) {
  const select = useArrangementStore((s) => s.selectModule);
  const openContextMenu = useArrangementStore((s) => s.openContextMenu);
  const type = getFurnitureType(module.typeId);
  const footprint = type.footprint(module.configuration);
  const boxes = type.collisionBoxes(module.configuration, module.state);
  const envelope = type.operationEnvelope(module.configuration);
  const renderModule = getModuleRenderer(module.typeId);
  const startDrag = useDrag(module);
  const overlays = technicalOverlays(selected, colliding);

  return (
    <group
      position={[mmToM(module.placement.x), mmToM(module.placement.y), mmToM(module.placement.z)]}
      rotation={[0, (module.placement.rotationDeg * Math.PI) / 180, 0]}
      // Identifies the module's meshes for the status outlines (FurnitureOutlines).
      userData={{ moduleId: module.id }}
      onClick={(event: ThreeEvent<MouseEvent>) => {
        if (event.delta > CLICK_TOLERANCE_PX) return;
        if (!selected) {
          event.stopPropagation();
          select(module.id);
        }
      }}
      onPointerDown={selected ? startDrag : undefined}
      onContextMenu={(event: ThreeEvent<MouseEvent>) => {
        if (!opensContextMenu(event.delta)) return;
        event.stopPropagation();
        event.nativeEvent.preventDefault();
        openContextMenu(module.id, event.nativeEvent.clientX, event.nativeEvent.clientY);
      }}
    >
      <group position={[-mmToM(footprint.width) / 2, 0, -mmToM(footprint.depth) / 2]}>
        <Suspense fallback={<LoadingBox box={boxes[0]} />}>
          {renderModule({ module, editing: selected })}
        </Suspense>
        {/* Technical volumes: developer debugging only (see debug.ts); the calculations never use them. */}
        {overlays.selection && boxes.map((b, i) => <VolumeBox key={`s${i}`} box={b} color={SELECT_COLOR} opacity={0.04} />)}
        {overlays.collision && boxes.map((b, i) => <VolumeBox key={`c${i}`} box={b} color={COLLISION_COLOR} opacity={0.12} />)}
        {overlays.envelope && envelope?.map((b, i) => <VolumeBox key={`e${i}`} box={b} color={ENVELOPE_COLOR} opacity={0.05} />)}
      </group>
    </group>
  );
}
