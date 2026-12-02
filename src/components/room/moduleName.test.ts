import { describe, expect, it } from "vitest";
import type { ArrangementEvaluation } from "@/domain/commerce/availability";
import type { CatalogProduct } from "@/domain/commerce/catalog";
import type { Translate } from "@/i18n";
import { moduleDisplayName } from "./moduleName";

const t = ((key: string) => (key === "furniture.clickbedOClassico" ? "ClickBed O Classico" : key)) as Translate;
const module_ = { id: "module-4", typeId: "clickbed-o-classico", productSku: "CB-O-CLASSICO" };
const evaluation = (productName?: string) =>
  ({ modules: [{ moduleId: "module-4", ...(productName ? { productName } : {}) }] }) as unknown as ArrangementEvaluation;
const catalog = (name: string) => new Map([["CB-O-CLASSICO", { sku: "CB-O-CLASSICO", name } as CatalogProduct]]);

describe("moduleDisplayName: the WooCommerce product name, never a hardcoded one", () => {
  it("uses the name from the server's pricing answer first", () => {
    expect(moduleDisplayName(t, module_, evaluation("ClickBed O Classico Zima 2026"), catalog("Stara nazwa"))).toBe("ClickBed O Classico Zima 2026");
  });

  it("uses the shop catalog name when the pricing answer has none yet", () => {
    expect(moduleDisplayName(t, module_, evaluation(), catalog("ClickBed O Classico Lato"))).toBe("ClickBed O Classico Lato");
    expect(moduleDisplayName(t, module_, null, catalog("ClickBed O Classico Lato"))).toBe("ClickBed O Classico Lato");
  });

  it("falls back to the template name only without any shop name", () => {
    expect(moduleDisplayName(t, module_, null, new Map())).toBe("ClickBed O Classico");
    expect(moduleDisplayName(t, { ...module_, productSku: undefined }, null, catalog("X"))).toBe("ClickBed O Classico");
  });
});
