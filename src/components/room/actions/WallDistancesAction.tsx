"use client";

import {
  backWallContact,
  moduleWallRelations,
  reportedWallRelations,
  wallContactDisplay,
  type WallRelation,
} from "@/domain/arrangement/wallContact";
import { getFurnitureType } from "@/domain/modules/registry";
import { WALL_LETTERS } from "@/domain/room/types";
import { useT, type Translate } from "@/i18n";
import { useArrangementStore } from "@/store/useArrangementStore";
import type { FurnitureActionProps } from "./types";

/** Localized line for a wall relation, from the shared display rules (src/domain/arrangement/wallContact.ts). */
export function wallRelationText(t: Translate, relation: WallRelation): string {
  const display = wallContactDisplay(relation);
  const params = { wall: display.wallLetter, distance: display.distanceText };
  return display.kind === "collision"
    ? t("wallContact.collision", params)
    : display.kind === "contact"
      ? t("wallContact.contact", params)
      : t("wallContact.distance", params);
}

/** Odległości: measured clearance to the walls and, for products that must be wall-mounted, the requirement status. */
export function WallDistancesAction({ module }: Pick<FurnitureActionProps, "module">) {
  const t = useT();
  const room = useArrangementStore((s) => s.arrangement.room);
  const relations = reportedWallRelations(moduleWallRelations(room, module));
  const mounting = getFurnitureType(module.typeId).wallMounting;
  const back = mounting ? backWallContact(room, module) : null;
  const tone = (r: WallRelation) =>
    r.status === "collision" ? "text-red-700" : r.status === "contact" ? "text-emerald-700" : "text-stone-700";
  return (
    <div className="space-y-1.5" aria-live="polite">
      <p className="text-sm font-medium text-stone-800">{t("wallContact.title")}</p>
      {relations.length === 0 ? (
        <p className="text-xs text-stone-500">{t("wallContact.none")}</p>
      ) : (
        <ul className="space-y-0.5 text-sm tabular-nums">
          {relations.map((r) => (
            <li key={r.wall} className={`font-medium ${tone(r)}`} data-wall={r.wall} data-status={r.status}>
              {wallRelationText(t, r)}
            </li>
          ))}
        </ul>
      )}
      <p className="text-xs text-stone-500">{t("wallContact.hint")}</p>
      {mounting && (
        <p className={`rounded-md px-2 py-1.5 text-xs ${back ? "bg-emerald-50 text-emerald-800" : "bg-amber-50 text-amber-900"}`}>
          {t("wallContact.mountingRequired")} {back ? t("wallContact.mountingMet", { wall: WALL_LETTERS[back.wall] }) : t("wallContact.mountingMissing")}
        </p>
      )}
    </div>
  );
}
