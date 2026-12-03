"use client";

import { buttonClass } from "@/components/ui/fields";
import { backWallContact } from "@/domain/arrangement/wallContact";
import { WALL_IDS } from "@/domain/room/types";
import { useT } from "@/i18n";
import { useArrangementStore } from "@/store/useArrangementStore";
import type { FurnitureActionProps } from "./types";

/** Dosuń do ściany: back against wall A/B/C/D, or automatic docking to the nearest suitable wall (confirmed). */
export function WallDockingAction({ module, onResult }: FurnitureActionProps) {
  const t = useT();
  const room = useArrangementStore((s) => s.arrangement.room);
  const store = useArrangementStore.getState;
  return (
    <>
      <div className="space-y-1.5">
        <p className="text-sm font-medium text-stone-800">{t("arrangement.snapToWall")}</p>
        <div className="grid grid-cols-4 gap-1.5">
          {WALL_IDS.map((wall) => (
            <button key={wall} type="button" className={`${buttonClass} px-2 text-xs`} onClick={() => onResult(store().snapToWall(module.id, wall))}>
              {t(`wall.${wall}`)}
            </button>
          ))}
        </div>
      </div>
      <div className="space-y-1">
        <button
          type="button"
          className={`${buttonClass} w-full`}
          onClick={() => {
            store().requestWallDocking(module.id);
            // Already against a wall: nothing to do; otherwise say if no wall can take it.
            if (!store().dockingProposal && !backWallContact(room, module)) onResult({ ok: false, issues: [{ code: "wall_docking_none" }] });
          }}
        >
          {t("wallDocking.request")}
        </button>
        <p className="text-xs text-stone-500">{t("wallDocking.requestHint")}</p>
      </div>
    </>
  );
}
