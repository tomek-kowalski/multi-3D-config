import { furnitureAdjacency, type ModuleFace } from "../arrangement/adjacency";
import type { Arrangement } from "../arrangement/types";
import { getBedModel, getBedOptions, BED_PRODUCTS } from "../beds/catalog";
import type { BedConfiguration } from "../beds/bedType";
import { BED_SPECS } from "../beds/specs";
import componentsJson from "../beds/data/clickbedComponents.json";
import type { CabinetConfiguration } from "../furniture/types";
import { PANEL_GRAIN } from "../geometry/grain";
import { MATERIAL_CATALOG } from "../furniture/materials";
import { HARDWARE_FINISHES } from "../hardware/catalog";
import { buildFurniture } from "../geometry/buildFurniture";
import {
  BED_SLOT_FINISHES,
  bedDecorSelection,
  cabinetFinishSelection,
  configuredColor,
  floorMaterialRegistryId,
  hardwareFinishSelection,
  materialRegistry,
  DOOR_LEAF_TEMPLATE,
  OPENING_FRAME_TEMPLATE,
  ROOM_FLOOR_TEMPLATE,
  REGISTERED,
  ROOM_WALL_TEMPLATE,
  type MaterialSelection,
} from "../materials";
import { getFurnitureType } from "../modules/registry";
import { wallFrame } from "../room/geometry";
import { WALL_IDS, WALL_LETTERS } from "../room/types";
import { fail, ok, type Result } from "../shared/issues";
import { colorWords, finishClass, type FinishClass } from "./colorWords";
import { cleanInstructions, parseEnhancementOptions, type EnhancementOptions } from "./enhancement";

/**
 * The universal, versioned scene description from which the AI generates a photograph (no image is
 * rendered or uploaded). It is derived only from the existing domain models — arrangement, furniture
 * templates and their geometry builders, the material registry, the room model and the camera planner —
 * and never invents a product property: what a source does not know is `null`.
 *
 * Window/door parts: size and minimum corner in the opening's wall frame (origin at the opening's bottom-left
 * on the inner wall face seen from inside; +x along the wall, +y up, +z into the room).
 *
 * Conventions (also stated in the description itself, so the model reads them):
 * - lengths in millimetres, angles in degrees, colours sRGB hex;
 * - room frame: origin at the floor corner of the back wall (A) and the left wall (D); +x along the back
 *   wall to the right wall (B), +y up, +z from the back wall towards the front wall (C);
 * - furniture: `placement` is the footprint centre (x, z), the base height (y) and the rotation about +y,
 *   counter-clockwise seen from above; at 0° the front faces +z;
 * - components: size [w, h, d] and the minimum corner [x, y, z] in the furniture's own frame (origin at the
 *   carcass's back-left-bottom corner, +x width, +y up, +z towards the front).
 */
export const SCENE_SCHEMA = "multi3d-scene";
export const SCENE_VERSION = 3;

export type Vec3 = readonly [number, number, number];

export interface SceneMaterial {
  /** Registry label, e.g. "K003 PW" or a finish name. */
  readonly label: string;
  /** Commercial / catalog name of the material, e.g. "Dąb naturalny", "Gold Craft Oak"; null: none. */
  readonly name: string | null;
  /** Where the decor list comes from (registry DecorDefinition.manufacturer); null when not a decor. */
  readonly source: string | null;
  readonly category: string | null;
  /** Manufacturer decor, when the material is one. */
  readonly decor: { readonly code: string; readonly structure: string; readonly name: string } | null;
  /** The configured / authorized colour: a solid colour, the mean colour of the decor's image, or unknown. */
  readonly color: { readonly hex: string | null; readonly source: "solid" | "decor-image-mean" | "configured" | "unavailable"; readonly words: string | null };
  /** matte / satin / gloss / mirror-gloss, from the finish profile (colorWords.finishClass). */
  readonly finish: FinishClass | null;
  /** Metallic surface (metalness ≥ 0.5). */
  readonly metallic: boolean;
  /** Surface character in words, from category, image and surface profile only. */
  readonly texture: string;
  /** Printed image or surface relief (wood grain, plaster, weave …) rather than a flat, smooth colour. */
  readonly textured: boolean;
  readonly roughness: number | null;
  readonly metalness: number | null;
  /** Additional physical lobes of the finish, only when present. */
  readonly clearcoat?: number;
  readonly sheen?: number;
  readonly transmission?: number;
}

