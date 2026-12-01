import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { openingParts } from "@/components/three/room/roomScene";
import { addModule, setModuleState, setPlacement, setRoom, updateModuleConfiguration } from "../arrangement/operations";
import type { Arrangement } from "../arrangement/types";
import { addDoor, addDrawers } from "../attachments/operations";
import type { CompartmentNode } from "../compartments/types";
import { DEFAULT_CABINET } from "../furniture/defaults";
import type { CabinetConfiguration } from "../furniture/types";
import { PANEL_GRAIN } from "../geometry/grain";
import { DEFAULT_ROOM } from "../room/defaults";
import { addOpening } from "../room/operations";
import { BED_PRODUCTS, getBedOptions } from "../beds/catalog";
import componentsJson from "../beds/data/clickbedComponents.json";
import { DEFAULT_ENHANCEMENT_OPTIONS } from "./enhancement";
import { hardwareFinishSelection } from "../materials/bindings";
import { colorWords, finishClass } from "./colorWords";
import { canonicalSceneJson, describeMaterial, exportScene, validateScene, type Scene, type SceneCamera } from "./scene";
import { configurationSummary } from "./summary";

function must<T>(r: { ok: true; value: T } | { ok: false; issues: readonly unknown[] }): T {
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
}

const CAMERA: SceneCamera = { view: "front-right", position: [4500, 1600, 4200], target: [2500, 900, 500], fov: 40, aspect: 16 / 9 };

/** A cabinet with a door on the top compartment and two drawers bottom-left (with handles). */
function cabinetWithFronts(): CabinetConfiguration {
  const split: CompartmentNode = {
    id: "root",
    split: { direction: "horizontal", ratio: 0.5 },
    children: [{ id: "c1" }, { id: "c2", split: { direction: "vertical", ratio: 0.5 }, children: [{ id: "c3" }, { id: "c4" }] }],
  };
  let c: CabinetConfiguration = { ...DEFAULT_CABINET, compartments: split };
  const door = addDoor(c, "c2", "single");
  if (!door.ok) throw new Error(door.error.message);
  c = door.configuration;
  const drawers = addDrawers(c, "c1");
  if (!drawers.ok) throw new Error(drawers.error.message);
  // Bar handles on every front (new fronts have none by default).
  return {
    ...drawers.configuration,
    attachments: drawers.configuration.attachments.map((x) => ({ ...x, configuration: { ...x.configuration, handle: { ...x.configuration.handle, type: "bar" as const } } })),
  } as CabinetConfiguration;
}

function arrangement(): Arrangement {
  let a: Arrangement = { room: { ...DEFAULT_ROOM, width: 5600, depth: 4300 }, modules: [] };
  a = setRoom(a, must(addOpening(a.room, "window", "back")).room);
  a = setRoom(a, must(addOpening(a.room, "door", "left")).room);
  const cabinet = must(addModule(a, "cabinet"));
  a = cabinet.arrangement;
  a = must(updateModuleConfiguration(a, cabinet.id, cabinetWithFronts())).arrangement;
  a = must(setPlacement(a, cabinet.id, { rotationDeg: 90, x: 2600, z: 900 })).arrangement;
  const bed = must(addModule(a, "clickbed-o"));
  a = bed.arrangement;
  const bedModule = a.modules.find((m) => m.id === bed.id)!;
  a = must(updateModuleConfiguration(a, bed.id, { ...(bedModule.configuration as object), mattress: true, firmness: "H3" })).arrangement;
  return must(setModuleState(a, bed.id, "unfolded")).arrangement;
}

const scene = (a: Arrangement = arrangement(), extra: Partial<Parameters<typeof exportScene>[0]> = {}): Scene =>
  must(exportScene({ arrangement: a, camera: CAMERA, styling: DEFAULT_ENHANCEMENT_OPTIONS, openingParts, ...extra }));

