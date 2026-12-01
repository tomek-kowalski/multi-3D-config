import type { BoxMm } from "../compartments/types";
import type { Millimeters } from "../furniture/types";
import type { Issue, Result } from "../shared/issues";
import type { Placement } from "../spatial/geometry";
import type { WooLineItem } from "../commerce/types";

export type FurnitureTypeId = string;
export type ModuleId = string;
/** e.g. "closed" for static furniture, "folded" / "unfolded" for a wall bed. */
export type OperationalStateId = string;

/** Overall size of the module's footprint box, to which the placement refers. */
export interface ModuleFootprint {
  readonly width: Millimeters;
  readonly depth: Millimeters;
  readonly height: Millimeters;
}

/** The WooCommerce component products (SKUs) one configured module is ordered as (src/domain/commerce). */
export type ProductReference = { readonly kind: "sku-bundle"; readonly skus: readonly string[] };

/** A confirmation the customer must give before this furniture can be ordered (e.g. delivery terms). */
export interface OrderConfirmation {
  readonly id: string;
  readonly label: string;
}

/** A labelled summary row for order review, e.g. ["size", "140 x 200"]. Labels are i18n keys. */
export interface ConfigurationSummaryRow {
  readonly labelKey: string;
  readonly value: string;
}

/**
 * The contract every furniture type implements. The room and arrangement layers only use this
 * interface, so a new furniture type is added by implementing it and registering it — without
 * touching room, arrangement, collision or ordering code.
 *
 * All boxes are in the module's local frame (see src/domain/spatial/geometry.ts), millimetres.
 */
/**
 * Selected commercial facts of one configured product (see FurnitureTypeDefinition.commercialFacts).
 * Generic for every template: no field is specific to one product model.
 */
export interface CommercialFacts {
  /**
   * WooCommerce global attributes of the selection, by attribute slug (e.g. "pa_kolor-frontu"), with the
   * shop's value text. Only attributes the selection actually sets; null: selected but not resolvable.
   */
  readonly attributes: Readonly<Record<string, string | null>>;
  /** Material slots that exist on this configuration, each with its resolved material. */
  readonly materials: readonly {
    readonly slot: string;
    /** Material / decor identity as configured. */
    readonly id: string;
    /** Commercial name, e.g. "Dąb naturalny", "K001 PW White Craft Oak"; null: unknown. */
    readonly name: string | null;
    /** Manufacturer decor code (e.g. "K001"), when the material has one. */
    readonly code?: string | null;
    /** WooCommerce product of the finish (e.g. "KC-COLOR-NATURAL-OAK"), when it is a separate product. */
    readonly sku?: string | null;
  }[];
  /** Visible hardware: e.g. handles on doors, with their finish, and how many. */
  readonly hardware: readonly { readonly part: string; readonly type: string; readonly finish: string | null; readonly count: number }[];
  /** Selected construction elements and accessories (doors, drawers, shelves, mattress, add-ons …). */
  readonly components: readonly { readonly kind: string; readonly count: number; readonly detail?: string }[];
}

export interface FurnitureTypeDefinition<C = unknown> {
  readonly id: FurnitureTypeId;
  /** Parametric geometry (generated from the configuration) or an imported 3D asset. */
  readonly geometrySource: "parametric" | "imported";
  /** i18n key of the type name. */
  readonly nameKey: string;
  /** Furniture category (descriptive; docking and collisions treat every category alike). */
  readonly category: "cabinet" | "bed";
  createDefault(): C;
  footprint(configuration: C): ModuleFootprint;
  /** Operational states; the first is the rest state. Static furniture has a single state. */
  states(configuration: C): readonly OperationalStateId[];
  /** Occupied volume in a state. */
  collisionBoxes(configuration: C, state: OperationalStateId): readonly BoxMm[];
  /**
   * Space swept while changing between states in normal use, or null for static furniture.
   * It is kept free of walls, openings and other furniture regardless of the displayed state.
   */
  operationEnvelope(configuration: C): readonly BoxMm[] | null;
  validate(configuration: C): readonly Issue[];
  /** JSON-safe, versioned representation of a configuration. */
  serialize(configuration: C): unknown;
  parse(data: unknown): Result<C>;
  productReference(configuration: C): ProductReference;
  /** WooCommerce line items that order this one module. */
  orderItems(configuration: C): Result<readonly WooLineItem[]>;
  /**
   * Set when the product must be fixed to a wall: its back face (local z = 0) has to stand against a
   * wall within WALL_CONTACT_TOLERANCE_MM (src/domain/arrangement/wallContact.ts). `source` names the
   * product information the requirement comes from.
   */
  readonly wallMounting?: { readonly face: "back"; readonly source: string };
  summary(configuration: C): readonly ConfigurationSummaryRow[];
  /**
   * The selected commercial facts of a configuration, for text that must describe the actual product
   * (e.g. the AI visualization context): only selected options, never prices or unselected choices.
   * A value the template cannot resolve is reported as `null` (unknown), never guessed.
   */
  commercialFacts?(configuration: C): CommercialFacts;
  /** Confirmations required before ordering (none when absent). */
  confirmations?(configuration: C): readonly OrderConfirmation[];
  /**
   * The configurations of a product whose cheapest price is its "from" price in the catalog, derived
   * from the product's starting configuration (e.g. every size and decor group of a bed, without
   * optional extras). Absent: the starting configuration itself.
   */
  priceCandidates?(configuration: C): readonly C[];
}

/** One placed piece of furniture. Every instance owns its configuration; nothing is shared. */
export interface ModuleInstance<C = unknown> {
  readonly id: ModuleId;
  readonly typeId: FurnitureTypeId;
  readonly configuration: C;
  readonly placement: Placement;
  /** The state shown in the scene (and checked for collisions). */
  readonly state: OperationalStateId;
  /**
   * SKU of the WooCommerce main product this module was configured as (its commercial identity: name,
   * images, category). Several products may share one configuration template (`typeId`). Absent for
   * modules created without a shop catalog (development) and in documents saved before this field.
   */
  readonly productSku?: string;
}