export interface SceneComponent {
  readonly id: string;
  /** E.g. "left-side", "shelf", "door", "drawer-front", "handle", "carcass", "bed-platform", "mattress". */
  readonly kind: string;
  /** [w, h, d] mm; null when no source states it. */
  readonly size: Vec3 | null;
  /** Minimum corner in the furniture frame; null when no source states it. */
  readonly at: Vec3 | null;
  /** Key into Scene.materials. */
  readonly material: string | null;
  /** Grain / pattern direction in the furniture frame ("x" width, "y" height, "z" depth). */
  readonly grain?: "x" | "y" | "z";
  /** Moving parts: how they move, and whether they are shown open. */
  readonly motion?: "hinge-left" | "hinge-right" | "slide";
  readonly open?: boolean;
  /** Handle details: type, orientation, the front component it is mounted on, and where on it. */
  readonly handle?: { readonly type: string; readonly orientation: string; readonly front: string; readonly lengthMm: number; readonly position: string };
  readonly note?: string;
}

export interface SceneFurniture {
  readonly id: string;
  readonly type: string;
  readonly category: string;
  readonly product: { readonly sku: string | null; readonly name: string | null };
  /** Outer footprint (carcass) [w, h, d]. */
  readonly size: Vec3;
  readonly placement: { readonly x: number; readonly y: number; readonly z: number; readonly rotation: number };
  /** Current operational state, and all states of the product. */
  readonly state: string;
  readonly states: readonly string[];
  /** WooCommerce attributes of the selection (null: selected but not resolvable). */
  readonly attributes: Readonly<Record<string, string | null>>;
  readonly components: readonly SceneComponent[];
}

/**
 * A face-to-face relationship between two pieces, from their real volumes and the docking calculation
 * (src/domain/arrangement/adjacency.ts). `across` and `height` give the contact area (with a gap: the
 * area where the surfaces face each other): along the shared boundary in plan, measured in piece a's
 * frame (from its back for a side face, from its left for its front or back), and above the floor.
 */
export interface SceneRelation {
  readonly a: string;
  readonly faceA: ModuleFace;
  readonly b: string;
  readonly faceB: ModuleFace;
  readonly separationMm: number;
  readonly contact: boolean;
  readonly docked: boolean;
  readonly across: readonly [number, number];
  readonly height: readonly [number, number];
}

export interface SceneAdjacency {
  readonly relations: readonly SceneRelation[];
  /** Connected pieces (in contact or docked, transitively), each ordered from left to right seen from the front. */
  readonly assemblies: readonly { readonly id: string; readonly furniture: readonly string[] }[];
}

export interface SceneOpening {
  readonly id: string;
  readonly kind: "window" | "door";
  readonly wall: string;
  /** From the wall's left end (seen from inside), and the sill height. */
  readonly offset: number;
  readonly sill: number;
  readonly width: number;
  readonly height: number;
  /** Centre of the opening on the wall line in the room frame, and the direction into the room. */
  readonly center: readonly [number, number];
  readonly inward: readonly [number, number];
  readonly open: boolean;
  /**
   * How the window / door looks, condensed from its frame, glass, sill, leaf and handle parts (the room
   * scene's openingParts): the materials, the frame profile width, the number of glazed sashes (window) or
   * leaves (door), and the sill's depth and overhang. Material keys into `materials`; null: no such part.
   */
  readonly design: SceneOpeningDesign;
}

export interface SceneOpeningDesign {
  readonly frame: { readonly material: string | null; readonly profileMm: number | null };
  /** Glazed sashes of a window, leaves of a door. */
  readonly sashes: number;
  readonly glass: string | null;
  readonly sill: { readonly material: string | null; readonly depthMm: number; readonly overhangMm: number } | null;
  readonly leaf: string | null;
  readonly handle: string | null;
}

/** One part of a window or door as the room scene builds it (metres, wall-local, centre). */
export interface OpeningPart {
  readonly key: string;
  readonly role: "frame" | "glass" | "sill" | "leaf" | "handle";
  readonly center: readonly [number, number, number];
  readonly size: readonly [number, number, number];
  readonly color: string;
}

export interface SceneCamera {
  readonly view: string;
  /** mm, room frame. */
  readonly position: Vec3;
  readonly target: Vec3;
  /** Vertical field of view. */
  readonly fov: number;
  readonly aspect: number;
}

