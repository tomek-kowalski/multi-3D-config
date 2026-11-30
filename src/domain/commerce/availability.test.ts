import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { addModule, updateModuleConfiguration } from "../arrangement/operations";
import type { Arrangement } from "../arrangement/types";
import { BED_PRODUCTS, getBedOptions } from "../beds/catalog";
import { bedSku, BED_ADDON_SKUS } from "../beds/bedSkus";
import type { BedConfiguration } from "../beds/bedType";
import { DEFAULT_ROOM } from "../room/defaults";
import { exportArrangementJson, importArrangementJson } from "../serialization/arrangementJson";
import type { Result } from "../shared/issues";
import { applyProductStock, evaluateOrder, parseMoney, type ShopProduct } from "./availability";
import { pageCatalog, type CatalogProduct } from "./catalog";
import { buildOrder } from "./order";

const unwrap = <T,>(r: Result<T>): T => {
  if (!r.ok) throw new Error(JSON.stringify(r.issues));
  return r.value;
};

type ProductOverrides = Partial<Omit<ShopProduct, "stock">> & { stock?: Partial<ShopProduct["stock"]> };

function product(sku: string, overrides: ProductOverrides = {}): ShopProduct {
  const id = overrides.id ?? Math.abs([...sku].reduce((h, c) => (h * 31 + c.charCodeAt(0)) | 0, 7));
  return {
    sku,
    id,
    parentId: null,
    type: "simple",
    status: "publish",
    name: sku,
    price: "100",
    regularPrice: "100",
    purchasable: true,
    ...overrides,
    stock: { ownerId: id, managed: false, quantity: null, status: "instock", backorders: "no", ...overrides.stock },
  };
}

function twoCabinets(): Arrangement {
  let a: Arrangement = { room: { ...DEFAULT_ROOM, width: 6000 }, modules: [] };
  a = unwrap(addModule(a, "cabinet")).arrangement;
  a = unwrap(addModule(a, "cabinet")).arrangement;
  return a;
}

function catalogFor(order: ReturnType<typeof buildOrder>, adjust: (sku: string) => ProductOverrides | null = () => ({})) {
  const map = new Map<string, ShopProduct>();
  for (const m of unwrap(order).modules)
    for (const i of m.items) {
      const o = adjust(i.sku);
      if (o) map.set(i.sku, product(i.sku, o));
    }
  return map;
}

const at = { currency: "PLN", checkedAt: new Date("2026-11-29T10:00:00Z") };

describe("money", () => {
  it("parses WooCommerce decimal strings exactly into minor units", () => {
    expect(parseMoney("6240")).toBe(624000);
    expect(parseMoney("0.1")).toBe(10);
    expect(parseMoney("19.99")).toBe(1999);
    expect(parseMoney("1 234,50")).toBe(123450);
    expect(parseMoney("12.500")).toBe(1250);
  });
  it("never turns an empty or ambiguous price into a number", () => {
    for (const v of [null, undefined, "", "abc", "-5", "1.005", "1e3"]) expect(parseMoney(v as string | null)).toBeNull();
  });
});

