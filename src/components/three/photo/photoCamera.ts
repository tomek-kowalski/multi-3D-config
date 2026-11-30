import { Box3, Matrix4, PerspectiveCamera, Ray, Vector3 } from "three";
import { arrangementBounds, placedCollisionBoxes } from "@/domain/arrangement/spatial";
import type { RoomConfiguration, WallId } from "@/domain/room/types";
import { WALL_IDS } from "@/domain/room/types";
import { wallHiddenForCamera } from "../room/roomScene";
import type { ModuleInstance } from "@/domain/modules/types";

export type Vec3 = readonly [number, number, number];

/** Photographic lens: ~32 mm equivalent on full frame, natural perspective without wide-angle distortion. */
export const PHOTO_FOV_DEG = 40;
/** Default free space around the furniture in the frame (fraction of the half-frame); see PhotoSettings.frameMargin. */
export const FRAME_MARGIN = 0.1;
/** Floor and wall context around the furniture, in mm (clamped to the room). */
const CONTEXT_MM = 250;
const NEAR_M = 0.05;

/**
 * Camera views for the photos, as seen from the room's open front (+Z, out of the back wall):
 * 1. three-quarter view from the front right, 2. from the front left, 3. straight-on front view.
 * Azimuth: rotation about the vertical axis from the front (+ = right); elevation: above horizontal.
 * Lower than the editing views (eye level of a person standing in the room), so it reads as a photo.
 */
export const PHOTO_VIEWS = [
  { id: "front-right", azimuthDeg: 34, elevationDeg: 18 },
  { id: "front-left", azimuthDeg: -38, elevationDeg: 20 },
  { id: "front", azimuthDeg: 0, elevationDeg: 12 },
] as const;

/**
 * A standard view, or "coverage": a complementary view framed on a group of modules (planCoverage), used
 * when one view cannot show every configured front.
 */
export type PhotoViewId = (typeof PHOTO_VIEWS)[number]["id"] | "coverage";

/** The standard views. */
export type StandardViewId = (typeof PHOTO_VIEWS)[number]["id"];

export function viewDirection(view: { azimuthDeg: number; elevationDeg: number }): Vector3 {
  const az = (view.azimuthDeg * Math.PI) / 180;
  const el = (view.elevationDeg * Math.PI) / 180;
  return new Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el));
}

export interface PhotoCamera {
  readonly position: Vec3;
  readonly target: Vec3;
  /** Vertical field of view in degrees. */
  readonly fov: number;
  readonly aspect: number;
  readonly near: number;
  readonly far: number;
}

export interface PlannedView {
  readonly id: PhotoViewId;
  readonly camera: PhotoCamera;
  /** Walls (with their openings) the camera stands behind; removed from this photo only. */
  readonly hiddenWalls: readonly WallId[];
}

export interface BoxM {
  readonly min: Vec3;
  readonly max: Vec3;
}

export function boxCorners(box: BoxM): Vector3[] {
  const corners: Vector3[] = [];
  for (const x of [box.min[0], box.max[0]])
    for (const y of [box.min[1], box.max[1]]) for (const z of [box.min[2], box.max[2]]) corners.push(new Vector3(x, y, z));
  return corners;
}

/**
 * What the photo frames, in metres: the furniture plus some floor and wall around it, or the empty room.
 * `drawn` is the world-space bounding box of the furniture geometry actually drawn (imported models,
 * moving bed parts in their current state, a selected mattress, handles, rotations): the frame always
 * contains it completely, also where a model reaches beyond its collision boxes.
 */
export function photoSubject(arrangement: { room: RoomConfiguration; modules: readonly ModuleInstance[] }, drawn: BoxM | null = null): BoxM {
  const b = arrangementBounds(arrangement);
  const { room } = arrangement;
  const empty = arrangement.modules.length === 0;
  const pad = empty ? 0 : CONTEXT_MM;
  const clamp = (v: number, max: number) => Math.min(max, Math.max(0, v));
  const planned: BoxM = {
    min: [clamp(b.min.x - pad, room.width) / 1000, 0, clamp(b.min.z - pad, room.depth) / 1000],
    max: [clamp(b.max.x + pad, room.width) / 1000, Math.max(b.max.y, empty ? room.height : 0) / 1000, clamp(b.max.z + pad, room.depth) / 1000],
  };
  if (!drawn) return planned;
  return {
    min: [0, 1, 2].map((i) => Math.min(planned.min[i], drawn.min[i])) as unknown as Vec3,
    max: [0, 1, 2].map((i) => Math.max(planned.max[i], drawn.max[i])) as unknown as Vec3,
  };
}