export interface Scene {
  readonly schema: typeof SCENE_SCHEMA;
  readonly version: typeof SCENE_VERSION;
  readonly units: { readonly length: "mm"; readonly angle: "deg"; readonly color: "srgb-hex" };
  readonly frame: string;
  readonly room: {
    readonly size: Vec3;
    readonly walls: readonly { readonly id: string; readonly label: string; readonly length: number; readonly material: string }[];
    readonly floor: { readonly material: string; readonly plankAxis: "x" | "z" | null };
    /** The ceiling is not modelled by the configurator: only its height is known. */
    readonly ceiling: { readonly height: number; readonly material: null };
    readonly openings: readonly SceneOpening[];
  };
  readonly furniture: readonly SceneFurniture[];
  readonly adjacency: SceneAdjacency;
  readonly materials: Readonly<Record<string, SceneMaterial>>;
  readonly camera: SceneCamera;
  /** Customer styling preferences (environment only, never the furniture). */
  readonly styling: Omit<EnhancementOptions, "instructions">;
}

const FRAME_TEXT =
  "Room frame: origin at the floor corner of walls A (back) and D (left); +x along wall A towards wall B (right), +y up, +z from wall A towards wall C (front). Furniture placement = footprint centre x,z, base height y, rotation counter-clockwise from above; at 0° the front faces +z. Component size [w,h,d] and minimum corner [x,y,z] in the furniture frame: origin at the carcass back-left-bottom corner, +x width, +y up, +z towards the front. Adjacency: face-to-face relations between pieces from their real volumes — faces seen from each piece's own front, separationMm surface to surface (0 = in direct contact), docked = at the configurator's docking position, contact area across (in piece a's frame: from its back for a side face, from its left for front/back) and height above the floor; assemblies = connected pieces in order from left to right seen from the front. Window/door: position on its wall (offset from the wall's left end seen from inside, sill height) and design (materials, frame profile, sashes, sill).";

const r1 = (v: number) => Math.round(v * 10) / 10;
const v3 = (x: number, y: number, z: number): Vec3 => [r1(x), r1(y), r1(z)];

/** Material description from the registry (the single source of material properties). */
/** Surface character in words: from the category, whether an authorized image / relief exists, and the profile. */
function textureWords(category: string | null, printed: boolean, relief: boolean, surfaceId: string | null): string {
  const surface = surfaceId ? ` (surface profile ${surfaceId})` : "";
  if (category === "metal") return `metal${surface}`;
  if (category === "glass") return "clear glass";
  if (category === "textile") return `woven textile${surface}`;
  if (category === "paint") return relief ? "painted wall with a fine plaster relief" : "smooth painted surface";
  if (printed) return `printed decor image (pattern as the decor name says), ${relief ? "with surface relief" : "smooth"}${surface}`;
  if (relief) return `solid colour with surface relief${surface}`;
  return `smooth solid colour${surface}`;
}

export function describeMaterial(selection: MaterialSelection, name: string | null = null): SceneMaterial {
  try {
    const m = materialRegistry.resolve(selection);
    const color = m.color;
    const configured = selection.kind === "configured-color";
    const colorDesc: Omit<SceneMaterial["color"], "words"> =
      !color || color.kind === "unavailable"
        ? { hex: null, source: "unavailable" }
        : color.kind === "solid"
          ? { hex: color.srgbHex.toUpperCase(), source: configured ? "configured" : "solid" }
          : { hex: color.meanSrgbHex.toUpperCase(), source: "decor-image-mean" };
    const surfaceMaps = m.surface?.maps ?? {};
    const finish = m.finish;
    const category = m.source === "registry" ? m.category : (m.surface?.category ?? null);
    const roughness = finish ? r1(finish.roughness * 100) / 100 : null;
    return {
      label: m.label,
      name: name ?? m.decor?.name ?? null,
      source: m.decor?.manufacturer ?? null,
      category,
      decor: m.decor ? { code: m.decor.code, structure: m.decor.structure, name: m.decor.name } : null,
      color: { ...colorDesc, words: colorWords(colorDesc.hex) },
      finish: finishClass(roughness, finish?.clearcoat?.amount ?? 0),
      metallic: (finish?.metalness ?? 0) >= 0.5,
      texture: textureWords(category, color?.kind === "map", Boolean(surfaceMaps.normal), m.surface?.id ?? null),
      textured: color?.kind === "map" || Boolean(surfaceMaps.normal),
      roughness,
      metalness: finish ? r1(finish.metalness * 100) / 100 : null,
      ...(finish?.clearcoat ? { clearcoat: finish.clearcoat.amount } : {}),
      ...(finish?.sheen ? { sheen: finish.sheen.amount } : {}),
      ...(finish?.transmission ? { transmission: finish.transmission.amount } : {}),
    };
  } catch {
    return { label: "unknown", name, source: null, category: null, decor: null, color: { hex: null, source: "unavailable", words: null }, finish: null, metallic: false, texture: "unknown", textured: false, roughness: null, metalness: null };
  }
}

