// Writes the demo project's publishable key into a copy of ui.html.
const EMPTY = "var DEMO_PK         = '';";

export function injectDemoKey(html, key) {
  // Publishable keys only: a secret key must never ship in a plugin.
  if (!/^sorb_pk_[A-Za-z0-9_-]+$/.test(key)) {
    throw new Error("SORB_DEMO_PK must be a publishable key (sorb_pk_…)");
  }
  if (html.split(EMPTY).length !== 2) throw new Error("DEMO_PK placeholder not found exactly once in ui.html");
  return html.replace(EMPTY, "var DEMO_PK         = '" + key + "';");
}
