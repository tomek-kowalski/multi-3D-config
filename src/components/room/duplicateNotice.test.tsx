// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useLocaleStore } from "@/i18n";
import { useArrangementStore } from "@/store/useArrangementStore";
import { ArrangementPanel } from "./ArrangementPanel";

const store = () => useArrangementStore.getState();
const NO_SPACE = /Brak miejsca po tej stronie/;
/** "← W lewo" of Duplicate, opening the selected card's Duplicate module first when it is closed. */
const left = () => {
  if (!screen.queryByRole("region", { name: "Powiel moduł" })) fireEvent.click(screen.getByRole("button", { name: "Powiel moduł" }));
  return within(screen.getByRole("region", { name: "Powiel moduł" })).getByRole("button", { name: /W lewo/ });
};

afterEach(cleanup);
beforeEach(() => {
  useLocaleStore.setState({ locale: "pl" });
  store().reset();
  store().replaceArrangement({ ...store().arrangement, modules: [] });
  // A cabinet against the left wall: nothing fits to its left.
  store().addModule("cabinet");
});

describe("'no space beside' notice of Duplicate", () => {
  it("is shown when the copy really does not fit", () => {
    render(<ArrangementPanel />);
    fireEvent.click(left());
    expect(screen.getByText(NO_SPACE)).toBeTruthy();
    expect(store().arrangement.modules).toHaveLength(1);
  });

  it("disappears once the module is moved to free space, and duplicating then works", () => {
    render(<ArrangementPanel />);
    fireEvent.click(left());
    const id = store().selectedModuleId!;
    act(() => void store().setPlacement(id, { x: 2000 }));
    expect(screen.queryByText(NO_SPACE)).toBeNull();
    fireEvent.click(left());
    expect(screen.queryByText(NO_SPACE)).toBeNull();
    expect(store().arrangement.modules).toHaveLength(2);
  });

  it("is not carried over to another selected module", () => {
    const first = store().selectedModuleId!;
    store().addModule("cabinet");
    const second = store().selectedModuleId!;
    act(() => void store().setPlacement(second, { x: 2500 }));
    act(() => store().selectModule(first));
    render(<ArrangementPanel />);
    fireEvent.click(left());
    expect(screen.getByText(NO_SPACE)).toBeTruthy();
    act(() => store().selectModule(second));
    expect(screen.queryByText(NO_SPACE)).toBeNull();
  });
});
