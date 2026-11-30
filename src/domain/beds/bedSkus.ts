import type { WooLineItem } from "../commerce/types";
import { fail, ok, type Result } from "../shared/issues";
import { findDecor, type BedAddon, type BedProductOptions } from "./catalog";

/**
 * ClickBed configuration → WooCommerce simple products (SKU), following the validated import
 * (docs/import/clickbed-final-import-report.md, woocommerce-clickbed-products-import.csv):
 *
 * - bed:      CB-BED-{MODEL}-{SIZE}-{DECOR GROUP}   e.g. CB-BED-O-DESK-140X200-STANDARD
 * - mattress: CB-MAT-VS-{SIZE}                      (firmness H3/H4 is an attribute, not a SKU)
 * - add-ons:  CB-SHELF-O, CB-LIGHT-LED, CB-OPEN-REMOTE, CB-LOCK-KEY
 *
 * Size, decor group, mattress and add-ons are configuration options of one configurable product; the
 * template only maps the selection to these SKUs. Prices are never part of this mapping: WooCommerce
 * prices every SKU. Front and body decors are within the decor group's price and travel as the note.
 */
export const BED_MODEL_SKU_TOKEN: Readonly<Record<string, string>> = {
  "clickbed-o": "O",
  "clickbed-o-classico": "O-CLASSICO",
  "clickbed-o-desk": "O-DESK",
};

export const BED_ADDON_SKUS: Readonly<Record<BedAddon["id"], string>> = {
  shelf: "CB-SHELF-O",
  led: "CB-LIGHT-LED",
  electricOpening: "CB-OPEN-REMOTE",
  extraLock: "CB-LOCK-KEY",
};

export interface BedSelection {
  readonly size: string;
  readonly decorCategory: string;
  readonly frontDecor: string;
  readonly bodyDecor: string;
  readonly mattress: boolean;
  readonly firmness: string | null;
  readonly addons: Readonly<Record<string, boolean>>;
}

const token = (value: string) => value.toUpperCase().replace(/[^A-Z0-9]+/g, "-");

export function bedSku(typeId: string, size: string, decorCategory: string): string | null {
  const model = BED_MODEL_SKU_TOKEN[typeId];
  return model ? `CB-BED-${model}-${token(size)}-${token(decorCategory)}` : null;
}

/** The SKU lines of one validated bed configuration (one bed, quantity 1 each). */
export function bedOrderItems(typeId: string, options: BedProductOptions, c: BedSelection): Result<readonly WooLineItem[]> {
  const sku = bedSku(typeId, c.size, c.decorCategory);
  if (!sku) return fail({ code: "catalog_unmapped_part", params: { part: typeId } });
  const front = findDecor(options, c.decorCategory, c.frontDecor);
  const body = findDecor(options, c.decorCategory, c.bodyDecor);
  const decor = (d: typeof front) => (d ? `${d.code} ${d.structure} ${d.name}`.replace(/\s+/g, " ").trim() : "");
  const items: WooLineItem[] = [{ kind: "sku", sku, quantity: 1, note: `front ${decor(front)} / body ${decor(body)}`, group: "bed" }];
  if (c.mattress) items.push({ kind: "sku", sku: `CB-MAT-VS-${token(c.size)}`, quantity: 1, ...(c.firmness ? { note: c.firmness } : {}), group: "mattress" });
  for (const addon of options.addons) {
    if (c.addons[addon.id]) items.push({ kind: "sku", sku: BED_ADDON_SKUS[addon.id], quantity: 1, group: `addon.${addon.id}` });
  }
  return ok(items);
}
