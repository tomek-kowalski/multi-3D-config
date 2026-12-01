import type { Scene, SceneComponent, SceneFurniture, SceneMaterial } from "./scene";

/**
 * The configuration-specific mandatory summary placed before the detailed scene JSON. Image models
 * follow plain words far more reliably than numbers or references into a material table, so every
 * critical fact of THIS configuration is restated here in words: architectural element counts per wall
 * (including zero), furniture count, dimensions, positions, mechanical states, colours (words + hex) and
 * finish classes, element and handle counts, the left-to-right order in the frame and the camera.
 *
 * It is derived only from the validated scene (no other source), so it can never contradict it.
 */

const m = (mm: number) => `${(mm / 1000).toFixed(2)} m`;
const WALL_NAME: Readonly<Record<string, string>> = { A: "A (back)", B: "B (right)", C: "C (front)", D: "D (left)" };

function materialText(mat: SceneMaterial | undefined): string {
  if (!mat) return "not specified";
  const parts: string[] = [];
  const name = mat.decor ? `${mat.decor.code} ${mat.decor.structure} ${mat.decor.name}` : mat.name;
  if (name) parts.push(`"${name}"`);
  parts.push(mat.color.hex ? `${mat.color.words} (${mat.color.hex})` : "colour not specified by the configuration — keep it neutral and inconspicuous");
  if (mat.finish) parts.push(`${mat.metallic ? "metallic " : ""}${mat.finish}`);
  parts.push(mat.texture);
  return parts.join(", ");
}

function count(components: readonly SceneComponent[], kind: string) {
  return components.filter((c) => c.kind === kind).length;
}

/** Which wall the furniture's back stands against (within 100 mm), and where along it. */
function wallPlacement(scene: Scene, f: SceneFurniture): string {
  const [W, , D] = scene.room.size;
  const r = (f.placement.rotation * Math.PI) / 180;
  const front = [Math.sin(r), Math.cos(r)];
  const depth = f.size[2];
  const back = [f.placement.x - (front[0] * depth) / 2, f.placement.z - (front[1] * depth) / 2];
  const walls = [
    { id: "A", d: back[1], along: f.placement.x / W },
    { id: "C", d: D - back[1], along: (W - f.placement.x) / W },
    { id: "D", d: back[0], along: (D - f.placement.z) / D },
    { id: "B", d: W - back[0], along: f.placement.z / D },
  ];
  const facing = Math.abs(front[1]) >= Math.abs(front[0]) ? (front[1] > 0 ? "C" : "A") : front[0] > 0 ? "B" : "D";
  const wall = walls.sort((a, b) => a.d - b.d)[0];
  const part = wall.along < 0.34 ? "left part" : wall.along > 0.66 ? "right part" : "middle";
  const against = wall.d <= 100 ? `back against wall ${WALL_NAME[wall.id]}, in its ${part} (seen facing that wall)` : "free-standing";
  return `${against}; its front faces into the room towards wall ${WALL_NAME[facing]}`;
}

