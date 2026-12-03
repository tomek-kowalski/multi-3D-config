# Known issue: slow cold response of the product catalog

Status: open, not investigated. Recorded on 2026-12-03 during the verification of the furniture action
toolbar, as a separate performance issue (out of scope there).

## Observation

- `GET /api/catalog/products` on a freshly started production build (`next start`, shop from
  `.env.local`) answered in **9.5 s** (HTTP 200, 4 products).
- On the first page load after that start, the configurator showed "Nie udało się wczytać produktów ze
  sklepu. Spróbuj ponownie" instead of the catalog; after a retry, with the shop warm, it loaded normally.
- Only seen on a cold start; warm requests were not measured.

## Not yet known

- Whether the time is spent in the WooCommerce/WPGraphQL shop, the network, or the configurator server.
- Which client timeout produced the error message, and whether a cold start in production is affected.
