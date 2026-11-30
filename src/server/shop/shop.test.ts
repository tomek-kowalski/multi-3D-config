import { createHmac } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { addModule } from "@/domain/arrangement/operations";
import { evaluateOrder } from "@/domain/commerce/availability";
import { buildOrder } from "@/domain/commerce/order";
import { DEFAULT_ROOM } from "@/domain/room/defaults";
import { buildCartForm, CART_SIGNATURE_VERSION, requiredConfirmations } from "./cartTransfer";
import { toCatalogEntry } from "./catalog";
import { graphqlEndpoint, normalizeBaseUrl, readShopConfig } from "./config";
import { resolveSkus } from "./skus";
import { buildQuote } from "@/domain/commerce/quote";
import { enquiryText, parseContact, quoteInquiryText } from "./enquiry";
import { readFileSync } from "node:fs";
import { join } from "node:path";

describe("shop configuration", () => {
  it("supports domain roots and subdirectories, http locally and https online", () => {
    expect(normalizeBaseUrl("http://localhost/woonext/")).toBe("http://localhost/woonext");
    expect(normalizeBaseUrl(" https://wordpress-f8754.wasmer.app/ ")).toBe("https://wordpress-f8754.wasmer.app");
    expect(normalizeBaseUrl("ftp://x")).toBeNull();
    expect(normalizeBaseUrl("https://user:pw@shop.example")).toBeNull();
    expect(graphqlEndpoint("http://localhost/woonext", "/graphql")).toBe("http://localhost/woonext/graphql");
    expect(graphqlEndpoint("https://shop.example", undefined)).toBe("https://shop.example/?graphql");
    expect(graphqlEndpoint("https://shop.example", "?graphql")).toBe("https://shop.example/?graphql");
    expect(graphqlEndpoint("https://shop.example", "https://api.example/graphql")).toBe("https://api.example/graphql");
  });

  it("keeps credentials server-side as an Authorization header only", () => {
    const config = readShopConfig({ WOOCOMMERCE_URL: "http://localhost/woonext", WOOCOMMERCE_API_USERNAME: "api", WOOCOMMERCE_API_PASSWORD: "abcd efgh ijkl" });
    expect(config?.auth).toBe(`Basic ${Buffer.from("api:abcdefghijkl").toString("base64")}`);
    expect(config?.publicUrl).toBe("http://localhost/woonext");
    expect(readShopConfig({ WOOCOMMERCE_URL: "http://localhost/woonext" })?.auth).toBeNull();
    expect(readShopConfig({})).toBeNull();
    expect(readShopConfig({ MULTI3D_WP_URL: "https://shop.example", WOOCOMMERCE_PUBLIC_URL: "https://www.shop.example" })?.publicUrl).toBe("https://www.shop.example");
  });
});

describe("catalog discovery", () => {
  const node = (meta: Record<string, string>, overrides: Record<string, unknown> = {}) => ({
    databaseId: 501,
    sku: "CFG-CLICKBED-O",
    name: "ClickBed O",
    slug: "clickbed-o",
    status: "publish",
    shortDescription: "<p>Łóżko w szafie</p>",
    stockStatus: "OUT_OF_STOCK",
    image: { sourceUrl: "http://localhost/woonext/img.jpg", altText: "" },
    productCategories: { nodes: [{ slug: "lozka-w-szafie", name: "Łóżka w szafie" }] },
    metaData: Object.entries(meta).map(([key, value]) => ({ key, value })),
    ...overrides,
  });

  it("offers products with a registered template, out-of-stock ones included", () => {
    const entry = toCatalogEntry(node({ configurator_template: "clickbed-o" }));
    expect(entry).toMatchObject({ sku: "CFG-CLICKBED-O", templateId: "clickbed-o", category: "bed", stockStatus: "outofstock", description: "Łóżko w szafie", defaults: null });
  });

  it("ignores products without a template and reports unknown templates or invalid defaults", () => {
    expect(toCatalogEntry(node({}))).toBeNull();
    expect(toCatalogEntry(node({ configurator_template: "sofa" }))).toMatchObject({ code: "unknown_template", templateId: "sofa" });
    expect(toCatalogEntry(node({ configurator_template: "clickbed-o", configurator_defaults: "{not json" }))).toMatchObject({ code: "invalid_defaults" });
    expect(toCatalogEntry(node({ configurator_template: "clickbed-o", configurator_defaults: '{"bed":{"size":"200x200"}}' }))).toMatchObject({ code: "invalid_defaults" });
    expect(toCatalogEntry(node({ configurator_template: "clickbed-o" }, { sku: "" }))).toMatchObject({ code: "invalid_sku" });
  });

  it("applies product-specific defaults on top of the shared template", () => {
    const entry = toCatalogEntry(node({ configurator_template: "clickbed-o", configurator_defaults: '{"bed":{"size":"160x200"}}' }));
    expect(entry).toMatchObject({ defaults: { bed: { size: "160x200", decorCategory: "standard" } } });
  });
});