function cabinetLines(scene: Scene, f: SceneFurniture): string[] {
  const mats = scene.materials;
  const byKind = (kinds: readonly string[]) => [...new Set(f.components.filter((c) => kinds.includes(c.kind) && c.material).map((c) => c.material!))];
  const lines: string[] = [];
  const carcass = byKind(["left-side", "right-side", "top", "bottom"]);
  for (const key of carcass) lines.push(`   - Carcass (sides, top, bottom): ${materialText(mats[key])}.`);
  const doorMats = byKind(["door"]);
  const drawerMats = byKind(["drawer-front"]);
  for (const key of doorMats) lines.push(`   - Door fronts: ${materialText(mats[key])}; grain vertical.`);
  for (const key of drawerMats) lines.push(`   - Drawer fronts: ${materialText(mats[key])}; grain horizontal.`);
  const doors = f.components.filter((c) => c.kind === "door");
  const drawers = f.components.filter((c) => c.kind === "drawer-front");
  const doorText = doors.length === 0 ? "no doors" : doors.map((d) => `${d.motion === "hinge-left" ? "hinged on the left" : d.motion === "hinge-right" ? "hinged on the right" : "door"}${d.open ? ", OPEN" : ", closed"}`).join("; ");
  lines.push(
    `   - Elements: exactly ${doors.length} door(s) (${doorText}); exactly ${drawers.length} drawer front(s) (${drawers.some((d) => d.open) ? "some OPEN" : "all closed"}); ${count(f.components, "shelf")} shelf/shelves and ${count(f.components, "divider")} vertical divider(s) inside; ${count(f.components, "back-panel") ? "back panel" : "no back panel"}; ${count(f.components, "plinth") ? "plinth" : "no plinth"}.`,
  );
  const handles = f.components.filter((c) => c.kind === "handle" && c.handle);
  if (handles.length === 0) lines.push("   - Handles: none — handleless fronts; do not add handles or knobs.");
  else {
    lines.push(`   - Handles: exactly ${handles.length}, all ${handles[0].handle!.type === "bar" ? "straight bar handles" : handles[0].handle!.type} — ${materialText(mats[handles[0].material!])}:`);
    // Identical handles (same length, orientation, front kind and position) are stated once with their count.
    const groups = new Map<string, number>();
    for (const h of handles) {
      const frontKind = (f.components.find((c) => c.id === h.handle!.front)?.kind ?? "front").replace("-", " ");
      const key = `${h.handle!.lengthMm} mm long, ${h.handle!.orientation}, ${h.handle!.position}|${frontKind}`;
      groups.set(key, (groups.get(key) ?? 0) + 1);
    }
    for (const [key, n] of groups) {
      const [text, front] = key.split("|");
      lines.push(n === 1 ? `     · 1 handle on the ${front}: ${text}.` : `     · ${n} handles, one on each of ${n} ${front}s: ${text}.`);
    }
  }
  return lines;
}

function bedLines(scene: Scene, f: SceneFurniture): string[] {
  const mats = scene.materials;
  const get = (id: string) => f.components.find((c) => c.id === id);
  const unfolded = f.state === "unfolded";
  const lines = [
    unfolded
      ? "   - State: UNFOLDED — the sleeping platform is lowered and lies horizontally on the floor in front of the carcass, running along the carcass width; the carcass interior is visible above it."
      : "   - State: FOLDED — the bed is closed vertically inside the carcass; only its flat front is visible; no mattress is visible.",
    `   - Carcass (body): ${materialText(mats[get("carcass")?.material ?? ""])}.`,
    `   - Front decor (${unfolded ? "underside of the bed base" : "visible closed front"}): ${materialText(mats[get("front")?.material ?? ""])}.`,
  ];
  const mattress = get("mattress");
  if (mattress) lines.push(`   - Mattress: ${mattress.note ?? ""}; ${materialText(mats[mattress.material ?? ""])}.`);
  const mechanism = get("mechanism");
  if (mechanism?.size) lines.push(`   - Lifting mechanism and legs: ${materialText(mats[mechanism.material ?? ""])}.`);
  return lines;
}

/** Gaps up to this size (mm) are stated; larger distances are open floor space. */
const STATED_GAP_MM = 600;
/** Positions are exported to 0.1 mm: a distance within 1 mm is a contact (docked / against the wall). */
const CONTACT_MM = 1;

interface Footprint {
  readonly label: string;
  readonly minX: number;
  readonly maxX: number;
  readonly minZ: number;
  readonly maxZ: number;
  /** Front and local +x (the right side seen from the front) in the room frame. */
  readonly front: readonly [number, number];
  readonly right: readonly [number, number];
  readonly y: number;
}

/** Axis-aligned footprint of a piece (rotations in 90° steps; null for any other rotation). */
function footprint(f: SceneFurniture, index: number): Footprint | null {
  const quarter = ((Math.round(f.placement.rotation) % 360) + 360) % 360;
  if (quarter % 90 !== 0 || Math.abs(f.placement.rotation - Math.round(f.placement.rotation)) > 0.01) return null;
  const r = (quarter * Math.PI) / 180;
  const round = (v: number) => Math.round(v);
  const front = [round(Math.sin(r)), round(Math.cos(r))] as const;
  const right = [round(Math.cos(r)), round(-Math.sin(r))] as const;
  const [w, , d] = f.size;
  const ex = quarter % 180 === 0 ? w / 2 : d / 2;
  const ez = quarter % 180 === 0 ? d / 2 : w / 2;
  const { x, z, y } = f.placement;
  return { label: `${index + 1}. ${f.product.name ?? f.type}`, minX: x - ex, maxX: x + ex, minZ: z - ez, maxZ: z + ez, front, right, y };
}

