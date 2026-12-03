import type { ModuleInstance } from "@/domain/modules/types";
import type { Issue } from "@/domain/shared/issues";
import type { ActionResult } from "@/store/useArrangementStore";

/** Props shared by every furniture action module. */
export interface FurnitureActionProps {
  readonly module: ModuleInstance;
  /** Reports the result of a store action; refusals are listed in the selected furniture card. */
  readonly onResult: (result: ActionResult) => void;
}

export const issuesOf = (r: ActionResult): readonly Issue[] => (r.ok ? [] : r.issues);