/** Deduplicating table of materials: the same description gets the same key ("m1", "m2", … in order of use). */
class MaterialTable {
  readonly entries: Record<string, SceneMaterial> = {};
  private readonly byJson = new Map<string, string>();
  add(material: SceneMaterial): string {
    const json = JSON.stringify(material);
    let key = this.byJson.get(json);
    if (!key) {
      key = `m${this.byJson.size + 1}`;
      this.byJson.set(json, key);
      this.entries[key] = material;
    }
    return key;
  }
}

export interface SceneInput {
  readonly arrangement: Arrangement;
  readonly camera: SceneCamera;
  readonly styling: EnhancementOptions;
  /** Open doors and drawers (presentation of the snapshot). */
  readonly openFronts?: { readonly moduleId: string; readonly attachmentIds: readonly string[] };
  /** WooCommerce product names by SKU (cached catalog); absent: unknown. */
  readonly productNames?: ReadonlyMap<string, string>;
  /** The window/door parts of the room scene (components/three/room/roomScene.openingParts), injected. */
  readonly openingParts?: (opening: Arrangement["room"]["openings"][number]) => readonly OpeningPart[];
}

/** Surface of a window/door part, as the room model renders it (RoomModel.openingPartSelection). */
function openingPartSelection(part: OpeningPart): MaterialSelection {
  switch (part.role) {
    case "glass":
      return { kind: "registered", id: REGISTERED.glass };
    case "handle":
      return { kind: "registered", id: REGISTERED.doorHandle };
    case "leaf":
      return configuredColor(DOOR_LEAF_TEMPLATE, part.color);
    default:
      return configuredColor(OPENING_FRAME_TEMPLATE, part.color);
  }
}

/** The design of a window / door from its parts (metres): materials, profile, sashes, sill. */
function openingDesign(kind: "window" | "door", widthMm: number, parts: readonly OpeningPart[], table: MaterialTable): SceneOpeningDesign {
  const material = (part: OpeningPart | undefined) => (part ? table.add(describeMaterial(openingPartSelection(part))) : null);
  const outer = parts.filter((p) => p.role === "frame" && !p.key.includes("sash"));
  const side = outer.find((p) => p.key === "left") ?? outer[0];
  const glass = parts.filter((p) => p.role === "glass");
  const leaves = parts.filter((p) => p.role === "leaf");
  const sill = parts.find((p) => p.role === "sill");
  return {
    frame: { material: material(side), profileMm: side ? r1(Math.min(side.size[0], side.size[1]) * 1000) : null },
    sashes: kind === "window" ? glass.length : leaves.length,
    glass: material(glass[0]),
    sill: sill ? { material: material(sill), depthMm: r1(sill.size[2] * 1000), overhangMm: r1(Math.max(0, (sill.size[0] * 1000 - widthMm) / 2)) } : null,
    leaf: material(leaves[0]),
    handle: material(parts.find((p) => p.role === "handle")),
  };
}

/** Finish of a part of an imported model whose colour comes from the model itself (BedModel slots). */
const authoredFinish = (finishProfileId: string): MaterialSelection => ({ kind: "authored", overrides: { finishProfileId } });

