"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { SectionHeading } from "@/components/configurator/SectionHeading";
import type { CatalogPage, CatalogProduct } from "@/domain/commerce/catalog";
import { listFurnitureTypes } from "@/domain/modules/registry";
import type { Issue } from "@/domain/shared/issues";
import { useLocaleStore, useT } from "@/i18n";
import { fetchCatalogPage, formatMinor } from "@/services/shop";
import { useArrangementStore, type ActionResult } from "@/store/useArrangementStore";
import { productConfiguration, useShopCatalogStore } from "@/store/useShopCatalogStore";
import { buttonClass, IssueList } from "@/components/ui/fields";
import { typeName } from "./ArrangementPanel";

const PAGE_SIZE = 12;

type Load =
  | { kind: "loading" }
  | { kind: "ready"; page: CatalogPage & { currency: string }; products: readonly CatalogProduct[] }
  | { kind: "error"; code: string }
  | { kind: "no-shop" };

/**
 * The furniture picker: the configurable products of the WooCommerce catalog (categories, search,
 * thumbnails, availability, progressive loading). Out-of-stock products stay visible and configurable:
 * availability decides only between cart and sales enquiry at the end. Without a configured shop
 * (development) the registered configuration templates are offered instead.
 */
export function ProductCatalog() {
  const t = useT();
  const add = useArrangementStore((s) => s.addModule);
  const setMenu = useArrangementStore((s) => s.setActiveMenu);
  const remember = useShopCatalogStore((s) => s.remember);
  const setMode = useShopCatalogStore((s) => s.setMode);
  const [issues, setIssues] = useState<readonly Issue[]>([]);
  const [search, setSearch] = useState("");
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("");
  const [pageNo, setPageNo] = useState(1);
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const locale = useLocaleStore((s) => s.locale);
  // Products already placed in the room (by their WooCommerce SKU) and how many times.
  const modules = useArrangementStore((s) => s.arrangement.modules);
  const placed = useMemo(() => {
    const counts = new Map<string, number>();
    for (const m of modules) if (m.productSku) counts.set(m.productSku, (counts.get(m.productSku) ?? 0) + 1);
    return counts;
  }, [modules]);
  const [retry, setRetry] = useState(0);
  const accumulated = useRef<CatalogProduct[]>([]);

  // Debounced search.
  useEffect(() => {
    const id = setTimeout(() => {
      setQuery(search.trim());
      setPageNo(1);
    }, 300);
    return () => clearTimeout(id);
  }, [search]);

  useEffect(() => {
    const controller = new AbortController();
    if (pageNo === 1) accumulated.current = [];
    fetchCatalogPage({ search: query, category, page: pageNo, pageSize: PAGE_SIZE }, controller.signal)
      .then((answer) => {
        if (controller.signal.aborted) return;
        if (!answer.ok) {
          if (answer.code === "shop_not_configured") {
            setMode("none");
            setLoad({ kind: "no-shop" });
          } else setLoad({ kind: "error", code: answer.code });
          return;
        }
        setMode("shop");
        remember(answer.value.products);
        accumulated.current = pageNo === 1 ? [...answer.value.products] : [...accumulated.current, ...answer.value.products];
        setLoad({ kind: "ready", page: answer.value, products: accumulated.current });
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [query, category, pageNo, retry, remember, setMode]);

  const done = (result: ActionResult) => {
    setIssues(result.ok ? [] : result.issues);
    if (result.ok) setMenu("arrangement");
  };

  return (
    <section aria-labelledby="catalog" className="space-y-3">
      <SectionHeading id="catalog">{t("arrangement.catalog")}</SectionHeading>

      {load.kind === "no-shop" ? (
        <>
          <p className="text-xs text-stone-500">{t("catalog.noShop")}</p>
          <ul className="space-y-2">
            {listFurnitureTypes().map((type) => (
              <li key={type.id} className="flex items-center justify-between gap-3 rounded-lg border border-stone-200 px-3 py-2">
                <div>
                  <p className="text-sm font-medium text-stone-900">{typeName(t, type.id)}</p>
                  <p className="text-xs text-stone-500">{t(type.geometrySource === "parametric" ? "arrangement.parametric" : "arrangement.importedModel")}</p>
                </div>
                <button type="button" className={buttonClass} onClick={() => done(add(type.id))}>
                  {t("arrangement.add")}
                </button>
              </li>
            ))}
          </ul>
        </>
      ) : (
        <>
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={t("catalog.search")}
            aria-label={t("catalog.search")}
            className="w-full rounded-lg border border-stone-300 px-3 py-2 text-sm"
          />
          {load.kind === "ready" && load.page.categories.length > 1 && (
            <div role="group" aria-label={t("catalog.categories")} className="flex flex-wrap gap-1.5">
              {[{ slug: "", name: t("catalog.allCategories"), count: 0 }, ...load.page.categories].map((c) => (
                <button
                  key={c.slug || "all"}
                  type="button"
                  aria-pressed={category === c.slug}
                  onClick={() => {
                    setCategory(c.slug);
                    setPageNo(1);
                  }}
                  className={`rounded-full border px-2.5 py-1 text-xs ${category === c.slug ? "border-stone-900 bg-stone-900 text-white" : "border-stone-300 text-stone-700 hover:border-stone-500"}`}
                >
                  {c.name}
                  {c.slug ? ` (${c.count})` : ""}
                </button>
              ))}
            </div>
          )}

          {load.kind === "loading" && <p className="text-xs text-stone-500">{t("catalog.loading")}</p>}
          {load.kind === "error" && (
            <div role="alert" className="space-y-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
              <p>{t("catalog.error")}</p>
              <button type="button" className={buttonClass} onClick={() => setRetry((n) => n + 1)}>
                {t("catalog.retry")}
              </button>
            </div>
          )}
          {load.kind === "ready" && load.products.length === 0 && <p className="text-xs text-stone-500">{t("catalog.empty")}</p>}
          {load.kind === "ready" && (
            <ul className="space-y-2">
              {load.products.map((product) => (
                <li
                  key={product.sku}
                  data-in-room={placed.has(product.sku) || undefined}
                  className={`flex items-center gap-3 rounded-lg border p-2 ${placed.has(product.sku) ? "border-blue-300 bg-blue-50/40" : "border-stone-200"}`}
                >
                  {product.image ? (
                    // eslint-disable-next-line @next/next/no-img-element -- shop images: any WordPress host, loaded lazily
                    <img src={product.image.url} alt={product.image.alt || product.name} loading="lazy" width={56} height={56} className="size-14 shrink-0 rounded-md bg-stone-100 object-cover" />
                  ) : (
                    <div aria-hidden className="size-14 shrink-0 rounded-md bg-stone-100" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-sm font-medium text-stone-900">{product.name}</p>
                    {placed.has(product.sku) && (
                      <p className="text-xs font-semibold text-blue-700">✓ {t("catalog.inRoom", { count: placed.get(product.sku)! })}</p>
                    )}
                    <p className="text-xs text-stone-500">{product.categories.map((c) => c.name).join(", ") || typeName(t, product.templateId)}</p>
                    {typeof product.fromPriceMinor === "number" && (
                      <p className="text-sm font-semibold text-stone-900">
                        {t("catalog.fromPrice", { price: formatMinor(product.fromPriceMinor, load.page.currency, locale) })}
                      </p>
                    )}
                    <p className={`text-xs ${product.stockStatus === "outofstock" ? "text-amber-700" : product.stockStatus === "onbackorder" ? "text-sky-700" : "text-emerald-700"}`}>
                      {t(product.stockStatus === "outofstock" ? "availability.productUnavailable" : product.stockStatus === "onbackorder" ? "availability.backorder" : "availability.available")}
                    </p>
                  </div>
                  <button
                    type="button"
                    className={buttonClass}
                    aria-label={`${t("arrangement.add")}: ${product.name}`}
                    onClick={() => done(add(product.templateId, { productSku: product.sku, configuration: productConfiguration(product) }))}
                  >
                    {t("arrangement.add")}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {load.kind === "ready" && load.products.length < load.page.total && (
            <button type="button" className={`${buttonClass} w-full`} onClick={() => setPageNo((n) => n + 1)}>
              {t("catalog.more", { shown: load.products.length, total: load.page.total })}
            </button>
          )}
        </>
      )}
      <IssueList issues={issues} />
    </section>
  );
}