describe("arrangement evaluation", () => {
  it("prices every line in gross minor units, per module and in total", () => {
    const order = buildOrder(twoCabinets());
    const e = evaluateOrder(unwrap(order), catalogFor(order), at);
    expect(e.decision).toBe("cart");
    const lines = unwrap(order).modules[0].items;
    const units = lines.reduce((s, l) => s + l.quantity, 0);
    expect(e.modules[0].totalMinor).toBe(units * 10000);
    expect(e.totalMinor).toBe(2 * units * 10000);
  });

  it("aggregates the demand of the whole arrangement per stock owner (2 cabinets need more than one)", () => {
    const order = buildOrder(twoCabinets());
    const side = unwrap(order).modules[0].items.find((i) => i.sku.startsWith("KC-SIDE-"))!;
    expect(side.quantity).toBe(2);
    // 3 in stock: enough for one cabinet (2), not for both (4).
    const e = evaluateOrder(unwrap(order), catalogFor(order, (sku) => (sku === side.sku ? { stock: { managed: true, quantity: 3 } } : {})), at);
    const line = e.modules[0].lines.find((l) => l.sku === side.sku)!;
    expect(line).toMatchObject({ availability: "insufficient", issue: "insufficient_stock", stockQuantity: 3, requiredTotal: 4 });
    expect(e.modules[1].availability).toBe("insufficient");
    expect(e.decision).toBe("sales");
    // The configuration itself stays valid and fully priced.
    expect(e.totalMinor).not.toBeNull();
  });

  it("counts variations sharing parent-managed stock together", () => {
    const order = buildOrder(twoCabinets());
    const items = unwrap(order).modules[0].items;
    const side = items.find((i) => i.sku.startsWith("KC-SIDE-"))!;
    const top = items.find((i) => i.sku.startsWith("KC-TOP-BOTTOM-"))!;
    const shared = { ownerId: 999, managed: true, quantity: 7 };
    const e = evaluateOrder(unwrap(order), catalogFor(order, (sku) => (sku === side.sku || sku === top.sku ? { stock: shared } : {})), at);
    // 2 cabinets × (2 sides + 2 top/bottom) = 8 > 7.
    expect(e.modules[0].lines.find((l) => l.sku === side.sku)).toMatchObject({ availability: "insufficient", requiredTotal: 8 });
  });

  it("follows backorder rules and does not treat disabled stock management as out of stock", () => {
    const order = buildOrder(twoCabinets());
    const side = unwrap(order).modules[0].items.find((i) => i.sku.startsWith("KC-SIDE-"))!;
    const backorder = evaluateOrder(unwrap(order), catalogFor(order, (sku) => (sku === side.sku ? { stock: { managed: true, quantity: 1, backorders: "notify" } } : {})), at);
    expect(backorder.modules[0].lines.find((l) => l.sku === side.sku)).toMatchObject({ availability: "backorder", backordersAllowed: true });
    expect(backorder.decision).toBe("cart");
    const unmanaged = evaluateOrder(unwrap(order), catalogFor(order, () => ({ stock: { managed: false, quantity: null, status: "instock" } })), at);
    expect(unmanaged.decision).toBe("cart");
    const outOfStock = evaluateOrder(unwrap(order), catalogFor(order, (sku) => (sku === side.sku ? { stock: { status: "outofstock" } } : {})), at);
    expect(outOfStock.modules[0].lines.find((l) => l.sku === side.sku)).toMatchObject({ availability: "unavailable", issue: "out_of_stock" });
    const zeroManaged = evaluateOrder(unwrap(order), catalogFor(order, (sku) => (sku === side.sku ? { stock: { managed: true, quantity: 0 } } : {})), at);
    expect(zeroManaged.modules[0].lines.find((l) => l.sku === side.sku)).toMatchObject({ availability: "unavailable", issue: "out_of_stock" });
  });

  it("reports missing SKUs, missing prices and unpublished products without a zero price", () => {
    const order = buildOrder(twoCabinets());
    const [first, second, third] = [...new Set(unwrap(order).modules[0].items.map((i) => i.sku))];
    const e = evaluateOrder(
      unwrap(order),
      catalogFor(order, (sku) => (sku === first ? null : sku === second ? { price: null } : sku === third ? { status: "private" } : {})),
      at,
    );
    const line = (sku: string) => e.modules[0].lines.find((l) => l.sku === sku)!;
    expect(line(first)).toMatchObject({ availability: "unavailable", issue: "not_found", unitMinor: null });
    expect(line(second)).toMatchObject({ availability: "unavailable", issue: "no_price", unitMinor: null });
    expect(line(third)).toMatchObject({ availability: "unavailable", issue: "not_for_sale" });
    expect(e.modules[0].totalMinor).toBeNull();
    expect(e.totalMinor).toBeNull();
    expect(e.decision).toBe("sales");
    expect(e.issues.map((i) => i.code)).toEqual(expect.arrayContaining(["shop_sku_not_found", "shop_price_missing"]));
  });

  it("never treats a failed lookup as available", () => {
    const order = buildOrder(twoCabinets());
    const e = evaluateOrder(unwrap(order), null, at);
    expect(e.decision).toBe("unknown");
    expect(e.modules.every((m) => m.availability === "unknown")).toBe(true);
    expect(e.totalMinor).toBeNull();
  });

  it("treats an out-of-stock main product as unavailable furniture (sales), keeping its prices", () => {
    let a: Arrangement = { room: { ...DEFAULT_ROOM, width: 6000 }, modules: [] };
    a = unwrap(addModule(a, "cabinet", undefined, "CFG-A")).arrangement;
    a = unwrap(addModule(a, "cabinet", undefined, "CFG-B")).arrangement;
    const order = buildOrder(a);
    const base = evaluateOrder(unwrap(order), catalogFor(order), at);
    const e = applyProductStock(base, (sku) => (sku === "CFG-A" ? "outofstock" : sku === "CFG-B" ? "onbackorder" : undefined));
    expect(e.modules.map((m) => [m.productStock, m.availability])).toEqual([
      ["outofstock", "unavailable"],
      ["onbackorder", "backorder"],
    ]);
    expect(e.decision).toBe("sales");
    expect(e.totalMinor).toBe(base.totalMinor);
    expect(applyProductStock(base, () => "instock").decision).toBe("cart");
  });

  it("keeps module identities apart even when they use the same SKUs", () => {
    const order = buildOrder(twoCabinets());
    const e = evaluateOrder(unwrap(order), catalogFor(order), at);
    expect(e.modules.map((m) => m.moduleId)).toEqual(["module-1", "module-2"]);
  });
});