describe("universal scene export", () => {
  it("describes the room: dimensions, walls, floor, ceiling, and every opening with its design", () => {
    const s = scene();
    expect(s).toMatchObject({ schema: "multi3d-scene", version: 3, units: { length: "mm", angle: "deg" } });
    expect(s.room.size).toEqual([5600, DEFAULT_ROOM.height, 4300]);
    expect(s.room.walls.map((w) => [w.label, w.length])).toEqual([["A", 5600], ["B", 4300], ["C", 5600], ["D", 4300]]);
    expect(s.room.ceiling).toEqual({ height: DEFAULT_ROOM.height, material: null }); // not modelled: not invented
    expect(s.room.openings.map((o) => [o.kind, o.wall])).toEqual([["window", "A"], ["door", "D"]]);
    const [window, door] = s.room.openings;
    expect(window.inward).toEqual([0, 1]);
    // Condensed from the room scene's parts: materials, frame profile, sashes, sill (no per-piece list).
    expect(window).not.toHaveProperty("parts");
    expect(window.design.sashes).toBeGreaterThanOrEqual(1);
    expect(window.design.frame.profileMm).toBeGreaterThan(0);
    expect(window.design).toMatchObject({ glass: expect.any(String), sill: { material: expect.any(String), depthMm: expect.any(Number), overhangMm: expect.any(Number) }, leaf: null });
    expect(door.design).toMatchObject({ sashes: 1, leaf: expect.any(String), handle: expect.any(String), glass: null, sill: null });
    for (const o of s.room.openings)
      for (const key of [o.design.frame.material, o.design.glass, o.design.sill?.material, o.design.leaf, o.design.handle]) if (key) expect(s.materials[key].label).not.toBe("unknown");
    expect(s.materials[s.room.walls[0].material].color).toMatchObject({ hex: DEFAULT_ROOM.wallColors.back.toUpperCase(), source: "configured" });
  });

  it("describes a cabinet panel by panel: geometry, grain, finishes, hinges, slides and handles", () => {
    const s = scene();
    const cabinet = s.furniture.find((f) => f.type === "cabinet")!;
    expect(cabinet.placement).toEqual({ x: 2600, y: 0, z: 900, rotation: 90 });
    const kinds = cabinet.components.map((c) => c.kind);
    expect(kinds).toEqual(expect.arrayContaining(["left-side", "right-side", "top", "bottom", "shelf", "divider", "door", "drawer-front", "handle"]));
    // Boxes of closed drawers are hidden inside the carcass: not exported.
    expect(kinds).not.toContain("drawer-side");
    for (const c of cabinet.components) {
      expect(c.size).toHaveLength(3);
      expect(c.at).toHaveLength(3);
      if (c.kind !== "handle") expect(c.grain).toBe(PANEL_GRAIN[c.kind as keyof typeof PANEL_GRAIN]);
      const material = s.materials[c.material!];
      expect(material.label).not.toBe("unknown");
      expect(material.roughness).not.toBeNull();
    }
    const door = cabinet.components.find((c) => c.kind === "door")!;
    // The configured hinge side of the single door.
    const configured = (arrangement().modules.find((m) => m.typeId === "cabinet")!.configuration as CabinetConfiguration).attachments.find((x) => x.type === "door")!;
    expect(door.motion).toBe(`hinge-${(configured.configuration as { hinge: string }).hinge}`);
    expect(door.open).toBe(false);
    expect(cabinet.components.filter((c) => c.kind === "drawer-front").every((c) => c.motion === "slide")).toBe(true);
    expect(cabinet.components.find((c) => c.kind === "handle")!.handle).toMatchObject({ type: expect.any(String), orientation: expect.any(String) });
  });

  it("describes a wall bed in its state, with decors, mattress and WooCommerce attributes", () => {
    const s = scene(arrangement(), { productNames: new Map([["CB-BED-O-140X200-STANDARD", "ClickBed O 140x200 Standard"]]) });
    const bed = s.furniture.find((f) => f.type === "clickbed-o")!;
    expect(bed.state).toBe("unfolded");
    expect(bed.states).toEqual(["folded", "unfolded"]);
    expect(bed.components.map((c) => c.kind)).toEqual(["wall-bed-carcass", "bed-base", "bed-platform-envelope", "mattress", "lifting-mechanism"]);
    // Geometry of every visible component, from the asset-prepared metadata (clickbedComponents.json).
    for (const c of bed.components) {
      expect(c.size).toHaveLength(3);
      expect(c.at).toHaveLength(3);
    }
    const mattress = bed.components.find((c) => c.kind === "mattress")!;
    // The unfolded bed lies along the carcass width: mattress length along x, 1400 mm deep.
    expect(mattress.size![0]).toBeGreaterThan(1900);
    expect(mattress.size![2]).toBe(1400);
    expect(mattress.note).toContain("product mattress height 200 mm");
    // The mattress colour lives in the supplied 3D model, not in the configurator: unknown, not invented;
    // its finish (textile ticking) is known.
    const ticking = s.materials[mattress.material!];
    expect(ticking.color).toEqual({ hex: null, source: "unavailable", words: null });
    expect(ticking.roughness).not.toBeNull();
    const carcass = bed.components.find((c) => c.kind === "wall-bed-carcass")!;
    expect(s.materials[carcass.material!].decor).toMatchObject({ code: expect.any(String), name: expect.any(String) });
    expect(bed.attributes).toMatchObject({ "pa_kolor-frontu": expect.any(String), "pa_kolor-obudowy": expect.any(String), pa_twardosc: "H3" });
    // The product name only when the catalog knows the SKU; otherwise unknown, never invented.
    expect(bed.product.name).toBeNull();
  });

  it("follows mechanical states: folded bed, open cabinet fronts", () => {
    const a = arrangement();
    const bedId = a.modules.find((m) => m.typeId === "clickbed-o")!.id;
    const folded = scene(must(setModuleState(a, bedId, "folded")).arrangement);
    const bed = folded.furniture.find((f) => f.id === bedId)!;
    expect(bed.state).toBe("folded");
    expect(bed.components.some((c) => c.kind === "bed-platform-envelope")).toBe(false);
    expect(bed.components.find((c) => c.id === "front")).toMatchObject({ kind: "front-panels", size: expect.any(Array), at: expect.any(Array) });
    expect(bed.components.find((c) => c.kind === "mattress")!.note).toMatch(/inside the folded bed/);
    const cabinet = a.modules.find((m) => m.typeId === "cabinet")!;
    const doorId = (cabinet.configuration as CabinetConfiguration).attachments.find((x) => x.type === "door")!.id;
    const open = scene(a, { openFronts: { moduleId: cabinet.id, attachmentIds: [doorId] } });
    const door = open.furniture.find((f) => f.id === cabinet.id)!.components.find((c) => c.kind === "door")!;
    expect(door.open).toBe(true);
  });

  it("states the camera and the styling, never the customer's free text", () => {
    const s = scene(arrangement(), { styling: { ...DEFAULT_ENHANCEMENT_OPTIONS, timeOfDay: "evening", instructions: "rośliny" } });
    expect(s.camera).toEqual({ view: "front-right", position: [4500, 1600, 4200], target: [2500, 900, 500], fov: 40, aspect: 1.7778 });
    expect(s.styling.timeOfDay).toBe("evening");
    expect(JSON.stringify(s)).not.toContain("rośliny");
  });

  it("is deterministic; the canonical JSON changes with the configuration, camera or styling", () => {
    const a = arrangement();
    const base = canonicalSceneJson(scene(a));
    expect(canonicalSceneJson(scene(a))).toBe(base);
    expect(canonicalSceneJson(scene(must(setPlacement(a, a.modules[0].id, { x: 2700 })).arrangement))).not.toBe(base);
    expect(canonicalSceneJson(must(exportScene({ arrangement: a, camera: { ...CAMERA, view: "front" }, styling: DEFAULT_ENHANCEMENT_OPTIONS, openingParts })))).not.toBe(base);
    expect(canonicalSceneJson(scene(a, { styling: { ...DEFAULT_ENHANCEMENT_OPTIONS, decor: "rich" } }))).not.toBe(base);
    expect(base.length).toBeLessThan(20_000); // concise
  });
});