function cabinetComponents(c: CabinetConfiguration, open: ReadonlySet<string>, table: MaterialTable): SceneComponent[] {
  const model = buildFurniture(c);
  // The box (sides, back, bottom) of a closed drawer is inside the carcass and never visible: omitted.
  const DRAWER_BOX = new Set(["drawer-side", "drawer-back", "drawer-bottom"]);
  const visible = model.panels.filter((p) => !DRAWER_BOX.has(p.type) || (p.attachmentId !== undefined && open.has(p.attachmentId)));
  const panels: SceneComponent[] = visible.map((p) => {
    // The hinge side is where the pivot is: at the leaf's left or right edge (seen from the front).
    const motion =
      p.motion?.kind === "hinge"
        ? p.motion.pivot.x <= p.position.x + p.dimensions.width / 2
          ? "hinge-left"
          : "hinge-right"
        : p.motion?.kind === "slide"
          ? "slide"
          : undefined;
    return {
      id: p.id,
      kind: p.type,
      size: v3(p.dimensions.width, p.dimensions.height, p.dimensions.depth),
      at: v3(p.position.x, p.position.y, p.position.z),
      material: table.add(describeMaterial(cabinetFinishSelection(p.materialId), MATERIAL_CATALOG.find((m) => m.id === p.materialId)?.name ?? null)),
      grain: PANEL_GRAIN[p.type],
      ...(motion ? { motion, open: p.attachmentId ? open.has(p.attachmentId) : false } : {}),
    };
  });
  const handles: SceneComponent[] = model.hardware.map((h) => {
    const front = model.panels.find((p) => p.id === h.frontId);
    const d = h.box.dimensions;
    // Where on its front: horizontal third and vertical third of the handle centre.
    let position = "unknown";
    if (front) {
      const fx = (h.box.position.x + d.width / 2 - front.position.x) / front.dimensions.width;
      const fy = (h.box.position.y + d.height / 2 - front.position.y) / front.dimensions.height;
      const horizontal = fx < 0.25 ? "near the left edge" : fx > 0.75 ? "near the right edge" : "centred horizontally";
      const vertical = fy < 0.25 ? "near the bottom" : fy > 0.75 ? "near the top" : "at mid height";
      position = `${horizontal}, ${vertical}`;
    }
    return {
      id: h.id,
      kind: "handle",
      size: v3(d.width, d.height, d.depth),
      at: v3(h.box.position.x, h.box.position.y, h.box.position.z),
      material: table.add(describeMaterial(hardwareFinishSelection(h.finish), HARDWARE_FINISHES.find((f) => f.id === h.finish)?.name ?? null)),
      handle: { type: h.type, orientation: h.orientation, front: h.frontId, lengthMm: r1(Math.max(d.width, d.height)), position },
      ...(h.motion ? { open: open.has(h.attachmentId) } : {}),
    };
  });
  return [...panels, ...handles];
}

type MeshBounds = { readonly min: readonly number[]; readonly size: readonly number[]; readonly triangles: number };
/** Per-state component bounds of the bed models, extracted at asset preparation (scripts/assets/extract-clickbed-components.mjs). */
const BED_COMPONENTS = (componentsJson as unknown as { models: Record<string, Record<string, Partial<Record<"folded" | "unfolded", Partial<Record<"body" | "front" | "mattress" | "hardware", MeshBounds>>>>>> }).models;

