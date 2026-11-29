// Non-text Docs elements (images, chips, tables, ...) appear in the markdown buffer as
// placeholders. They are immutable in v1: the editor makes them atomic and refuses edits that
// touch them, and the server rejects a save whose placeholder sequence differs from the base.
//
//   inline (inside a paragraph):  ⟦image · kix.abc123⟧
//   block (a whole line):         ⟪table 3×4 · t-9f2c⟫
//
// The id after the last " · " is what the server matches on; the label before it is cosmetic.

export const INLINE_OPEN = "⟦";
export const INLINE_CLOSE = "⟧";
export const BLOCK_OPEN = "⟪";
export const BLOCK_CLOSE = "⟫";

// Matches either kind. Group 1 = open bracket, group 2 = body.
export const PLACEHOLDER_RE = /(⟦|⟪)([^⟦⟧⟪⟫\n]*)(?:⟧|⟫)/g;

export function placeholderId(body: string): string {
  const at = body.lastIndexOf(" · ");
  return at === -1 ? body : body.slice(at + 3);
}

export function inlinePlaceholder(label: string, id: string): string {
  return `${INLINE_OPEN}${label} · ${id}${INLINE_CLOSE}`;
}

export function blockPlaceholder(label: string, id: string): string {
  return `${BLOCK_OPEN}${label} · ${id}${BLOCK_CLOSE}`;
}
