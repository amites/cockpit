// The side panel's full-width toggle as the activity bar and each panel view's header draw it: the command it runs (the
// same as ⌃⌘0), and its icon and tooltip in each state. Pure, for the views and their tests.

/** The window command that has the side panel fill the work area, or go back to its width from before. */
export const PANEL_FULL_COMMAND = "cockpit.panel-full";

/** The window command that closes the side panel, the agent's view coming back first when the panel fills the window. */
export const PANEL_CLOSE_COMMAND = "cockpit.panel-close";

/** The close button's look beside the toggle. */
export const CLOSE_LOOK = { icon: "x", tooltip: "Close the side panel" };

/** The toggle's look while the panel sits beside the agent (`off`) and while it fills the work area (`on`). */
export const FULL_LOOK = {
  off: { icon: "maximize", tooltip: "Fill the window (⌃⌘0)" },
  on: { icon: "minimize", tooltip: "Back to its size (⌃⌘0)" },
};

/** The toggle's icon and tooltip for a panel that fills the work area or not. */
export function fullLook(full) {
  return full ? FULL_LOOK.on : FULL_LOOK.off;
}

/** Whether the layout's side panel fills the work area: shown, with the agent's view beside it hidden. */
export function isFull(panel, view) {
  return Boolean(panel && !panel.hidden && view?.hidden);
}
