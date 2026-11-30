/**
 * What the configurator sends to WooCommerce. WooCommerce stays the authority for products, prices
 * and stock: these items only reference existing simple products or variations by SKU (the permanent
 * integration identifier; database ids differ between installations) and carry the configuration.
 *
 * The configuration template of each furniture type maps its options to these SKUs (cabinet:
 * cabinetSkus.ts, ClickBed: beds/bedSkus.ts). Quantities are always computed from the configuration;
 * the server recomputes them and never trusts quantities or prices sent by a browser.
 */
export interface WooLineItem {
  readonly kind: "sku";
  readonly sku: string;
  readonly quantity: number;
  /** Free-form context shown with the cart line (e.g. which part of the cabinet it is, the decor). */
  readonly note?: string;
  /**
   * The configuration element this line prices (e.g. "doors", "material.body", "mattress", "addon.led"),
   * so the configurator can show each selected element's price next to its control. Every line of a
   * module has exactly one group, so the element prices add up to the module price.
   */
  readonly group?: string;
}