describe("asset-prepared bed component metadata", () => {
  it("covers every size the shop sells, in both states, with carcass and front geometry; materials are marked not authored", () => {
    const data = componentsJson as unknown as { materials: { authored: boolean }; models: Record<string, Record<string, Record<string, Record<string, { size: number[] }>>>> };
    expect(data.materials.authored).toBe(false);
    for (const product of BED_PRODUCTS) {
      for (const size of getBedOptions(product.productId).sizes.map((s) => s.key)) {
        for (const state of ["folded", "unfolded"]) {
          const meshes = data.models[product.typeId]?.[size]?.[state];
          expect(meshes?.body?.size, `${product.typeId} ${size} ${state}`).toHaveLength(3);
          expect(meshes?.front?.size, `${product.typeId} ${size} ${state}`).toHaveLength(3);
        }
        expect(data.models[product.typeId][size].unfolded.mattress, `${product.typeId} ${size}`).toBeDefined();
      }
    }
  });
});

describe("scene schema validation", () => {
  it("accepts an exported scene and rejects malformed or out-of-range data", () => {
    const s = scene();
    expect(validateScene(JSON.parse(JSON.stringify(s))).ok).toBe(true);
    const broken = (patch: (x: Record<string, unknown>) => void) => {
      const copy = JSON.parse(JSON.stringify(s)) as Record<string, unknown>;
      patch(copy);
      return validateScene(copy);
    };
    expect(broken((x) => (x.version = 1))).toMatchObject({ ok: false });
    expect(broken((x) => (((x.room as Record<string, unknown>).openings as Record<string, unknown>[])[0].design = { sashes: -1 }))).toMatchObject({ ok: false });
    expect(broken((x) => ((x.room as Record<string, unknown>).size = [1, 2]))).toMatchObject({ ok: false });
    expect(broken((x) => ((x.furniture as Record<string, unknown>[])[0].placement = { x: Infinity, y: 0, z: 0, rotation: 0 }))).toMatchObject({ ok: false });
    expect(broken((x) => (((x.furniture as Scene["furniture"][number][])[0].components[0] as unknown as Record<string, unknown>).material = "m999"))).toMatchObject({ ok: false });
    expect(broken((x) => ((x.camera as Record<string, unknown>).fov = 500))).toMatchObject({ ok: false });
    expect(broken((x) => ((x.styling as Record<string, unknown>).people = "crowd"))).toMatchObject({ ok: false });
    expect(validateScene(null)).toMatchObject({ ok: false });
  });
});