function bedComponents(typeId: string, c: BedConfiguration, state: string, table: MaterialTable): SceneComponent[] {
  const product = BED_PRODUCTS.find((p) => p.typeId === typeId);
  if (!product) return [];
  const front = table.add(describeMaterial(bedDecorSelection(product.productId, c.decorCategory, c.frontDecor)));
  const body = table.add(describeMaterial(bedDecorSelection(product.productId, c.decorCategory, c.bodyDecor)));
  const unfolded = state === "unfolded";
  const meshes = BED_COMPONENTS[typeId]?.[c.size]?.[unfolded ? "unfolded" : "folded"] ?? {};
  const bounds = (m: MeshBounds | undefined) => (m ? { size: v3(m.size[0], m.size[1], m.size[2]), at: v3(m.min[0], m.min[1], m.min[2]) } : { size: null, at: null });
  const out: SceneComponent[] = [
    { id: "carcass", kind: "wall-bed-carcass", ...bounds(meshes.body), material: body, note: "wall cabinet housing the bed (body decor)" },
    {
      id: "front",
      kind: unfolded ? "bed-base" : "front-panels",
      ...bounds(meshes.front),
      material: front,
      note: unfolded
        ? "horizontal base of the unfolded bed lying along the carcass width (x), front decor on its underside"
        : "closed front of the folded bed, flush with the carcass front (front decor)",
    },
  ];
  // The overall envelope in front of the carcass (bed platform, or a desk in the folded state).
  const geometry = getBedModel(typeId, c.size)?.states[unfolded ? "unfolded" : "folded"] ?? null;
  if (geometry?.extension) {
    const e = geometry.extension;
    const kind = unfolded ? "bed-platform-envelope" : product.hasDesk ? "desk" : "extension";
    out.push({ id: kind, kind, size: v3(e.size.width, e.size.height, e.size.depth), at: v3(e.min.x, e.min.y, e.min.z), material: front, note: unfolded ? "outer bounds of everything in front of the carcass (base, mattress, legs)" : "part in front of the carcass in the folded state" });
  }
  if (c.mattress) {
    // The product's mattress height (page / spec sheet), stated next to the model geometry.
    const spec = BED_SPECS[typeId]?.[c.size];
    const stated = spec?.HM ? Object.values(spec.HM).filter((v): v is number => typeof v === "number" && Number.isFinite(v)) : [];
    const height = stated.length > 0 ? `${Math.max(...stated)} mm` : "not stated";
    out.push({
      id: "mattress",
      kind: "mattress",
      ...(unfolded ? bounds(meshes.mattress) : { size: null, at: null }),
      material: table.add(describeMaterial(authoredFinish(BED_SLOT_FINISHES.mattress))),
      note: unfolded ? `Velora Silver ${c.size} cm on the bed base, its length along x; product mattress height ${height}` : "inside the folded bed (not visible)",
    });
  }
  out.push({
    id: "mechanism",
    kind: "lifting-mechanism",
    ...bounds(meshes.hardware),
    material: table.add(describeMaterial(authoredFinish(BED_SLOT_FINISHES.hardware))),
    note: meshes.hardware ? "lifting mechanism, frame and fittings (bounds of all metal parts)" : "not visible in this state",
  });
  for (const addon of getBedOptions(product.productId).addons) {
    if (c.addons[addon.id]) out.push({ id: `addon-${addon.id}`, kind: `add-on:${addon.id}`, size: null, at: null, material: null, note: addon.label });
  }
  return out;
}

/** Exports the scene of an arrangement. Deterministic: the same input gives the same scene. */
export function exportScene(input: SceneInput): Result<Scene> {
  const { arrangement } = input;
  const styling = parseEnhancementOptions(input.styling);
  if (!styling) return fail({ code: "scene_invalid_styling" });
  const table = new MaterialTable();
  const room = arrangement.room;
  const walls = WALL_IDS.map((id) => ({
    id,
    label: WALL_LETTERS[id],
    length: r1(wallFrame(room, id).length),
    material: table.add(describeMaterial(configuredColor(ROOM_WALL_TEMPLATE, room.wallColors[id]), "wall paint")),
  }));
  const floorSelection: MaterialSelection =
    room.floor?.kind === "material" ? { kind: "registered", id: floorMaterialRegistryId(room.floor.materialId) } : configuredColor(ROOM_FLOOR_TEMPLATE, room.floorColor);
  const openings: SceneOpening[] = room.openings.map((o) => {
    const f = wallFrame(room, o.wall);
    const along = o.offset + o.width / 2;
    return {
      id: o.id,
      kind: o.kind,
      wall: WALL_LETTERS[o.wall],
      offset: r1(o.offset),
      sill: r1(o.elevation),
      width: r1(o.width),
      height: r1(o.height),
      center: [r1(f.origin.x + f.along.x * along), r1(f.origin.z + f.along.z * along)],
      inward: [f.inward.x, f.inward.z],
      open: Boolean(o.open),
      design: openingDesign(o.kind, o.width, input.openingParts?.(o) ?? [], table),
    };
  });
  const furniture: SceneFurniture[] = [];
  for (const m of arrangement.modules) {
    let type;
    try {
      type = getFurnitureType(m.typeId);
    } catch {
      return fail({ code: "scene_unknown_furniture_type", params: { type: m.typeId } });
    }
    const size = type.footprint(m.configuration);
    const open = new Set(input.openFronts?.moduleId === m.id ? input.openFronts.attachmentIds : []);
    const components =
      type.category === "cabinet"
        ? cabinetComponents(m.configuration as CabinetConfiguration, open, table)
        : type.category === "bed"
          ? bedComponents(m.typeId, m.configuration as BedConfiguration, m.state, table)
          : [];
    const facts = type.commercialFacts?.(m.configuration);
    const name = (m.productSku && input.productNames?.get(m.productSku)) || null;
    furniture.push({
      id: m.id,
      type: m.typeId,
      category: type.category,
      product: { sku: m.productSku ?? null, name },
      size: v3(size.width, size.height, size.depth),
      placement: { x: r1(m.placement.x), y: r1(m.placement.y), z: r1(m.placement.z), rotation: r1(m.placement.rotationDeg) },
      state: m.state,
      states: [...type.states(m.configuration)],
      attributes: { ...(name ? { pa_model: name } : {}), ...(facts?.attributes ?? {}) },
      components,
    });
  }
  const adjacency = furnitureAdjacency(arrangement);
  const scene: Scene = {
    schema: SCENE_SCHEMA,
    version: SCENE_VERSION,
    units: { length: "mm", angle: "deg", color: "srgb-hex" },
    frame: FRAME_TEXT,
    room: {
      size: v3(room.width, room.height, room.depth),
      walls,
      floor: { material: table.add(describeMaterial(floorSelection)), plankAxis: room.floor?.kind === "material" ? room.floor.plankAxis : null },
      ceiling: { height: r1(room.height), material: null },
      openings,
    },
    furniture,
    adjacency: {
      relations: adjacency.relations.map((r) => ({ ...r, across: [r.across[0], r.across[1]], height: [r.height[0], r.height[1]] })),
      assemblies: adjacency.assemblies.map((g, i) => ({ id: `assembly-${i + 1}`, furniture: [...g.modules] })),
    },
    materials: table.entries,
    camera: {
      view: input.camera.view,
      position: v3(...input.camera.position),
      target: v3(...input.camera.target),
      fov: r1(input.camera.fov),
      aspect: Math.round(input.camera.aspect * 10000) / 10000,
    },
    styling: { timeOfDay: styling.timeOfDay, lighting: styling.lighting, roomType: styling.roomType, decor: styling.decor, people: styling.people },
  };
  return validateScene(scene);
}

