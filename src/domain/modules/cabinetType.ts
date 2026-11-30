import { getFrontProjection } from "../attachments/geometry";
import { cabinetOrderItems, colorSku, handleFinishSku } from "../commerce/cabinetSkus";
import type { CompartmentNode } from "../compartments/types";
import { MATERIAL_CATALOG, type MaterialSlot } from "../furniture/materials";
import { HANDLE_TYPE_NAMES, HARDWARE_FINISHES } from "../hardware/catalog";
import { validateCabinet } from "../constraints/validateCabinet";
import { DEFAULT_CABINET } from "../furniture/defaults";
import type { CabinetConfiguration } from "../furniture/types";
import { getFurnitureBounds } from "../geometry/buildCabinet";
import { parseCabinetDocument, toCabinetDocument } from "../serialization/cabinetJson";
import { fail, ok } from "../shared/issues";
import type { CommercialFacts, FurnitureTypeDefinition } from "./types";

export const CABINET_TYPE_ID = "cabinet";

/** Shelves (horizontal splits) and dividers (vertical splits) of the interior tree. */
function countSplits(node: CompartmentNode, out = { shelf: 0, divider: 0 }): { shelf: number; divider: number } {
  if ("split" in node) {
    out[node.split.direction === "horizontal" ? "shelf" : "divider"] += 1;
    for (const child of node.children) countSplits(child, out);
  }
  return out;
}

/**
 * Every material slot that exists on this cabinet (a slot of an absent part — no back panel, no plinth,
 * no doors, no drawers — is not a selection) with its finish product, the hardware on the fronts and the
 * construction elements.
 */
export function cabinetCommercialFacts(c: CabinetConfiguration): CommercialFacts {
  const doors = c.attachments.filter((a) => a.type === "door");
  const drawers = c.attachments.filter((a) => a.type === "drawer");
  const present: Readonly<Record<MaterialSlot, boolean>> = {
    body: true,
    interior: true,
    backPanel: c.backPanel.enabled,
    plinth: c.plinth.enabled,
    doorFront: doors.length > 0,
    drawerFront: drawers.length > 0,
  };
  const materials = (Object.keys(present) as MaterialSlot[])
    .filter((slot) => present[slot])
    .map((slot) => {
      const id = c.materials[slot];
      const known = MATERIAL_CATALOG.find((m) => m.id === id);
      return { slot, id, name: known?.name ?? null, sku: known ? colorSku(id) : null };
    });
  const hardware = new Map<string, { part: string; type: string; finish: string | null; count: number }>();
  for (const a of c.attachments) {
    const handle = a.configuration.handle;
    if (handle.type === "none") continue;
    const units = a.type === "door" ? (a.configuration.layout === "double" ? 2 : 1) : a.configuration.count;
    const finish = HARDWARE_FINISHES.find((f) => f.id === handle.finish);
    const part = a.type === "door" ? "door" : "drawer";
    const key = `${part}|${handle.type}|${handle.finish}`;
    const entry = hardware.get(key) ?? {
      part,
      type: `${HANDLE_TYPE_NAMES[handle.type]} (${handle.type})`,
      finish: finish ? `${finish.name} (${handleFinishSku(finish.id)})` : null,
      count: 0,
    };
    hardware.set(key, { ...entry, count: entry.count + units });
  }
  const splits = countSplits(c.compartments);
  const components: { kind: string; count: number; detail?: string }[] = [{ kind: "carcass", count: 1, detail: `panel thickness ${c.panelThickness} mm` }];
  for (const d of doors) {
    components.push({
      kind: "door",
      count: d.configuration.layout === "double" ? 2 : 1,
      detail: `${d.configuration.layout}${d.configuration.layout === "single" ? `, hinge ${d.configuration.hinge}` : ""}, ${d.configuration.mounting}, compartment ${d.compartmentId}`,
    });
  }
  for (const d of drawers) {
    components.push({ kind: "drawer", count: d.configuration.count, detail: `${d.configuration.placement}, ${d.configuration.mounting}, compartment ${d.compartmentId}` });
  }
  if (splits.shelf > 0) components.push({ kind: "shelf", count: splits.shelf });
  if (splits.divider > 0) components.push({ kind: "divider", count: splits.divider });
  if (c.backPanel.enabled) components.push({ kind: "back panel", count: 1, detail: `${c.backPanel.thickness} mm` });
  if (c.plinth.enabled) components.push({ kind: "plinth", count: 1, detail: `height ${c.plinth.height} mm, setback ${c.plinth.setback} mm` });
  return { attributes: {}, materials, hardware: [...hardware.values()], components };
}

/**
 * The existing parametric cabinet (kitchen-config), adapted to the module interface. Geometry,
 * validation, materials and the JSON format are the unchanged cabinet code; this file only maps
 * them onto the shared contract. The cabinet is static furniture: one state, no operation envelope
 * at room level (door and drawer swing inside the cabinet is checked by the cabinet's own rules).
 */
export const cabinetType: FurnitureTypeDefinition<CabinetConfiguration> = {
  id: CABINET_TYPE_ID,
  geometrySource: "parametric",
  category: "cabinet",
  nameKey: "furniture.cabinet",
  createDefault: () => DEFAULT_CABINET,
  // The footprint is the carcass; overlay fronts stand out in front of it (see collisionBoxes).
  footprint: (c) => ({ width: c.width, depth: c.depth, height: c.height }),
  states: () => ["closed"],
  collisionBoxes: (c) => [getFurnitureBounds(c, getFrontProjection(c))],
  operationEnvelope: () => null,
  validate: (c) =>
    validateCabinet(c).errors.map((e) => ({
      code: `cabinet.${e.code}`,
      path: e.field,
      // The cabinet's own (Polish) message is kept for detail; the UI localizes by code.
      params: { message: e.message },
    })),
  serialize: (c) => toCabinetDocument(c),
  parse: (data) => {
    const result = parseCabinetDocument(data);
    return result.ok
      ? ok(result.configuration)
      : fail(...result.issues.map((i) => ({ code: "cabinet.import_invalid", path: i.path, params: { message: i.message } })));
  },
  productReference: (c) => {
    const items = cabinetOrderItems(c);
    return { kind: "sku-bundle", skus: items.ok ? items.value.map((i) => (i.kind === "sku" ? i.sku : "")).filter(Boolean) : [] };
  },
  orderItems: cabinetOrderItems,
  summary: (c) => [
    { labelKey: "summary.dimensions", value: `${c.width} × ${c.height} × ${c.depth} mm` },
    { labelKey: "summary.panelThickness", value: `${c.panelThickness} mm` },
    { labelKey: "summary.bodyMaterial", value: c.materials.body },
    { labelKey: "summary.doorsAndDrawers", value: String(c.attachments.length) },
  ],
  commercialFacts: cabinetCommercialFacts,
};