describe("fidelity regressions: the configuration summary and material descriptions", () => {
  const summary = (a: Arrangement = arrangement(), extra: Partial<Parameters<typeof exportScene>[0]> = {}) => configurationSummary(scene(a, extra));

  it("architectural elements: exact window / door counts per wall, including zero, and no others", () => {
    const text = summary();
    expect(text).toMatch(/- Wall A \(back\), [\d.]+ m; windows: 1 \(.+\); doors: 0\./);
    expect(text).toMatch(/- Wall B \(right\), [\d.]+ m; windows: 0; doors: 0\./);
    expect(text).toMatch(/- Wall C \(front\), [\d.]+ m; windows: 0; doors: 0\./);
    expect(text).toMatch(/- Wall D \(left\), [\d.]+ m; windows: 0; doors: 1 \(.+\)\./);
    expect(text).toContain("exactly 1 window(s) and exactly 1 door(s) in the whole room. No other openings or architectural features");
    // A room without openings states zero everywhere — never leaves it to the model.
    const bare: Arrangement = { ...arrangement(), room: { ...arrangement().room, openings: [] } };
    const none = summary(bare);
    for (const wall of ["A (back)", "B (right)", "C (front)", "D (left)"]) expect(none).toMatch(new RegExp(`- Wall ${wall.replace(/[()]/g, "\\$&")}, [\\d.]+ m; windows: 0; doors: 0\\.`));
    expect(none).toContain("exactly 0 window(s) and exactly 0 door(s)");
    // Windows keep their size and position.
    expect(text).toMatch(/windows: 1 \([\d.]+ m wide × [\d.]+ m high, sill at [\d.]+ m, starting [\d.]+ m from the wall's left end, closed; 2 glazed sash\(es\), frame [^;]+\)/);
  });

  it("material colours: deterministic words from the hex value; every visible surface is stated with words and hex", () => {
    expect(colorWords("#FFFFFF")).toBe("pure white");
    expect(colorWords("#F2F0EA")).toBe("off-white (warm)"); // "Biały mat" — white, never "light yellow"
    expect(colorWords("#F2F2F0")).toBe("off-white (neutral)");
    expect(colorWords("#C5C5C3")).toBe("very light grey (neutral)");
    expect(colorWords("#484B50")).toBe("dark grey (anthracite, cool)");
    expect(colorWords("#232323")).toBe("very dark grey (near black)");
    expect(colorWords("#C9A273")).toBe("medium brown (honey / medium wood tone)");
    expect(colorWords("#67452F")).toBe("dark brown (dark wood tone)");
    expect(colorWords(null)).toBeNull();
    expect(colorWords("red")).toBeNull();
    const s = scene();
    const text = configurationSummary(s);
    const visible = new Set(["left-side", "right-side", "top", "bottom", "door", "drawer-front", "handle", "wall-bed-carcass", "bed-base"]);
    for (const f of s.furniture) {
      for (const c of f.components.filter((x) => visible.has(x.kind) && x.material)) {
        const mat = s.materials[c.material!];
        expect(mat.color.hex).not.toBeNull();
        expect(text).toContain(`${mat.color.words} (${mat.color.hex})`);
      }
    }
    for (const wall of s.room.walls) expect(text).toContain(`${s.materials[wall.material].color.words} (${s.materials[wall.material].color.hex})`);
    // Decor code and name of the bed decors, never a substitute.
    const bed = s.furniture.find((f) => f.category === "bed")!;
    for (const kind of ["wall-bed-carcass", "bed-base"]) {
      const decor = s.materials[bed.components.find((c) => c.kind === kind)!.material!].decor!;
      expect(text).toContain(`"${decor.code} ${decor.structure} ${decor.name}"`);
    }
    // Unknown colours are stated as unknown and neutral, never invented.
    expect(text).toMatch(/Mattress: .*colour not specified by the configuration — keep it neutral and inconspicuous/);
    expect(text).toContain("- Neutral, daylight-balanced white balance");
  });

  it("gloss preservation: finish classes from the finish profile, stated for every surface", () => {
    expect([finishClass(0.85), finishClass(0.55), finishClass(0.4), finishClass(0.3), finishClass(0.2), finishClass(0.05), finishClass(null)]).toEqual(["matte", "matte", "satin", "satin", "gloss", "mirror-gloss", null]);
    expect(finishClass(0.7, 0.8)).toBe("gloss"); // lacquered (clearcoat) board
    expect(finishClass(0.05, 0.8)).toBe("mirror-gloss");
    const chrome = describeMaterial(hardwareFinishSelection("chrome"), "Chrom");
    expect(chrome.metallic).toBe(true);
    expect(["gloss", "mirror-gloss"]).toContain(chrome.finish);
    const black = describeMaterial(hardwareFinishSelection("black-matte"), "Czarny mat");
    expect([black.metallic, black.finish]).toEqual([false, "matte"]);
    // A chrome handle stays a glossy metal in the summary; matte boards stay matte.
    const a = arrangement();
    const cabinet = a.modules.find((m) => m.typeId === "cabinet")!;
    const config = cabinet.configuration as CabinetConfiguration;
    const chromed = must(
      updateModuleConfiguration(a, cabinet.id, {
        ...config,
        attachments: config.attachments.map((x) => ({ ...x, configuration: { ...x.configuration, handle: { ...x.configuration.handle, finish: "chrome" as const } } })),
      } as CabinetConfiguration),
    ).arrangement;
    const text = summary(chromed);
    expect(text).toMatch(new RegExp(`Handles: exactly \\d+, all straight bar handles — "Chrom", [^,]+ \\(#[0-9A-F]{6}\\), metallic ${chrome.finish}`));
    expect(text).toMatch(/Carcass \(sides, top, bottom\): "[^"]+", [^,]+ \(#[0-9A-F]{6}\), matte/);
  });

  it("furniture geometry: piece count, dimensions, placement, element and handle counts, mechanical state", () => {
    const s = scene();
    const text = configurationSummary(s);
    expect(text).toContain("FURNITURE — exactly 2 configured piece(s) (1 × cabinet, 1 × bed)");
    const cabinet = s.furniture.find((f) => f.category === "cabinet")!;
    const mm = (v: number) => `${(v / 1000).toFixed(2)} m`;
    expect(text).toContain(`${mm(cabinet.size[0])} wide × ${mm(cabinet.size[1])} high × ${mm(cabinet.size[2])} deep`);
    const doors = cabinet.components.filter((c) => c.kind === "door").length;
    const drawers = cabinet.components.filter((c) => c.kind === "drawer-front").length;
    const handles = cabinet.components.filter((c) => c.kind === "handle");
    expect([doors, drawers, handles.length]).toEqual([1, 3, 4]);
    expect(text).toContain(`exactly ${doors} door(s)`);
    expect(text).toContain(`exactly ${drawers} drawer front(s) (all closed)`);
    expect(text).toContain(`Handles: exactly ${handles.length}, all straight bar handles`);
    // Each handle names its front, length, orientation and position on the front.
    for (const h of handles) {
      expect(cabinet.components.some((c) => c.id === h.handle!.front && (c.kind === "door" || c.kind === "drawer-front"))).toBe(true);
      expect(h.handle!.lengthMm).toBeGreaterThan(0);
      expect(h.handle!.position).toMatch(/^(near the left edge|centred horizontally|near the right edge), (near the bottom|at mid height|near the top)$/);
      expect(text).toContain(`${h.handle!.lengthMm} mm long, ${h.handle!.orientation}, ${h.handle!.position}`);
    }
    // The hidden boxes of closed drawers are not part of the visible scene; an open drawer shows its box.
    expect(cabinet.components.some((c) => c.kind === "drawer-side")).toBe(false);
    const a = arrangement();
    const cabinetModule = a.modules.find((m) => m.typeId === "cabinet")!;
    const drawer = (cabinetModule.configuration as CabinetConfiguration).attachments.find((x) => x.type === "drawer")!;
    const openScene = scene(a, { openFronts: { moduleId: cabinetModule.id, attachmentIds: [drawer.id] } });
    expect(openScene.furniture.find((f) => f.category === "cabinet")!.components.some((c) => c.kind === "drawer-side")).toBe(true);
    // Mechanical state of the bed, stated in words.
    expect(text).toContain("State: UNFOLDED — the sleeping platform is lowered and lies horizontally");
    const bedId = a.modules.find((m) => m.typeId === "clickbed-o")!.id;
    expect(summary(must(setModuleState(a, bedId, "folded")).arrangement)).toContain("State: FOLDED — the bed is closed vertically inside the carcass");
    // Placement: each piece's wall and facing direction.
    expect(text).toMatch(/ClickBed O|clickbed-o/);
    expect(text).toMatch(/its front faces into the room towards wall/);
    expect(text).toContain("CAMERA");
    expect(text).toMatch(/Lens: vertical field of view 40°/);
  });
});

describe("contacts, gaps and assemblies: stated exactly from the configured geometry", () => {
  const placed = (a: Arrangement, x: number, rotationDeg = 0, z = 250): Arrangement => {
    const added = must(addModule(a, "cabinet"));
    return must(setPlacement(added.arrangement, added.id, { x, z, rotationDeg })).arrangement;
  };
  // 800 × 500 mm cabinets: 1 in the corner of walls A and D, 2 docked to it, 3 with a 400 mm gap.
  const row = () => [400, 1200, 2400].reduce<Arrangement>((a, x) => placed(a, x), { room: { ...DEFAULT_ROOM, width: 5000, depth: 4000, openings: [] }, modules: [] });

  it("touching modules and walls are 0 mm; intentional gaps keep their size; the rules are mandatory", () => {
    const text = configurationSummary(scene(row()));
    expect(text).toContain("CONTACTS, GAPS AND ASSEMBLIES — exact, from the configured geometry and docking (mandatory)");
    expect(text).toContain("- 1. cabinet: stands directly on the floor (no gap underneath); back touches wall A (back) — 0 mm, no clearance; left side touches wall D (left) — 0 mm, no clearance.");
    expect(text).toContain("- Connected assembly 1 — 2 separate pieces, in this order from left to right seen from their fronts: 1. cabinet (module-1) → 2. cabinet (module-2).");
    expect(text).toContain("- Not connected to any other piece: 3. cabinet (module-3).");
    expect(text).toContain("- 1. cabinet (module-1) right side touches 2. cabinet (module-2) left side: 0 mm surface to surface, direct physical contact (docked); contact area 0–500 mm from the back of piece 1, 0–1800 mm above the floor.");
    expect(text).toContain("- 2. cabinet (module-2) right side faces 3. cabinet (module-3) left side: exactly 400 mm surface to surface — an intentional gap, keep it");
    expect(text).not.toMatch(/1\. cabinet \(module-1\) right side (touches|faces) 3\./); // far apart: open space, not a relationship
    expect(text).not.toMatch(/flush|shadow joint/); // contact is not flush alignment; a seam may show
    const rules = readFileSync("src/server/prompts/furniture-preservation.md", "utf8");
    expect(rules).toMatch(/## Immutable: contacts, gaps and assemblies/);
    expect(rules).toMatch(/Contact does not mean equal size or flush fronts/);
    expect(rules.match(/^## /gm)).toHaveLength(6); // one section for contacts, gaps and assemblies
  });

  it("a rotated piece against a side wall names the face that touches it", () => {
    // Rotated 90°: its back (500 mm deep) against wall D, front towards +x.
    const a = placed({ room: { ...DEFAULT_ROOM, width: 5000, depth: 4000, openings: [] }, modules: [] }, 250, 90, 1000);
    expect(configurationSummary(scene(a))).toContain("back touches wall D (left) — 0 mm, no clearance");
  });
});