describe("SKU resolution", () => {
  const config = readShopConfig({ WOOCOMMERCE_URL: "http://shop.test", MULTI3D_PRICE_TTL_SECONDS: "0" })!;

  it("resolves products and variations in batched requests, with parent-managed stock and zero quantities", async () => {
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const { query, variables } = JSON.parse(String(init.body)) as { query: string; variables: Record<string, string> };
      const data: Record<string, unknown> = {};
      if (query.includes("product(id:")) {
        for (const [k, sku] of Object.entries(variables)) {
          const i = k.slice(1);
          data[`p${i}`] =
            sku === "SIMPLE-1"
              ? { __typename: "SimpleProduct", databaseId: 10, sku, name: "Simple", type: "SIMPLE", status: "publish", purchasable: true, price: "12.50", regularPrice: "15", manageStock: "TRUE", stockQuantity: null, stockStatus: "OUT_OF_STOCK", backorders: "NO" }
              : null;
        }
      } else {
        for (const [k, sku] of Object.entries(variables)) {
          data[`v${k.slice(1)}`] = {
            nodes:
              sku === "VAR-1"
                ? [
                    { __typename: "SimpleProductVariation", databaseId: 21, sku: "VAR-1-LONGER", status: "publish" },
                    { __typename: "SimpleProductVariation", databaseId: 20, sku, name: "Var", status: "publish", purchasable: true, price: "5", regularPrice: "5", manageStock: "PARENT", stockQuantity: 4, stockStatus: "IN_STOCK", backorders: "NO", parent: { node: { databaseId: 2, status: "publish", manageStock: "TRUE", stockQuantity: 9, stockStatus: "IN_STOCK", backorders: "NOTIFY" } } },
                  ]
                : [],
          };
        }
      }
      return Response.json({ data });
    });
    const result = await resolveSkus(config, ["SIMPLE-1", "VAR-1", "MISSING", "SIMPLE-1"], { fetcher });
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(result.get("SIMPLE-1")).toMatchObject({ price: "12.50", stock: { managed: true, quantity: 0, ownerId: 10 } });
    expect(result.get("VAR-1")).toMatchObject({ type: "variation", parentId: 2, stock: { ownerId: 2, managed: true, quantity: 9, backorders: "notify" } });
    expect(result.has("MISSING")).toBe(false);
  });

  it("reports an unreachable shop instead of guessing", async () => {
    const fetcher = vi.fn(async () => new Response("down", { status: 503 }));
    await expect(resolveSkus(config, ["X-1"], { fetcher, fresh: true })).rejects.toMatchObject({ reason: "http_503" });
  });
});

describe("signed cart hand-off", () => {
  it("signs the exact payload the plugin verifies, rebuilt from the arrangement", () => {
    let a = { room: DEFAULT_ROOM, modules: [] } as Parameters<typeof addModule>[0];
    const r = addModule(a, "clickbed-o", undefined, "CFG-CLICKBED-O");
    if (!r.ok) throw new Error();
    a = r.value.arrangement;
    const order = buildOrder(a);
    if (!order.ok) throw new Error();
    const evaluation = evaluateOrder(order.value, new Map(), { currency: "PLN", checkedAt: new Date() });
    const secret = "x".repeat(40);
    const form = buildCartForm({ secret, publicShopUrl: "http://localhost/woonext", arrangement: a, order: order.value, evaluation, acceptedConfirmations: requiredConfirmations(order.value) });
    expect(form.action).toBe("http://localhost/woonext/?multi3d-cart=1");
    const json = form.fields.multi3d_order;
    expect(form.fields.multi3d_signature).toBe(createHmac("sha256", secret).update(`${CART_SIGNATURE_VERSION}\n${json}`).digest("hex"));
    const payload = JSON.parse(json);
    expect(payload).toMatchObject({ format: "multi3d-order", schemaVersion: 2, acceptedConfirmations: ["module-1:terms"] });
    expect(payload.modules[0]).toMatchObject({ moduleId: "module-1", typeId: "clickbed-o", productSku: "CFG-CLICKBED-O", items: [{ sku: "CB-BED-O-140X200-STANDARD", quantity: 1 }] });
    expect(payload.expiresAt - payload.issuedAt).toBe(900);
    expect(JSON.stringify(payload)).not.toContain("price\":");
  });
});