/** Camera basis looking along −direction (towards the target), Y up. */
function basis(direction: Vector3) {
  const back = direction.clone().normalize();
  const right = new Vector3(0, 1, 0).cross(back).normalize();
  const up = back.clone().cross(right).normalize();
  return { right, up, back };
}

/**
 * Smallest camera distance along `direction` at which every corner lies inside the frame (with the
 * margin) and in front of the near plane, re-centred on the projected corners a few times so the
 * subject sits in the middle of the frame. No corner of the subject is ever clipped.
 */
export function fitPhotoCamera(subject: BoxM, direction: Vector3, aspect: number, fovDeg = PHOTO_FOV_DEG, margin = FRAME_MARGIN): PhotoCamera {
  const corners = boxCorners(subject);
  const { right, up, back } = basis(direction);
  const ty = Math.tan(((fovDeg * Math.PI) / 180) / 2) * (1 - margin);
  const tx = Math.tan(((fovDeg * Math.PI) / 180) / 2) * aspect * (1 - margin);
  const target = new Vector3(
    (subject.min[0] + subject.max[0]) / 2,
    (subject.min[1] + subject.max[1]) / 2,
    (subject.min[2] + subject.max[2]) / 2,
  );
  let distance = 0;
  for (let iteration = 0; iteration < 6; iteration++) {
    // Corner coordinates relative to the target in the camera basis (f: towards the camera).
    const rel = corners.map((c) => {
      const d = c.clone().sub(target);
      return { r: d.dot(right), u: d.dot(up), f: d.dot(back) };
    });
    distance = Math.max(...rel.map(({ r, u, f }) => f + Math.max(Math.abs(r) / tx, Math.abs(u) / ty, NEAR_M * 2)));
    // Re-centre: shift the target so the projected extents are symmetric.
    const xs = rel.map(({ r, f }) => r / (distance - f));
    const ys = rel.map(({ u, f }) => u / (distance - f));
    const cx = (Math.max(...xs) + Math.min(...xs)) / 2;
    const cy = (Math.max(...ys) + Math.min(...ys)) / 2;
    if (Math.abs(cx) < 1e-4 && Math.abs(cy) < 1e-4) break;
    target.addScaledVector(right, cx * distance).addScaledVector(up, cy * distance);
  }
  const position = target.clone().addScaledVector(back, distance);
  const far = Math.max(...corners.map((c) => c.distanceTo(position))) * 2 + 10;
  return {
    position: position.toArray() as unknown as Vec3,
    target: target.toArray() as unknown as Vec3,
    fov: fovDeg,
    aspect,
    near: NEAR_M,
    far,
  };
}

export function toThreeCamera(c: PhotoCamera): PerspectiveCamera {
  const camera = new PerspectiveCamera(c.fov, c.aspect, c.near, c.far);
  camera.position.set(...c.position);
  camera.lookAt(new Vector3(...c.target));
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  return camera;
}