// ---------------------------------------------------------------------------------------------- schema

const MAX_FURNITURE = 40;
const MAX_COMPONENTS = 400;
const MAX_MATERIALS = 200;
const MAX_MM = 50_000;

const isNum = (v: unknown, min = -MAX_MM, max = MAX_MM) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
const isVec = (v: unknown, min = -MAX_MM, max = MAX_MM) => Array.isArray(v) && v.length === 3 && v.every((n) => isNum(n, min, max));
const isStr = (v: unknown, max = 200) => typeof v === "string" && v.length > 0 && v.length <= max;
const isHex = (v: unknown) => v === null || (typeof v === "string" && /^#[0-9A-F]{6}$/.test(v));

/**
 * Validates a scene against schema multi3d-scene (SCENE_VERSION) (structure, types, ranges, counts, material
 * references). The server validates every scene it built before any request is assembled.
 */
export function validateScene(data: unknown): Result<Scene> {
  const bad = (path: string) => fail({ code: "scene_invalid", params: { path } });
  if (!data || typeof data !== "object") return bad("$");
  const s = data as Record<string, unknown> & Partial<Scene>;
  if (s.schema !== SCENE_SCHEMA || s.version !== SCENE_VERSION) return bad("schema");
  if (!s.materials || typeof s.materials !== "object") return bad("materials");
  const materialKeys = Object.keys(s.materials);
  if (materialKeys.length > MAX_MATERIALS) return bad("materials");
  for (const [key, m] of Object.entries(s.materials as Record<string, SceneMaterial>)) {
    if (!/^m\d+$/.test(key) || !m || !isStr(m.label) || !m.color || !isHex(m.color.hex)) return bad(`materials.${key}`);
    if ((m.roughness !== null && !isNum(m.roughness, 0, 1)) || (m.metalness !== null && !isNum(m.metalness, 0, 1))) return bad(`materials.${key}`);
  }
  const ref = (v: unknown) => v === null || (typeof v === "string" && Object.hasOwn(s.materials!, v));
  const room = s.room;
  if (!room || !isVec(room.size, 1) || !Array.isArray(room.walls) || room.walls.length !== 4 || !room.floor || !ref(room.floor.material)) return bad("room");
  if (room.walls.some((w) => !isStr(w.id, 10) || !isNum(w.length, 1) || !ref(w.material))) return bad("room.walls");
  if (!Array.isArray(room.openings) || room.openings.length > 40) return bad("room.openings");
  for (const [i, o] of room.openings.entries()) {
    if ((o.kind !== "window" && o.kind !== "door") || ![o.offset, o.sill, o.width, o.height].every((n) => isNum(n, 0)) || typeof o.open !== "boolean" || typeof o.design !== "object" || o.design === null) return bad(`room.openings.${i}`);
    const d = o.design as SceneOpeningDesign;
    const okDesign =
      typeof d.frame === "object" &&
      d.frame !== null &&
      ref(d.frame.material) &&
      (d.frame.profileMm === null || isNum(d.frame.profileMm, 0)) &&
      Number.isInteger(d.sashes) &&
      d.sashes >= 0 &&
      [d.glass, d.leaf, d.handle].every(ref) &&
      (d.sill === null || (typeof d.sill === "object" && ref(d.sill.material) && isNum(d.sill.depthMm, 0) && isNum(d.sill.overhangMm, 0)));
    if (!okDesign) return bad(`room.openings.${i}.design`);
  }
  if (!Array.isArray(s.furniture) || s.furniture.length > MAX_FURNITURE) return bad("furniture");
  let components = 0;
  for (const [i, f] of s.furniture.entries()) {
    if (!isStr(f.id, 80) || !isStr(f.type, 80) || !isVec(f.size, 0) || !f.placement || ![f.placement.x, f.placement.y, f.placement.z].every((n) => isNum(n)) || !isNum(f.placement.rotation, -360, 360) || !isStr(f.state, 40)) return bad(`furniture.${i}`);
    if (!Array.isArray(f.components)) return bad(`furniture.${i}.components`);
    components += f.components.length;
    for (const [j, c] of f.components.entries()) {
      if (!isStr(c.id, 120) || !isStr(c.kind, 60) || (c.size !== null && !isVec(c.size, 0)) || (c.at !== null && !isVec(c.at)) || !ref(c.material)) return bad(`furniture.${i}.components.${j}`);
    }
  }
  if (components > MAX_COMPONENTS) return bad("furniture.components");
  const ids = new Set(s.furniture.map((f) => f.id));
  const faces = new Set(["left", "right", "front", "back"]);
  const span = (v: unknown) => Array.isArray(v) && v.length === 2 && v.every((n) => isNum(n)) && v[0] <= v[1];
  const adj = s.adjacency;
  if (!adj || !Array.isArray(adj.relations) || !Array.isArray(adj.assemblies) || adj.relations.length > MAX_FURNITURE * MAX_FURNITURE) return bad("adjacency");
  for (const [i, r] of adj.relations.entries()) {
    const okRelation =
      ids.has(r.a) && ids.has(r.b) && r.a !== r.b && faces.has(r.faceA) && faces.has(r.faceB) && isNum(r.separationMm, 0) &&
      typeof r.contact === "boolean" && typeof r.docked === "boolean" && r.contact === (r.separationMm === 0) && span(r.across) && span(r.height);
    if (!okRelation) return bad(`adjacency.relations.${i}`);
  }
  const grouped = new Set<string>();
  for (const [i, g] of adj.assemblies.entries()) {
    if (!isStr(g.id, 40) || !Array.isArray(g.furniture) || g.furniture.length < 2 || (g.furniture as unknown[]).some((id) => typeof id !== "string" || !ids.has(id) || grouped.has(id))) return bad(`adjacency.assemblies.${i}`);
    for (const id of g.furniture) grouped.add(id);
  }
  const cam = s.camera;
  if (!cam || !isVec(cam.position) || !isVec(cam.target) || !isNum(cam.fov, 5, 120) || !isNum(cam.aspect, 0.3, 3.5) || !isStr(cam.view, 40)) return bad("camera");
  if (!s.styling || !parseEnhancementOptions({ ...s.styling, instructions: "" })) return bad("styling");
  return ok(s as Scene);
}

/** Deterministic serialization: keys sorted at every level, no whitespace. The scene hash is over this. */
export function canonicalSceneJson(scene: Scene): string {
  const sort = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(sort)
      : v && typeof v === "object"
        ? Object.fromEntries(
            Object.keys(v as object)
              .sort()
              .map((k) => [k, sort((v as Record<string, unknown>)[k])]),
          )
        : v;
  return JSON.stringify(sort(scene));
}

/** Customer notes stay outside the scene (they are untrusted text, delimited separately in the prompt). */
export function sceneNotes(options: EnhancementOptions): string {
  return cleanInstructions(options.instructions);
}
