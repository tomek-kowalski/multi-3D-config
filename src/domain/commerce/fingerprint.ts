import type { Arrangement } from "../arrangement/types";
import { getFurnitureType } from "../modules/registry";
import type { ModuleInstance } from "../modules/types";

/**
 * Commercial fingerprint of an arrangement: only what can change a price or availability — every
 * module's id, configuration template, WooCommerce product and configuration. Placement, rotation, the
 * operational state (folded/unfolded), the room, the camera and the selection are not part of it, so
 * moving furniture or the view never asks for prices.
 *
 * Configurations are immutable objects, so each one is serialized once (a drag keeps the same object).
 */
const byConfiguration = new WeakMap<object, string>();

export function moduleCommercialKey(module: Pick<ModuleInstance, "id" | "typeId" | "productSku" | "configuration">): string {
  const configuration = module.configuration as object;
  let serialized = typeof configuration === "object" && configuration !== null ? byConfiguration.get(configuration) : undefined;
  if (serialized === undefined) {
    serialized = JSON.stringify(getFurnitureType(module.typeId).serialize(module.configuration));
    if (typeof configuration === "object" && configuration !== null) byConfiguration.set(configuration, serialized);
  }
  return `${module.id}|${module.typeId}|${module.productSku ?? ""}|${serialized}`;
}

export function commercialFingerprint(arrangement: Pick<Arrangement, "modules">): string {
  return arrangement.modules.map(moduleCommercialKey).join("\n");
}
