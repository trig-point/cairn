/**
 * Every element a finger can tap or focus. The coarse-pointer floor in styles.css lists exactly
 * these selectors (a test compares the two), and the touch-target scans measure exactly these.
 * Radios and checkboxes are left out: their label is the target.
 */
const TOUCH_CONTROL_SELECTORS = [
  "a[href]",
  "button",
  "select",
  "textarea",
  "summary",
  'input:not([type="hidden"], [type="radio"], [type="checkbox"])',
  '[role="button"]',
  '[role="link"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="checkbox"]:not(input)',
  '[role="switch"]:not(input)',
  '[tabindex]:not([tabindex="-1"])',
  '[contenteditable]:not([contenteditable="false"])',
] as const;

export const TOUCH_CONTROL_SELECTOR = TOUCH_CONTROL_SELECTORS.join(", ");

/** The attribute that keeps an element out of the floor; its value says why. */
export const TOUCH_EXEMPT_ATTRIBUTE = "data-touch-exempt";

export const FLEET_RAIL_TOUCH_EXEMPT_REASON = "fleet-rail-control";

/** Compact agent commands are covered by the header's scrolling browser test; diagram nodes scale with the canvas zoom. */
export const TOUCH_EXEMPT_REASONS = ["inline-link", "composer-resize-handle", "agent-header", "diagram-node", FLEET_RAIL_TOUCH_EXEMPT_REASON] as const;