const mmText = (gap: number) => `${Math.round(gap)} mm`;

/**
 * CONTACTS, GAPS AND ASSEMBLIES: the floor and walls from the footprints of the exported placement and
 * size; between pieces from the scene's adjacency (their real volumes and the docking calculation — never
 * centre positions or overall bounding boxes): the connected assemblies and their order, the touching
 * surfaces with their contact area, and every facing gap with its exact size. Nothing is assumed beyond
 * the data.
 */
function fittingLines(scene: Scene): string[] {
  const [W, , D] = scene.room.size;
  const prints = scene.furniture.map(footprint);
  const lines: string[] = [];
  // Each wall: the inward normal points into the wall; which face of the piece faces it.
  const walls = [
    { id: "A", n: [0, -1], gap: (p: Footprint) => p.minZ },
    { id: "C", n: [0, 1], gap: (p: Footprint) => D - p.maxZ },
    { id: "D", n: [-1, 0], gap: (p: Footprint) => p.minX },
    { id: "B", n: [1, 0], gap: (p: Footprint) => W - p.maxX },
  ] as const;
  const face = (p: Footprint, n: readonly number[]) => {
    const dot = (v: readonly number[]) => v[0] * n[0] + v[1] * n[1];
    return dot(p.front) === 1 ? "front" : dot(p.front) === -1 ? "back" : dot(p.right) === 1 ? "right side" : "left side";
  };
  prints.forEach((p, i) => {
    if (!p) {
      lines.push(`- ${i + 1}. ${scene.furniture[i].product.name ?? scene.furniture[i].type}: rotated ${scene.furniture[i].placement.rotation}°; keep its exact position from the scene data.`);
      return;
    }
    const parts: string[] = [p.y <= CONTACT_MM ? "stands directly on the floor (no gap underneath)" : `base ${mmText(p.y)} above the floor`];
    for (const wall of walls) {
      const gap = wall.gap(p);
      if (gap > STATED_GAP_MM) continue;
      parts.push(
        gap <= CONTACT_MM
          ? `${face(p, wall.n)} touches wall ${WALL_NAME[wall.id]} — 0 mm, no clearance`
          : `${face(p, wall.n)} is exactly ${mmText(gap)} from wall ${WALL_NAME[wall.id]} — keep this gap`,
      );
    }
    lines.push(`- ${p.label}: ${parts.join("; ")}.`);
  });
  lines.push(...adjacencyLines(scene));
  return lines;
}

const FACE: Readonly<Record<string, string>> = { left: "left side", right: "right side", front: "front", back: "back" };

/** Between pieces: assemblies (identity and order), then each relation with its surfaces and separation. */
function adjacencyLines(scene: Scene): string[] {
  const index = new Map(scene.furniture.map((f, i) => [f.id, i]));
  const label = (id: string) => {
    const i = index.get(id)!;
    const f = scene.furniture[i];
    return `${i + 1}. ${f.product.name ?? f.type} (${f.id})`;
  };
  const lines: string[] = [];
  for (const g of scene.adjacency.assemblies) {
    lines.push(`- Connected assembly ${g.id.replace("assembly-", "")} — ${g.furniture.length} separate pieces, in this order from left to right seen from their fronts: ${g.furniture.map(label).join(" → ")}.`);
  }
  const grouped = new Set(scene.adjacency.assemblies.flatMap((g) => g.furniture));
  const alone = scene.furniture.filter((f) => !grouped.has(f.id));
  if (scene.furniture.length > 1 && alone.length > 0) lines.push(`- Not connected to any other piece: ${alone.map((f) => label(f.id)).join(", ")}.`);
  for (const r of scene.adjacency.relations) {
    const sideFace = r.faceA === "left" || r.faceA === "right";
    const area = `${r.across[0]}–${r.across[1]} mm ${sideFace ? "from the back" : "from the left edge"} of piece ${index.get(r.a)! + 1}, ${r.height[0]}–${r.height[1]} mm above the floor`;
    lines.push(
      r.contact
        ? `- ${label(r.a)} ${FACE[r.faceA]} touches ${label(r.b)} ${FACE[r.faceB]}: 0 mm surface to surface, direct physical contact${r.docked ? " (docked)" : ""}; contact area ${area}.`
        : `- ${label(r.a)} ${FACE[r.faceA]} faces ${label(r.b)} ${FACE[r.faceB]}: exactly ${r.separationMm} mm surface to surface — an intentional gap, keep it; facing area ${area}.`,
    );
  }
  return lines;
}