describe("ClickBed SKU mapping against the validated import", () => {
  const csv = readFileSync(join(__dirname, "../../../../docs/import/woocommerce-clickbed-products-import.csv"), "utf-8");
  const header = csv.split(/\r?\n/)[0].replace(/^﻿/, "").split(",");
  const skuIndex = header.findIndex((h) => h.replace(/"/g, "") === "SKU");
  const imported = new Set(
    csv
      .split(/\r?\n/)
      .slice(1)
      .map((line) => line.split(",")[skuIndex]?.replace(/"/g, ""))
      .filter(Boolean),
  );

  it("maps every model, size and decor group, mattress and add-on to an imported SKU", () => {
    expect(imported.size).toBe(76);
    for (const p of BED_PRODUCTS) {
      const options = getBedOptions(p.productId);
      for (const size of options.sizes) {
        for (const category of options.categories) expect(imported.has(bedSku(p.typeId, size.key, category.id)!)).toBe(true);
        expect(imported.has(`CB-MAT-VS-${size.key.toUpperCase()}`)).toBe(true);
      }
      for (const addon of options.addons) expect(imported.has(BED_ADDON_SKUS[addon.id])).toBe(true);
    }
  });

  it("orders a bed with options as separate SKU lines", () => {
    let a: Arrangement = { room: DEFAULT_ROOM, modules: [] };
    a = unwrap(addModule(a, "clickbed-o-classico", undefined, "CFG-CLICKBED-O-CLASSICO")).arrangement;
    const c = a.modules[0].configuration as BedConfiguration;
    a = unwrap(updateModuleConfiguration(a, "module-1", { ...c, size: "180x200", decorCategory: "contempo", frontDecor: getBedOptions(10759).categories.find((x) => x.id === "contempo")!.decors[0].id, bodyDecor: getBedOptions(10759).categories.find((x) => x.id === "contempo")!.decors[0].id, mattress: true, firmness: "H3", addons: { electricOpening: true, led: true, extraLock: true } })).arrangement;
    const m = unwrap(buildOrder(a)).modules[0];
    expect(m.productSku).toBe("CFG-CLICKBED-O-CLASSICO");
    expect(m.items.map((i) => i.sku)).toEqual(["CB-BED-O-CLASSICO-180X200-CONTEMPO", "CB-MAT-VS-180X200", "CB-OPEN-REMOTE", "CB-LIGHT-LED", "CB-LOCK-KEY"]);
  });
});

describe("product identity", () => {
  it("survives saving, loading and duplication", () => {
    let a: Arrangement = { room: DEFAULT_ROOM, modules: [] };
    a = unwrap(addModule(a, "clickbed-o", undefined, "CFG-CLICKBED-O")).arrangement;
    const reloaded = unwrap(importArrangementJson(exportArrangementJson(a)));
    expect(reloaded.modules[0].productSku).toBe("CFG-CLICKBED-O");
    expect(unwrap(buildOrder(reloaded)).modules[0].productSku).toBe("CFG-CLICKBED-O");
  });

  it("rejects an unsafe product SKU in a document", () => {
    const a = unwrap(addModule({ room: DEFAULT_ROOM, modules: [] }, "cabinet")).arrangement;
    const doc = JSON.parse(exportArrangementJson(a));
    doc.modules[0].productSku = "<script>";
    expect(importArrangementJson(JSON.stringify(doc)).ok).toBe(false);
  });

  it("keeps documents without a product SKU unchanged", () => {
    const a = unwrap(addModule({ room: DEFAULT_ROOM, modules: [] }, "cabinet")).arrangement;
    expect(exportArrangementJson(a)).not.toContain("productSku");
  });
});

describe("catalog paging", () => {
  const p = (sku: string, name: string, cat: string): CatalogProduct => ({
    sku,
    productId: 1,
    name,
    slug: sku.toLowerCase(),
    description: "",
    image: null,
    categories: [{ slug: cat, name: cat }],
    templateId: "cabinet",
    category: "cabinet",
    defaults: null,
    stockStatus: "instock",
  });
  const products = Array.from({ length: 130 }, (_, i) => p(`P-${i}`, i % 3 === 0 ? `Łóżko ${i}` : `Szafa ${i}`, i % 3 === 0 ? "lozka" : "szafy"));

  it("filters by category and search, and pages the result", () => {
    const beds = pageCatalog(products, { category: "lozka", pageSize: 10 });
    expect(beds.total).toBe(44);
    expect(beds.products).toHaveLength(10);
    expect(beds.categories.map((c) => [c.slug, c.count])).toEqual([
      ["lozka", 44],
      ["szafy", 86],
    ]);
    expect(pageCatalog(products, { search: "łóżko 12" }).products.map((x) => x.sku)).toContain("P-12");
    expect(pageCatalog(products, { page: 14, pageSize: 10 }).products).toHaveLength(0);
  });
});

describe("element prices (line groups)", () => {
  // Groups the configurator shows next to a control (ItemPrice / ItemPriceRow).
  const SHOWN = new Set([
    "carcass", "shelves", "dividers", "backPanel", "plinth", "doors", "drawers", "handles",
    "material.body", "material.interior", "material.backPanel", "material.plinth", "material.doorFront", "material.drawerFront",
    "bed", "mattress", "addon.shelf", "addon.led", "addon.electricOpening", "addon.extraLock",
  ]);

  function fullArrangement(): Arrangement {
    const room = { ...DEFAULT_ROOM, width: 9000, depth: 7000 };
    let a: Arrangement = { room, modules: [] };
    for (const t of ["cabinet", "clickbed-o", "clickbed-o-classico", "clickbed-o-desk"]) a = unwrap(addModule(a, t)).arrangement;
    const cabinet = a.modules[0].configuration as import("../furniture/types").CabinetConfiguration;
    a = unwrap(updateModuleConfiguration(a, "module-1", { ...cabinet, backPanel: { ...cabinet.backPanel, enabled: true }, plinth: { ...cabinet.plinth, enabled: true } })).arrangement;
    for (const id of ["module-2", "module-3", "module-4"]) {
      const m = a.modules.find((x) => x.id === id)!;
      const c = m.configuration as BedConfiguration;
      const addons = Object.fromEntries(Object.keys(c.addons).map((k) => [k, true]));
      a = unwrap(updateModuleConfiguration(a, id, { ...c, mattress: true, firmness: "H3", addons })).arrangement;
    }
    return a;
  }

  it("gives every order line exactly one group that the configurator shows", () => {
    for (const m of unwrap(buildOrder(fullArrangement())).modules)
      for (const item of m.items) {
        expect(item.group, `${m.typeId} ${item.sku}`).toBeTruthy();
        expect(SHOWN.has(item.group!), `${m.typeId}: group ${item.group}`).toBe(true);
      }
  });

  it("element prices add up to the module price without double counting", () => {
    const order = buildOrder(fullArrangement());
    const e = evaluateOrder(unwrap(order), catalogFor(order, (sku) => ({ price: String(7 + (sku.length % 13)) })), at);
    for (const m of e.modules) {
      const byGroup = new Map<string, number>();
      for (const l of m.lines) byGroup.set(l.group!, (byGroup.get(l.group!) ?? 0) + l.totalMinor!);
      expect([...byGroup.values()].reduce((s, v) => s + v, 0)).toBe(m.totalMinor);
      expect(m.lines.every((l) => l.group)).toBe(true);
    }
  });
});
