import type { Issue } from "@/domain/shared/issues";
import { useArrangementStore } from "@/store/useArrangementStore";
import { issuesOf } from "./types";

/**
 * Commits one typed placement value (Position and Rotation fields). A typed position near another
 * cabinet gets the same docking offer as a drag; the mounting height does not.
 */
export const commitPlacement =
  (moduleId: string, key: "x" | "y" | "z" | "rotationDeg") =>
  (value: number): readonly Issue[] => {
    const store = useArrangementStore.getState;
    const result = store().setPlacement(moduleId, { [key]: value });
    if (result.ok && key !== "y") store().proposeDockingFor(moduleId);
    return issuesOf(result);
  };