/** Plain-language camera: where the photographer stands, what is left/right, height, tilt and lens. */
function cameraLines(scene: Scene): string[] {
  const c = scene.camera;
  const [W, H, D] = scene.room.size;
  const fwd = [c.target[0] - c.position[0], c.target[1] - c.position[1], c.target[2] - c.position[2]];
  const horizontal = Math.hypot(fwd[0], fwd[2]) || 1;
  const f2 = [fwd[0] / horizontal, fwd[2] / horizontal];
  const right = [-f2[1], f2[0]];
  const wallOf = (v: number[]) => (Math.abs(v[1]) >= Math.abs(v[0]) ? (v[1] < 0 ? "A" : "C") : v[0] > 0 ? "B" : "D");
  const facing = wallOf(f2);
  const onRight = wallOf(right);
  const onLeft = wallOf([-right[0], -right[1]]);
  const behind = wallOf([-f2[0], -f2[1]]);
  const tilt = (Math.atan2(-fwd[1], horizontal) * 180) / Math.PI;
  const focal = 12 / Math.tan(((c.fov / 2) * Math.PI) / 180);
  const near = (v: number, max: number) => (v < max * 0.34 ? "near" : v > max * 0.66 ? "far" : "middle");
  const inside = c.position[0] > 0 && c.position[0] < W && c.position[2] > 0 && c.position[2] < D && c.position[1] < H;
  return [
    `- The photographer stands ${inside ? "inside the room" : "at the given camera position"} (x ${m(c.position[0])}, z ${m(c.position[2])}; ${near(c.position[2], D) === "far" ? "close to wall C" : near(c.position[2], D) === "near" ? "close to wall A" : "mid-room"}), camera at ${m(c.position[1])} height, looking towards wall ${WALL_NAME[facing]}${tilt > 1 ? `, tilted ${tilt.toFixed(0)}° downwards` : tilt < -1 ? `, tilted ${(-tilt).toFixed(0)}° upwards` : ", level"}.`,
    `- In the frame: wall ${WALL_NAME[facing]} in the background, wall ${WALL_NAME[onLeft]} on the left side, wall ${WALL_NAME[onRight]} on the right side; wall ${WALL_NAME[behind]} is behind the camera and not visible.`,
    `- Lens: vertical field of view ${c.fov}° (about ${focal.toFixed(0)} mm full-frame equivalent), 16:9 frame; straight verticals; keep this viewpoint — do not move the camera or change the perspective.`,
  ];
}

