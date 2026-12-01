import type { FurnitureTypeDefinition } from "../modules/types";
import { fail, ok, type Issue, type Result } from "../shared/issues";
import { computeBedVolumes, BED_STATES, type BedVolumes } from "./bedGeometry";
import { bedOrderItems } from "./bedSkus";
import { BED_PRODUCTS, findDecor, getBedModel, getBedOptions, offersMattress, type BedAddon, type BedProductOptions } from "./catalog";
import { BED_SPECS, displaySpec } from "./specs";

/**
 * Configuration of one ClickBed instance. Every field corresponds to a field of the shop's product
 * form; nothing here exists that the shop does not offer for this product.
 */
export interface BedConfiguration {
  /** Size key, e.g. "140x200". */
  readonly size: string;
  /** Decor category id (Standard, Color, …); front and body decors come from the same category, as in the shop. */
  readonly decorCategory: string;
  readonly frontDecor: string;
  readonly bodyDecor: string;
  /** Velora Silver mattress. */
  readonly mattress: boolean;
  /** Mattress firmness label (H3/H4); required with the mattress, absent without it. */
  readonly firmness: string | null;
  /** Yes/no add-ons the product offers (shelf, LED, electric opening, extra lock — per product). */
  readonly addons: Readonly<Record<string, boolean>>;
}

export const BED_CONFIGURATION_VERSION = 1;

const DEFAULT_SIZE = "140x200";
const DEFAULT_CATEGORY = "standard";
const DEFAULT_DECOR = "8685-SM";

function defaultConfiguration(options: BedProductOptions): BedConfiguration {
  const size = options.sizes.some((s) => s.key === DEFAULT_SIZE) ? DEFAULT_SIZE : options.sizes[0].key;
  const category = options.categories.find((c) => c.id === DEFAULT_CATEGORY) ?? options.categories[0];
  const decor = category.decors.find((d) => d.id === DEFAULT_DECOR) ?? category.decors[0];
  return {
    size,
    decorCategory: category.id,
    frontDecor: decor.id,
    bodyDecor: decor.id,
    mattress: false,
    firmness: null,
    addons: Object.fromEntries(options.addons.map((a) => [a.id, false])),
  };
}

