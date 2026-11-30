import type { PanelType } from "./types";

/**
 * Grain direction (texture u) of each part type, as boards are cut: sides, dividers, back panels and
 * doors run vertically; tops, bottoms, shelves, plinths and every drawer front horizontally (one
 * direction across a drawer bank); drawer box parts along their length. Independent of the part's
 * aspect ratio, so resizing never turns the grain. Shared by the 3D view (PanelMesh) and the AI scene
 * description (domain/visualization/scene).
 */
export const PANEL_GRAIN: Readonly<Record<PanelType, "x" | "y" | "z">> = {
  "left-side": "y",
  "right-side": "y",
  divider: "y",
  "back-panel": "y",
  door: "y",
  top: "x",
  bottom: "x",
  shelf: "x",
  plinth: "x",
  "drawer-front": "x",
  "drawer-back": "x",
  "drawer-bottom": "x",
  "drawer-side": "z",
};