/** Normalized device coordinates of a point as seen by the camera (|x|,|y| ≤ 1 inside the frame). */
export function projectNdc(c: PhotoCamera, point: Vector3): Vector3 {
  const camera = toThreeCamera(c);
  return point.clone().applyMatrix4(new Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
}

/**
 * Azimuth (degrees, about the vertical axis from +Z) the furniture faces on average: furniture along
 * the back wall faces +Z (0°), along the left wall +X (90°). The photo views are placed around it, so
 * the camera always looks at the fronts. Furniture facing opposite ways (no clear average): 0°.
 */
export function arrangementFacingDeg(modules: readonly ModuleInstance[]): number {
  let x = 0;
  let z = 0;
  for (const m of modules) {
    const r = (m.placement.rotationDeg * Math.PI) / 180;
    x += Math.sin(r);
    z += Math.cos(r);
  }
  if (Math.hypot(x, z) < 0.5) return 0;
  return Math.round((Math.atan2(x, z) * 180) / Math.PI);
}

/**
 * World-space boxes (metres) of each module's parts in its current state (e.g. an unfolded bed: its
 * carcass and its bed platform), rotation and transforms included.
 */
export function moduleBoxes(modules: readonly ModuleInstance[]): BoxM[][] {
  return modules.map((m) =>
    placedCollisionBoxes(m).map((b) => {
      const xs = b.corners.map((c) => c.x / 1000);
      const zs = b.corners.map((c) => c.z / 1000);
      return { min: [Math.min(...xs), b.yMin / 1000, Math.min(...zs)], max: [Math.max(...xs), b.yMax / 1000, Math.max(...zs)] } as BoxM;
    }),
  );
}

/** Sample points per face edge (a 6×6 grid on every face turned towards the camera). */
const FACE_SAMPLES = 6;
/** Occluders are shrunk by this much (metres), so furniture standing flush side by side never counts. */
const OCCLUDER_INSET = 0.01;
/** Surface points this close to another module are contact faces or face a gap too narrow to see into (metres). */
const CONTACT_DISTANCE = 0.06;

/**
 * How much furniture the camera sees only partly because other furniture stands in front of it: for
 * each module, the share of its visible surface (sample points on its camera-facing faces, weighted by
 * the faces' projected size) whose line of sight to the camera passes through another module
 * (0 = fully visible, 1 = hidden), summed over the modules. Contact faces between modules are ignored.
 */
export function occlusionScore(camera: PhotoCamera, modules: readonly (readonly BoxM[])[]): number {
  return occlusionShares(camera, modules).reduce((sum, share) => sum + share, 0);
}

/** Per module: the share of its camera-facing surface hidden behind other modules (see occlusionScore). */
export function occlusionShares(camera: PhotoCamera, modules: readonly (readonly BoxM[])[]): number[] {
  const eye = new Vector3(...camera.position);
  const toBox3 = (b: BoxM, grow: number) => new Box3(new Vector3(...b.min), new Vector3(...b.max)).expandByScalar(grow);
  const occluders = modules.map((parts) => parts.map((b) => toBox3(b, -OCCLUDER_INSET)));
  const contacts = modules.map((parts) => parts.map((b) => toBox3(b, CONTACT_DISTANCE)));
  const ray = new Ray();
  const hit = new Vector3();
  const shares: number[] = [];
  modules.forEach((parts, index) => {
    let visible = 0;
    let hidden = 0;
    const others = (list: Box3[][]) => list.filter((_, k) => k !== index).flat();
    const otherOccluders = others(occluders);
    const otherContacts = others(contacts);
    for (const box of parts)
      for (let axis = 0; axis < 3; axis++)
        for (const side of [0, 1] as const) {
          const plane = side ? box.max[axis] : box.min[axis];
          // Only faces turned towards the camera can be seen.
          if (side ? eye.getComponent(axis) <= plane : eye.getComponent(axis) >= plane) continue;
          const [u, v] = [0, 1, 2].filter((a) => a !== axis);
          // Weight of one sample: the face's projected size (area × facing angle ÷ distance²) / samples.
          const center = new Vector3();
          center.setComponent(axis, plane);
          center.setComponent(u, (box.min[u] + box.max[u]) / 2);
          center.setComponent(v, (box.min[v] + box.max[v]) / 2);
          const toEye = eye.clone().sub(center);
          const area = (box.max[u] - box.min[u]) * (box.max[v] - box.min[v]);
          const weight = (area * (Math.abs(toEye.getComponent(axis)) / toEye.length())) / toEye.lengthSq() / (FACE_SAMPLES * FACE_SAMPLES);
          for (let i = 0; i < FACE_SAMPLES; i++)
            for (let j = 0; j < FACE_SAMPLES; j++) {
              const point = new Vector3();
              point.setComponent(axis, plane);
              point.setComponent(u, box.min[u] + ((i + 0.5) / FACE_SAMPLES) * (box.max[u] - box.min[u]));
              point.setComponent(v, box.min[v] + ((j + 0.5) / FACE_SAMPLES) * (box.max[v] - box.min[v]));
              // Contact faces (against another module) are never visible from anywhere: not counted.
              if (otherContacts.some((c) => c.containsPoint(point))) continue;
              const distance = point.distanceTo(eye);
              ray.set(eye, point.clone().sub(eye).normalize());
              const blocked = otherOccluders.some((o) => ray.intersectBox(o, hit) !== null && hit.distanceTo(eye) < distance - 1e-3);
              if (blocked) hidden += weight;
              else visible += weight;
            }
        }
    shares.push(visible + hidden > 0 ? hidden / (visible + hidden) : 0);
  });
  return shares;
}

/** Each photo direction may also be taken from a little higher (sees over an unfolded bed). */
const RAISED_ELEVATION_DEG = 28;
/** A variant or an order must hide clearly less (in module shares) to replace the preferred default. */
const OCCLUSION_TOLERANCE = 0.05;

/**
 * Plans the photo views. Each direction (front-right, front-left, front) is taken at its normal height
 * or a little higher, whichever hides less furniture behind other furniture; the directions are then
 * ordered so the first image shows the arrangement best (e.g. a cabinet on each side of an unfolded bed
 * is only fully visible from the front). Without occlusion the default order and heights are kept. All
 * views are fitted to the complete drawn geometry.
 */
export function planPhotoViews(
  arrangement: { room: RoomConfiguration; modules: readonly ModuleInstance[] },
  count: number,
  aspect: number,
  options: { drawn?: BoxM | null; margin?: number } = {},
): PlannedView[] {
  if (!Number.isInteger(count) || count < 1 || count > PHOTO_VIEWS.length) throw new Error(`View count must be 1–3, got ${count}`);
  const subject = photoSubject(arrangement, options.drawn ?? null);
  const facing = arrangementFacingDeg(arrangement.modules);
  const margin = options.margin ?? FRAME_MARGIN;
  const boxes = moduleBoxes(arrangement.modules);
  const fit = (azimuthDeg: number, elevationDeg: number) =>
    fitPhotoCamera(subject, viewDirection({ azimuthDeg: azimuthDeg + facing, elevationDeg }), aspect, PHOTO_FOV_DEG, margin);
  const score = (camera: PhotoCamera) => (boxes.length > 1 ? occlusionScore(camera, boxes) : 0);
  const directions = PHOTO_VIEWS.map((view, order) => {
    const normal = fit(view.azimuthDeg, view.elevationDeg);
    const raised = fit(view.azimuthDeg, Math.max(view.elevationDeg, RAISED_ELEVATION_DEG));
    const [sNormal, sRaised] = [score(normal), score(raised)];
    return sRaised < sNormal - OCCLUSION_TOLERANCE
      ? { id: view.id, camera: raised, score: sRaised, order }
      : { id: view.id, camera: normal, score: sNormal, order };
  });
  // Least hidden first; within the tolerance, the default order (front-right, front-left, front).
  const sorted = [...directions].sort((a, b) => (Math.abs(a.score - b.score) <= OCCLUSION_TOLERANCE ? a.order - b.order : a.score - b.score));
  return sorted.slice(0, count).map(({ id, camera }) => ({
    id,
    camera,
    hiddenWalls: WALL_IDS.filter((w) => wallHiddenForCamera(arrangement.room, w, camera.position)),
  }));
}


// ------------------------------------------------------------------------------------------------
// Camera coverage: can the configured fronts be presented in one view, or are complementary views needed?

/** A module's front counts as visible when the camera is within this angle of its front normal. */
const FRONT_VISIBLE_DEG = 75;
/** …and at most this share of its camera-facing surface is hidden behind other furniture. */
const MAX_HIDDEN_SHARE = 0.35;
/** …and its box centre projects inside the frame (with this NDC margin). */
const FRAME_NDC = 0.98;

/** Azimuth (degrees from +Z about the vertical axis) the module's front faces. */
export function moduleFacingDeg(module: ModuleInstance): number {
  return module.placement.rotationDeg;
}

/** Why a module is not presented by a camera (null: it is). */
export type CoverageMiss = "outside_frame" | "front_turned_away" | "hidden";

/**
 * Whether each module is adequately presented by a camera: its centre inside the frame, its front turned
 * towards the camera (not merely inside the frustum), and not mostly hidden behind other furniture.
 * Generic for every furniture type: only placement, rotation and collision boxes are used.
 */
export function moduleCoverage(camera: PhotoCamera, modules: readonly ModuleInstance[]): (CoverageMiss | null)[] {
  const boxes = moduleBoxes(modules);
  const hidden = occlusionShares(camera, boxes);
  const eye = new Vector3(...camera.position);
  return modules.map((m, i) => {
    const parts = boxes[i];
    const min = [0, 1, 2].map((a) => Math.min(...parts.map((b) => b.min[a])));
    const max = [0, 1, 2].map((a) => Math.max(...parts.map((b) => b.max[a])));
    const center = new Vector3((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
    const ndc = projectNdc(camera, center);
    if (Math.abs(ndc.x) > FRAME_NDC || Math.abs(ndc.y) > FRAME_NDC || ndc.z > 1) return "outside_frame";
    const facing = (moduleFacingDeg(m) * Math.PI) / 180;
    const front = new Vector3(Math.sin(facing), 0, Math.cos(facing));
    const toEye = eye.clone().sub(center).setY(0).normalize();
    if (front.dot(toEye) < Math.cos((FRONT_VISIBLE_DEG * Math.PI) / 180)) return "front_turned_away";
    if (hidden[i] > MAX_HIDDEN_SHARE) return "hidden";
    return null;
  });
}

/** One proposed source view: a standard view of the whole arrangement, or a view framed on a module group. */
export type CoverageView =
  | { readonly kind: "standard"; readonly view: StandardViewId; readonly moduleIds: readonly string[] }
  | { readonly kind: "group"; readonly moduleIds: readonly string[]; readonly azimuthDeg: number; readonly elevationDeg: number };

export interface CoveragePlan {
  /** 1 or 2 proposed source views. */
  readonly views: readonly CoverageView[];
  /** Modules no proposed view presents (empty: the proposal is sufficient). */
  readonly uncovered: readonly string[];
}

/** The camera of a complementary view: fitted to the modules of the group only (with some floor and wall). */
export function coverageCamera(
  arrangement: { room: RoomConfiguration; modules: readonly ModuleInstance[] },
  moduleIds: readonly string[],
  azimuthDeg: number,
  elevationDeg: number,
  aspect: number,
  margin = FRAME_MARGIN,
): PlannedView {
  const group = { room: arrangement.room, modules: arrangement.modules.filter((m) => moduleIds.includes(m.id)) };
  const camera = fitPhotoCamera(photoSubject(group), viewDirection({ azimuthDeg, elevationDeg }), aspect, PHOTO_FOV_DEG, margin);
  return { id: "coverage", camera, hiddenWalls: WALL_IDS.filter((w) => wallHiddenForCamera(arrangement.room, w, camera.position)) };
}

type Pair = [ModuleInstance[], ModuleInstance[]];

/** Two groups of modules by the direction their fronts face (2-means on the facing unit vectors). */
function splitByFacing(modules: readonly ModuleInstance[]): Pair | null {
  if (modules.length < 2) return null;
  const dir = (m: ModuleInstance): [number, number] => {
    const r = (moduleFacingDeg(m) * Math.PI) / 180;
    return [Math.sin(r), Math.cos(r)];
  };
  // Seeds: the two modules facing most differently.
  let seeds: [number, number] = [0, 1];
  let worst = Infinity;
  for (let i = 0; i < modules.length; i++)
    for (let j = i + 1; j < modules.length; j++) {
      const [a, b] = [dir(modules[i]), dir(modules[j])];
      const dot = a[0] * b[0] + a[1] * b[1];
      if (dot < worst) [worst, seeds] = [dot, [i, j]];
    }
  // All modules face the same way: grouping by facing cannot help.
  if (worst > 0.5) return null;
  let centres: [number, number][] = seeds.map((k) => dir(modules[k]));
  let groups: Pair = [[], []];
  for (let iteration = 0; iteration < 5; iteration++) {
    groups = [[], []];
    for (const m of modules) {
      const d = dir(m);
      const near0 = d[0] * centres[0][0] + d[1] * centres[0][1];
      const near1 = d[0] * centres[1][0] + d[1] * centres[1][1];
      groups[near0 >= near1 ? 0 : 1].push(m);
    }
    if (groups[0].length === 0 || groups[1].length === 0) return null;
    centres = groups.map((g) => {
      const sx = g.reduce((sum, m) => sum + dir(m)[0], 0);
      const sz = g.reduce((sum, m) => sum + dir(m)[1], 0);
      const len = Math.hypot(sx, sz) || 1;
      return [sx / len, sz / len] as [number, number];
    });
  }
  return groups;
}

/** Two groups by position along the room's longer horizontal axis, cut at the largest gap. */
function splitByPosition(modules: readonly ModuleInstance[], room: RoomConfiguration): Pair | null {
  if (modules.length < 2) return null;
  const axis = room.width >= room.depth ? "x" : "z";
  const sorted = [...modules].sort((a, b) => a.placement[axis] - b.placement[axis]);
  let cut = 1;
  let gap = -Infinity;
  for (let i = 1; i < sorted.length; i++) {
    const g = sorted[i].placement[axis] - sorted[i - 1].placement[axis];
    if (g > gap) [gap, cut] = [g, i];
  }
  return [sorted.slice(0, cut), sorted.slice(cut)];
}

/** Average facing azimuth of a group (degrees): its fronts are seen from there. */
function groupFacingDeg(group: readonly ModuleInstance[]): number {
  let x = 0;
  let z = 0;
  for (const m of group) {
    const r = (moduleFacingDeg(m) * Math.PI) / 180;
    x += Math.sin(r);
    z += Math.cos(r);
  }
  return (Math.atan2(x, z) * 180) / Math.PI;
}

/**
 * Proposes the source views for AI enhancement from the actual arrangement: one standard view when it
 * presents every module (front visible, in frame, not hidden); otherwise two complementary views, one
 * per group of modules (grouped by the direction they face, or by position at opposite ends of the
 * room), each looking at its group's fronts; a standard view is reused for a group it already presents.
 * Modules still not presented are reported, never dropped. Nothing here is specific to a product model.
 */
export function planCoverage(arrangement: { room: RoomConfiguration; modules: readonly ModuleInstance[] }, aspect: number): CoveragePlan {
  const modules = arrangement.modules;
  if (modules.length === 0) return { views: [{ kind: "standard", view: PHOTO_VIEWS[0].id, moduleIds: [] }], uncovered: [] };
  const standard = planPhotoViews(arrangement, PHOTO_VIEWS.length, aspect);
  const presented = (camera: PhotoCamera, subset: readonly ModuleInstance[]) => {
    const misses = moduleCoverage(camera, modules);
    return modules.filter((m, i) => misses[i] === null && subset.includes(m)).map((m) => m.id);
  };
  // 1. One standard view presents everything (the views are already ordered best first).
  for (const v of standard) {
    const ids = presented(v.camera, modules);
    if (ids.length === modules.length) return { views: [{ kind: "standard", view: v.id as StandardViewId, moduleIds: ids }], uncovered: [] };
  }
  // 2. Two complementary views, one per group.
  const viewFor = (group: readonly ModuleInstance[]): { view: CoverageView; ids: string[] } => {
    for (const v of standard) {
      const ids = presented(v.camera, group);
      if (ids.length === group.length) return { view: { kind: "standard", view: v.id as StandardViewId, moduleIds: ids }, ids };
    }
    const facing = groupFacingDeg(group);
    const groupIds = group.map((m) => m.id);
    let best: { view: CoverageView; ids: string[] } | null = null;
    for (const offset of [0, 30, -30])
      for (const elevationDeg of [18, 28]) {
        const planned = coverageCamera(arrangement, groupIds, facing + offset, elevationDeg, aspect);
        const shown = presented(planned.camera, group);
        if (!best || shown.length > best.ids.length) best = { view: { kind: "group", moduleIds: shown, azimuthDeg: facing + offset, elevationDeg }, ids: shown };
        if (shown.length === group.length) return best;
      }
    return best!;
  };
  let bestPair: { views: CoverageView[]; covered: Set<string> } | null = null;
  for (const split of [splitByFacing(modules), splitByPosition(modules, arrangement.room)]) {
    if (!split) continue;
    const parts = split.map(viewFor);
    const covered = new Set(parts.flatMap((p) => p.ids));
    if (!bestPair || covered.size > bestPair.covered.size) bestPair = { views: parts.map((p) => p.view), covered };
    if (covered.size === modules.length) break;
  }
  if (!bestPair) {
    const ids = presented(standard[0].camera, modules);
    return { views: [{ kind: "standard", view: standard[0].id as StandardViewId, moduleIds: ids }], uncovered: modules.filter((m) => !ids.includes(m.id)).map((m) => m.id) };
  }
  const covered = bestPair.covered;
  return { views: bestPair.views, uncovered: modules.filter((m) => !covered.has(m.id)).map((m) => m.id) };
}