export function validateBed(options: BedProductOptions, c: BedConfiguration): Issue[] {
  const issues: Issue[] = [];
  if (!options.sizes.some((s) => s.key === c.size)) issues.push({ code: "bed.unknown_size", path: "size", params: { value: c.size } });
  const category = options.categories.find((cat) => cat.id === c.decorCategory);
  if (!category) {
    issues.push({ code: "bed.unknown_category", path: "decorCategory", params: { value: c.decorCategory } });
  } else {
    if (!findDecor(options, c.decorCategory, c.frontDecor))
      issues.push({ code: "bed.decor_not_in_category", path: "frontDecor", params: { value: c.frontDecor, category: category.label } });
    if (!findDecor(options, c.decorCategory, c.bodyDecor))
      issues.push({ code: "bed.decor_not_in_category", path: "bodyDecor", params: { value: c.bodyDecor, category: category.label } });
  }
  if (c.mattress && !offersMattress(options)) issues.push({ code: "bed.mattress_not_offered", path: "mattress" });
  else if (c.mattress && !options.firmness!.values.some((v) => v.label === c.firmness))
    issues.push({ code: "bed.firmness_required", path: "firmness" });
  if (!c.mattress && c.firmness !== null) issues.push({ code: "bed.firmness_without_mattress", path: "firmness" });
  const offered = new Set(options.addons.map((a) => a.id));
  for (const [id, value] of Object.entries(c.addons)) {
    if (!offered.has(id as BedAddon["id"])) issues.push({ code: "bed.addon_not_offered", path: `addons.${id}`, params: { addon: id } });
    else if (typeof value !== "boolean") issues.push({ code: "bed.invalid_addon_value", path: `addons.${id}` });
  }
  for (const addon of options.addons) {
    if (!(addon.id in c.addons)) issues.push({ code: "bed.addon_missing", path: `addons.${addon.id}`, params: { addon: addon.id } });
  }
  return issues;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseBed(options: BedProductOptions, data: unknown): Result<BedConfiguration> {
  if (!isRecord(data) || data.schemaVersion !== BED_CONFIGURATION_VERSION || !isRecord(data.bed)) {
    return fail({ code: "bed.invalid_document" });
  }
  const b = data.bed;
  const strings = ["size", "decorCategory", "frontDecor", "bodyDecor"] as const;
  for (const key of strings) if (typeof b[key] !== "string") return fail({ code: "bed.invalid_document", path: key });
  if (typeof b.mattress !== "boolean") return fail({ code: "bed.invalid_document", path: "mattress" });
  if (!(b.firmness === null || typeof b.firmness === "string")) return fail({ code: "bed.invalid_document", path: "firmness" });
  if (!isRecord(b.addons)) return fail({ code: "bed.invalid_document", path: "addons" });
  const configuration: BedConfiguration = {
    size: b.size as string,
    decorCategory: b.decorCategory as string,
    frontDecor: b.frontDecor as string,
    bodyDecor: b.bodyDecor as string,
    mattress: b.mattress,
    firmness: b.firmness as string | null,
    addons: { ...(b.addons as Record<string, boolean>) },
  };
  const issues = validateBed(options, configuration);
  return issues.length > 0 ? fail(...issues) : ok(configuration);
}

export function createBedType(product: (typeof BED_PRODUCTS)[number]): FurnitureTypeDefinition<BedConfiguration> {
  const options = getBedOptions(product.productId);
  const volumeCache = new Map<string, BedVolumes>();
  const volumes = (c: BedConfiguration): BedVolumes => {
    let v = volumeCache.get(c.size);
    if (!v) {
      const spec = BED_SPECS[product.typeId][c.size];
      if (!spec) throw new Error(`No dimensions for ${product.typeId} ${c.size}`);
      v = computeBedVolumes(spec, getBedModel(product.typeId, c.size), product.hasDesk);
      volumeCache.set(c.size, v);
    }
    return v;
  };

  return {
    id: product.typeId,
    geometrySource: "imported",
    category: "bed",
    ...(product.wallMountingSource ? { wallMounting: { face: "back" as const, source: product.wallMountingSource } } : {}),
    nameKey: product.nameKey,
    // "From" price: the bed alone in every size and decor group; the mattress and add-ons are extras.
    priceCandidates: (base) =>
      options.sizes.flatMap((size) =>
        options.categories.map((category) => ({
          ...base,
          size: size.key,
          decorCategory: category.id,
          frontDecor: category.decors[0].id,
          bodyDecor: category.decors[0].id,
          mattress: false,
          firmness: null,
          addons: Object.fromEntries(options.addons.map((a) => [a.id, false])),
        })),
      ),
    createDefault: () => defaultConfiguration(options),
    footprint: (c) => volumes(c).footprint,
    states: () => BED_STATES,
    collisionBoxes: (c, state) => volumes(c).states[state === "unfolded" ? "unfolded" : "folded"],
    operationEnvelope: (c) => volumes(c).envelope,
    validate: (c) => validateBed(options, c),
    serialize: (c) => ({ schemaVersion: BED_CONFIGURATION_VERSION, bed: { ...c, addons: { ...c.addons } } }),
    parse: (data) => parseBed(options, data),
    productReference: (c) => {
      const items = bedOrderItems(product.typeId, options, c);
      return { kind: "sku-bundle", skus: items.ok ? items.value.map((i) => i.sku) : [] };
    },
    orderItems: (c) => {
      const issues = validateBed(options, c);
      if (issues.length > 0) return fail(...issues);
      return bedOrderItems(product.typeId, options, c);
    },
    confirmations: () => [{ id: "terms", label: options.termsLabel }],
    summary: (c) => {
      const spec = BED_SPECS[product.typeId][c.size];
      const front = findDecor(options, c.decorCategory, c.frontDecor);
      const body = findDecor(options, c.decorCategory, c.bodyDecor);
      const category = options.categories.find((cat) => cat.id === c.decorCategory);
      const rows = [
        { labelKey: "summary.size", value: options.sizes.find((s) => s.key === c.size)?.label ?? c.size },
        { labelKey: "summary.dimensions", value: `${displaySpec(spec?.W)} × ${displaySpec(spec?.H)} × ${displaySpec(spec?.D)} mm` },
        { labelKey: "summary.decorCategory", value: category?.label ?? c.decorCategory },
        { labelKey: "summary.frontDecor", value: front ? `${front.code} ${front.structure} ${front.name}`.replace(/\s+/g, " ") : c.frontDecor },
        { labelKey: "summary.bodyDecor", value: body ? `${body.code} ${body.structure} ${body.name}`.replace(/\s+/g, " ") : c.bodyDecor },
        { labelKey: "summary.mattress", value: c.mattress ? `Velora Silver ${c.firmness ?? ""}`.trim() : "—" },
      ];
      for (const addon of options.addons) rows.push({ labelKey: `addon.${addon.id}`, value: c.addons[addon.id] ? "✓" : "—" });
      return rows;
    },
    commercialFacts: (c) => {
      const front = findDecor(options, c.decorCategory, c.frontDecor);
      const body = findDecor(options, c.decorCategory, c.bodyDecor);
      const category = options.categories.find((cat) => cat.id === c.decorCategory);
      const decorText = (d: typeof front) => (d ? `${d.code} ${d.structure} ${d.name}`.replace(/\s+/g, " ").trim() : null);
      // The shop's global attributes of the bed product (docs/import/woocommerce-clickbed-products-import.csv);
      // pa_model is the WooCommerce product name, resolved by the server from the catalog.
      const attributes: Record<string, string | null> = {
        "pa_rozmiar-materaca-cm": options.sizes.find((s) => s.key === c.size)?.label ?? null,
        "pa_grupa-dekoru": category?.label ?? null,
        "pa_kolor-frontu": decorText(front),
        "pa_kolor-obudowy": decorText(body),
      };
      if (c.mattress) attributes.pa_twardosc = c.firmness;
      const decor = (slot: string, id: string, d: typeof front) => ({ slot, id, name: d?.name ?? null, code: d?.code ?? null });
      const components: { kind: string; count: number; detail?: string }[] = [];
      if (c.mattress) components.push({ kind: "mattress", count: 1, detail: `Velora Silver, ${c.size}${c.firmness ? `, ${c.firmness}` : ""}` });
      for (const addon of options.addons) if (c.addons[addon.id]) components.push({ kind: `add-on ${addon.id}`, count: 1, detail: addon.label });
      return {
        attributes,
        materials: [decor("front", c.frontDecor, front), decor("body", c.bodyDecor, body)],
        hardware: [],
        components,
      };
    },
  };
}

export const BED_TYPES = BED_PRODUCTS.map(createBedType);
