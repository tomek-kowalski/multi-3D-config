# WooCommerce integration: catalog, live prices, availability, cart and sales enquiries

WooCommerce owns products, names, images, prices, stock and publication. The configurator owns the
configuration templates (geometry, options, rules, the option → SKU mapping and quantities).

```
Browser ──same origin──▶ Next.js server (src/app/api, src/server/shop)
                              │ WPGraphQL (read-only, optional application password)
                              ├──────────────────────────────▶ WooCommerce catalog, prices, stock
                              │ signed REST (MULTI3D_BFF_SECRET)
                              └──────────────────────────────▶ plugin: quotations, shares, enquiries
Browser ──signed top-level form post (customer's own session)──▶ plugin ?multi3d-cart=1 → native cart
```

## Configuration (only configuration changes between environments)

See `.env.example`. Minimum: `WOOCOMMERCE_URL`, `WOOCOMMERCE_GRAPHQL_PATH`, `MULTI3D_BFF_SECRET`,
`MULTI3D_PUBLIC_URL`; optional `WOOCOMMERCE_API_USERNAME` / `WOOCOMMERCE_API_PASSWORD` (application
password of a read-only account), `WOOCOMMERCE_PUBLIC_URL`, cache TTLs, `MULTI3D_COMPONENT_TAG`.
`NEXT_PUBLIC_WOOCOMMERCE_URL` is no longer required (read only as a fallback for the public shop URL).

WordPress (`wp-config.php`): `MULTI3D_BFF_SECRET` (same value), `MULTI3D_SALES_EMAIL` (sales recipients,
comma-separated; falls back to the site administrator address). WordPress must be able to send mail
(valid sender address / SMTP) — local XAMPP cannot (`wordpress@localhost` is rejected by PHPMailer).

Plugins: WooCommerce, WPGraphQL, GraphQL for WooCommerce (no settings changes needed; its session
transfer is not used), `wordpress/multi3d-configurator` (activate; its tables are created on activation).
WooCommerce: currency PLN, "Prices entered with tax: yes", guest checkout enabled.

## Product contract

| Role | WooCommerce setup |
|---|---|
| Configurable furniture (main product) | Simple product, published, catalog-visible, **no price** (identity only, never charged), custom field `configurator_template` = template id (`clickbed-o`, `clickbed-o-classico`, `clickbed-o-desk`, `cabinet`). Optional `configurator_defaults`: JSON fragment of the template's configuration document, e.g. `{"bed":{"size":"160x200"}}`. Its stock status shows as availability; out of stock → sales enquiry. |
| Pricing component | Published, catalog visibility hidden, tag `konfigurator-komponent`, found by **SKU** (simple product or variation). May also be sold on its own. |

A new product with an existing template appears without code change or rebuild after at most
`MULTI3D_CATALOG_TTL_SECONDS`. Products without the field are ignored; an unknown template or invalid
defaults exclude the product and are logged (`[catalog] excluded product …`). Draft, private, trashed and
hidden products are never discovered. Many products may share one template (SKU, name, images, category
and defaults per product).

Option → SKU mapping: cabinet `src/domain/commerce/cabinetSkus.ts`, ClickBed `src/domain/beds/bedSkus.ts`
(`CB-BED-{MODEL}-{SIZE}-{GROUP}`, `CB-MAT-VS-{SIZE}`, `CB-SHELF-O`, `CB-LIGHT-LED`, `CB-OPEN-REMOTE`,
`CB-LOCK-KEY`).

## Prices and availability

- The server rebuilds the order (SKUs, quantities) from the arrangement; the browser never sends prices
  or quantities. SKUs are resolved in batches of 40 (`product(idType: SKU)`, then
  `productsWithVariations` for variations), cached per SKU.
- Gross prices as stored in WooCommerce, integer minor units; a missing SKU or price is never priced as 0.
- Stock is checked for the total demand of the whole arrangement per stock owner (parent-managed
  variations share the parent's stock); backorder settings are respected; disabled stock management
  uses the stock status; a failed lookup is "unknown" and blocks the cart.
- Decision: everything purchasable → "Przejdź do koszyka"; otherwise → "Przekaż do działu sprzedaży";
  WooCommerce unreachable → no transfer, configuration kept.
- Re-checked: on opening the order summary (fresh), after changes (debounced, cached), before the cart
  transfer and before the enquiry (fresh). WooCommerce validates again in the cart and at checkout.

## Live price in the configurator

`src/store/usePricingStore.ts` is the single pricing state; the price strip (`LivePrice.tsx`, always
visible under the options, sticky on phones), the order summary, quotations and the final checks all use
it, and it only calls `/api/pricing`. Requests are triggered by the commercial fingerprint
(`src/domain/commerce/fingerprint.ts`: template, product SKU and configuration of every module — not
position, rotation, folding, room or camera), debounced 300 ms; a newer request cancels the older one and
older answers are discarded. While recalculating, the last amount stays greyed with "Aktualizacja ceny…";
a module's price stays confirmed while its own configuration is unchanged. Before the cart transfer and
the sales enquiry the price is read fresh; if it differs from the amount shown, the customer sees the new
amount and confirms again.

Element prices: every order line carries a `group` (cabinet: `carcass`, `shelves`, `dividers`,
`backPanel`, `plinth`, `doors`, `drawers`, `handles`, `material.<slot>`; ClickBed: `bed`, `mattress`,
`addon.<id>`). `ItemPrice` / `ItemPriceRow` (src/components/room/ItemPrice.tsx) sum the selected module's
lines of one group from the same pricing state and show them next to the control — no extra request,
nothing for unselected options, and the groups add up to the module price. A new furniture type assigns
groups in its `orderItems` and places `ItemPrice` in its panel.

## Cart hand-off

`POST /api/cart/prepare` re-prices fresh and returns a form signed with
HMAC-SHA256(`MULTI3D_BFF_SECRET`, `"multi3d-cart-v2\n" + payload`), valid 15 minutes, with a transfer id.
The browser posts it to `{WOOCOMMERCE_PUBLIC_URL}/?multi3d-cart=1`. The plugin verifies it, accepts each
transfer once per customer session, checks all lines (including what is already in the cart), adds all
or none, and seals each line (module, template, product SKU, quantity). Changed or forged configurator
lines lose their configuration data and stay as ordinary products; standalone purchases are unaffected.
Orders receive `_multi3d_module_id`, `_multi3d_type`, `_multi3d_product_sku`, `_multi3d_transfer_id` per
line and `_multi3d_arrangement` / `_multi3d_transfers` on the order. The existing quotation claim still
links a stored quotation.

## Sales enquiry

`POST /api/enquiries` (contact, idempotency key) re-prices, stores an immutable configuration link and
calls the plugin (`/multi3d/v1/enquiries`), which stores a private `multi3d_enquiry` record (WooCommerce
menu → Configurator enquiries) and e-mails it to `MULTI3D_SALES_EMAIL` with Reply-To the customer. The
customer sees the confirmation only after delivery; retries with the same key never send twice.

## Moving to another installation

1. Import the products (same SKUs), publish components hidden with the component tag, create the main
   products with `configurator_template`.
2. Install and activate the plugin; set `MULTI3D_BFF_SECRET` and `MULTI3D_SALES_EMAIL` in `wp-config.php`.
3. Create a read-only account (capabilities `read`, `read_private_products`,
   `read_private_product_variations`) and an application password, if private data must be read.
4. Set the environment variables of the configurator server; restart it. No rebuild.