describe("sales enquiry contact", () => {
  it("accepts a valid contact and rejects invalid or injected input", () => {
    expect(parseContact({ name: " Jan  Kowalski ", email: "jan@example.com", phone: "+48 600 000 000", message: "Proszę o kontakt" })).toMatchObject({ name: "Jan Kowalski" });
    expect(parseContact({ name: "J", email: "jan@example.com" })).toBeNull();
    expect(parseContact({ name: "Jan", email: "not-an-email" })).toBeNull();
    expect(parseContact({ name: "Jan", email: "jan@example.com", phone: "<script>" })).toBeNull();
  });
});

describe("sales enquiry text", () => {
  it("lists every module, product identity, components, prices and availability problems", () => {
    let a = { room: DEFAULT_ROOM, modules: [] } as Parameters<typeof addModule>[0];
    const r = addModule(a, "cabinet", undefined, "CFG-CABINET");
    if (!r.ok) throw new Error();
    a = r.value.arrangement;
    const order = buildOrder(a);
    if (!order.ok) throw new Error();
    const skus = order.value.modules[0].items.map((i) => i.sku);
    const products = new Map(
      skus.map((sku) => [sku, { sku, id: 1, parentId: null, type: "simple", status: "publish", name: sku, price: "10", regularPrice: "10", purchasable: true, stock: { ownerId: sku === skus[0] ? 7 : 8, managed: sku === skus[0], quantity: sku === skus[0] ? 1 : null, status: "instock" as const, backorders: "no" as const } }]),
    );
    const evaluation = evaluateOrder(order.value, products, { currency: "PLN", checkedAt: new Date("2026-11-29T10:00:00Z") });
    const text = enquiryText({
      contact: { name: "Jan Kowalski", email: "jan@example.com", phone: "", message: "" },
      order: order.value,
      evaluation,
      products: new Map([["CFG-CABINET", { name: "Szafka modułowa" } as never]]),
      configurationUrl: "https://cfg.example/c/x",
      quoteNumber: "{{quote}}",
    });
    expect(text).toContain("MEBEL 1: Szafka modułowa (moduł module-1)");
    expect(text).toContain("Produkt: CFG-CABINET · szablon: cabinet");
    expect(text).toContain("Wykończenie korpusu: Dąb naturalny");
    expect(text).toMatch(/NIEWYSTARCZAJĄCY STAN: potrzeba łącznie \d+, dostępne 1/);
    expect(text).toContain("Oferta: {{quote}}");
  });

  it("summarises a quotation for its inquiry record: options, products, quantities, prices, total", () => {
    const r = addModule({ room: DEFAULT_ROOM, modules: [] }, "cabinet");
    if (!r.ok) throw new Error();
    const order = buildOrder(r.value.arrangement);
    if (!order.ok) throw new Error();
    const bySku = new Map(order.value.modules[0].items.map((i) => [i.sku, { amount: 12.5, currency: "PLN", name: `Produkt ${i.sku}` }]));
    const quote = buildQuote(r.value.arrangement, { bySku }, { number: "OF-20261130-ABCDEF", createdAt: new Date("2026-11-30T10:00:00Z") });
    if (!quote.ok) throw new Error();
    const text = quoteInquiryText(quote.value);
    const first = quote.value.modules[0].lines[0];
    expect(text).toContain("Oferta OF-20261130-ABCDEF");
    expect(text).toContain("(moduł module-1)");
    expect(text).toContain("Wykończenie korpusu: Dąb naturalny");
    expect(text).toContain(`   - ${first.quantity} × ${first.reference} (Produkt ${first.reference})`);
    expect(text).toMatch(/SUMA \(brutto\): [\d\s]+,\d{2}\s?zł/);
    // Unpriced quotations say so instead of showing a total.
    const unpriced = buildQuote(r.value.arrangement, { bySku: new Map() }, { number: "OF-20261130-ABCDEF", createdAt: new Date() });
    if (!unpriced.ok) throw new Error();
    expect(quoteInquiryText(unpriced.value)).toContain("SUMA (brutto): niepełna");
  });

  it("does not use client-only modules on the server", () => {
    for (const file of ["enquiry.ts", "evaluate.ts", "catalog.ts", "skus.ts", "cartTransfer.ts", "route.ts"]) {
      expect(readFileSync(join(__dirname, file), "utf8")).not.toMatch(/from "@\/i18n"/);
    }
  });
});
