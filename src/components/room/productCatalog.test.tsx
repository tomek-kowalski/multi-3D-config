// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CatalogProduct } from "@/domain/commerce/catalog";
import { useLocaleStore } from "@/i18n";
import { useArrangementStore } from "@/store/useArrangementStore";
import { ProductCatalog } from "./ProductCatalog";

const product = (sku: string, over: Partial<CatalogProduct>): CatalogProduct => ({
  sku,
  productId: 1,
  name: sku,
  slug: sku.toLowerCase(),
  description: "",
  image: null,
  categories: [],
  templateId: "clickbed-o",
  category: "bed",
  defaults: null,
  stockStatus: "instock",
  ...over,
});

vi.mock("@/services/shop", async (original) => ({
  ...(await original<typeof import("@/services/shop")>()),
  fetchCatalogPage: vi.fn(async () => ({
    ok: true,
    value: {
      currency: "PLN",
      total: 3,
      page: 1,
      pageSize: 12,
      categories: [],
      products: [
        product("BED", { name: "Łóżko A", fromPriceMinor: 299900 }),
        product("ORDERED", { name: "Łóżko B", stockStatus: "onbackorder", fromPriceMinor: 459900 }),
        product("NO-PRICE", { name: "Szafka", templateId: "cabinet", category: "cabinet", fromPriceMinor: null }),
      ],
    },
  })),
}));

afterEach(cleanup);
const store = () => useArrangementStore.getState();
beforeEach(() => {
  useLocaleStore.setState({ locale: "pl" });
  store().reset();
  store().replaceArrangement({ ...store().arrangement, modules: [] });
});

const itemOf = (name: string) => screen.getByText(name).closest("li")!;

describe("product listing", () => {
  it("shows each product's lowest price and the neutral availability label", async () => {
    render(<ProductCatalog />);
    await screen.findByText("Łóżko A");
    const bed = itemOf("Łóżko A").textContent ?? "";
    expect(bed).toMatch(/od 2\s?999,00\s?zł/);
    expect(bed).toContain("Dostępne");
    expect(bed).not.toContain("Dostępny");
    const desk = itemOf("Łóżko B").textContent ?? "";
    expect(desk).toContain("Dostępne na zamówienie");
    expect(desk).toMatch(/od 4\s?599,00\s?zł/);
  });

  it("a product without a computed price shows no price at all", async () => {
    render(<ProductCatalog />);
    await screen.findByText("Szafka");
    expect(itemOf("Szafka").textContent).not.toMatch(/od |zł/);
  });

  it("highlights products already placed in the room, with how many, and follows the room", async () => {
    store().addModule("clickbed-o", { productSku: "BED" });
    store().addModule("clickbed-o", { productSku: "BED" });
    store().addModule("cabinet", { productSku: "NO-PRICE" });
    render(<ProductCatalog />);
    await screen.findByText("Łóżko A");
    expect(itemOf("Łóżko A").dataset.inRoom).toBe("true");
    expect(itemOf("Łóżko A").textContent).toContain("W pomieszczeniu: 2");
    expect(itemOf("Szafka").textContent).toContain("W pomieszczeniu: 1");
    expect(itemOf("Łóżko B").dataset.inRoom).toBeUndefined();
    expect(itemOf("Łóżko B").textContent).not.toContain("W pomieszczeniu");

    // Removing the cabinet from the room removes its highlight.
    const cabinet = store().arrangement.modules.find((m) => m.productSku === "NO-PRICE")!;
    act(() => void store().removeModule(cabinet.id));
    expect(itemOf("Szafka").dataset.inRoom).toBeUndefined();
    expect(itemOf("Szafka").textContent).not.toContain("W pomieszczeniu");
  });
});