export function configurationSummary(scene: Scene): string {
  const lines: string[] = ["CONFIGURATION SUMMARY — MANDATORY (from the validated scene; the scene JSON below has the exact numbers)", "", "ROOM AND ARCHITECTURE"];
  const [W, H, D] = scene.room.size;
  lines.push(`- Room: ${m(W)} wide (walls A and C) × ${m(D)} deep (walls B and D), ceiling height ${m(H)}; flat ceiling, finish not specified — keep it plain and light.`);
  // Walls sharing one finish are stated once.
  const wallMaterials = [...new Set(scene.room.walls.map((w) => w.material))];
  if (wallMaterials.length === 1) lines.push(`- All walls: ${materialText(scene.materials[wallMaterials[0]])}.`);
  for (const wall of scene.room.walls) {
    const openings = scene.room.openings.filter((o) => o.wall === wall.label);
    const windows = openings.filter((o) => o.kind === "window");
    const doors = openings.filter((o) => o.kind === "door");
    const describe = (o: (typeof openings)[number]) => {
      const colour = (key: string | null) => {
        const mat = key ? scene.materials[key] : undefined;
        return mat?.color.hex ? `${mat.color.words} (${mat.color.hex})` : null;
      };
      const frame = colour(o.design.frame.material);
      const design = o.kind === "window" ? `${o.design.sashes} glazed sash(es)` : `${o.design.sashes} leaf/leaves${colour(o.design.leaf) ? ` ${colour(o.design.leaf)}` : ""}`;
      return `${m(o.width)} wide × ${m(o.height)} high${o.kind === "window" ? `, sill at ${m(o.sill)}` : ""}, starting ${m(o.offset)} from the wall's left end${o.open ? ", OPEN" : ", closed"}; ${design}${frame ? `, frame ${frame}` : ""}`;
    };
    lines.push(
      `- Wall ${WALL_NAME[wall.label]}, ${m(wall.length)}${wallMaterials.length === 1 ? "" : `: ${materialText(scene.materials[wall.material])}`}; windows: ${windows.length}${windows.length ? ` (${windows.map(describe).join("; ")})` : ""}; doors: ${doors.length}${doors.length ? ` (${doors.map(describe).join("; ")})` : ""}.`,
    );
  }
  const windows = scene.room.openings.filter((o) => o.kind === "window").length;
  const doors = scene.room.openings.filter((o) => o.kind === "door").length;
  lines.push(
    `- Totals: exactly ${windows} window(s) and exactly ${doors} door(s) in the whole room. No other openings or architectural features: no additional windows, doors, glazed walls, archways, niches, columns, beams, radiators, fireplaces or built-in units.`,
    `- Floor: ${materialText(scene.materials[scene.room.floor.material])}${scene.room.floor.plankAxis ? `, planks running along ${scene.room.floor.plankAxis === "x" ? "walls A/C" : "walls B/D"}` : ""}.`,
    "",
  );

  const kinds = new Map<string, number>();
  for (const f of scene.furniture) kinds.set(f.category, (kinds.get(f.category) ?? 0) + 1);
  lines.push(`FURNITURE — exactly ${scene.furniture.length} configured piece(s) (${[...kinds].map(([k, n]) => `${n} × ${k}`).join(", ")}); add no other furniture that could be mistaken for part of the order.`);
  scene.furniture.forEach((f, i) => {
    lines.push(
      `${i + 1}. ${f.product.name ?? f.type} (${f.category}, ${f.id}): ${m(f.size[0])} wide × ${m(f.size[1])} high × ${m(f.size[2])} deep; ${wallPlacement(scene, f)}.`,
    );
    lines.push(...(f.category === "cabinet" ? cabinetLines(scene, f) : f.category === "bed" ? bedLines(scene, f) : []));
  });

  // Left-to-right order of the furniture in the frame.
  const c = scene.camera;
  const fwd = [c.target[0] - c.position[0], c.target[2] - c.position[2]];
  const right = [-fwd[1], fwd[0]];
  const order = [...scene.furniture]
    .map((f, i) => ({ label: `${i + 1}. ${f.product.name ?? f.type}`, x: (f.placement.x - c.position[0]) * right[0] + (f.placement.z - c.position[2]) * right[1] }))
    .sort((a, b) => a.x - b.x)
    .map((o) => o.label);
  if (order.length > 1) lines.push(`- From left to right in the photograph: ${order.join(" → ")}.`);
  if (scene.furniture.length > 0) lines.push("", "CONTACTS, GAPS AND ASSEMBLIES — exact, from the configured geometry and docking (mandatory)", ...fittingLines(scene));
  lines.push("", "CAMERA", ...cameraLines(scene), "", "COLOUR RENDERING");
  lines.push(
    "- Neutral, daylight-balanced white balance: whites stay white, greys stay neutral grey, wood decors keep their stated tone. Lighting, time of day and styling may change brightness and shadows only — never the hue, lightness class or finish class of the furniture, walls or floor.",
  );
  return lines.join("\n");
}
