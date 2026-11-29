// The intermediate model between a Docs tab and the markdown buffer. One Para per Docs
// paragraph; non-text elements are atoms that the editor cannot change (v1).

export const NAMED_STYLES = [
  "NORMAL_TEXT",
  "TITLE",
  "SUBTITLE",
  "HEADING_1",
  "HEADING_2",
  "HEADING_3",
  "HEADING_4",
  "HEADING_5",
  "HEADING_6",
] as const;
export type NamedStyle = (typeof NAMED_STYLES)[number];

export type ListKind = "bullet" | "number" | "check";
export type Bullet = { kind: ListKind; level: number };

// Normalized Docs Link. Same shape is written back to the API.
export type Link =
  | { url: string }
  | { heading: { id: string; tabId?: string } }
  | { bookmark: { id: string; tabId?: string } }
  | { tabId: string };

export type TextInline = {
  kind: "text";
  text: string;
  bold: boolean;
  italic: boolean;
  link: Link | null;
};
// docLen is the number of Docs indices the element occupies. -1 when parsed from markdown
// and not yet resolved against the base doc's atom table.
export type AtomInline = { kind: "atom"; id: string; label: string; docLen: number };
export type Inline = TextInline | AtomInline;

// inlines exclude the paragraph's terminating "\n".
export type Para = { kind: "para"; style: NamedStyle; bullet: Bullet | null; inlines: Inline[] };
export type BlockAtom = { kind: "blockAtom"; id: string; label: string; docLen: number };
export type Block = Para | BlockAtom;

export function sameLink(a: Link | null, b: Link | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function sameInlines(a: Inline[], b: Inline[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    if (!y || x.kind !== y.kind) return false;
    if (x.kind === "atom") return y.kind === "atom" && x.id === y.id;
    if (y.kind !== "text") return false;
    return (
      x.text === y.text && x.bold === y.bold && x.italic === y.italic && sameLink(x.link, y.link)
    );
  });
}

export function sameBullet(a: Bullet | null, b: Bullet | null): boolean {
  if (!a || !b) return a === b;
  return a.kind === b.kind && a.level === b.level;
}

export function sameBlocks(a: Block[], b: Block[]): boolean {
  if (a.length !== b.length) return false;
  return a.every((x, i) => {
    const y = b[i];
    if (!y || x.kind !== y.kind) return false;
    if (x.kind === "blockAtom") return y.kind === "blockAtom" && x.id === y.id;
    if (y.kind !== "para") return false;
    return (
      x.style === y.style && sameBullet(x.bullet, y.bullet) && sameInlines(x.inlines, y.inlines)
    );
  });
}

// Merge adjacent text inlines with identical styling; drop empty text inlines.
export function normalizeInlines(inlines: Inline[]): Inline[] {
  const out: Inline[] = [];
  for (const inline of inlines) {
    if (inline.kind === "text" && inline.text === "") continue;
    const prev = out[out.length - 1];
    if (
      inline.kind === "text" &&
      prev?.kind === "text" &&
      prev.bold === inline.bold &&
      prev.italic === inline.italic &&
      sameLink(prev.link, inline.link)
    ) {
      out[out.length - 1] = { ...prev, text: prev.text + inline.text };
      continue;
    }
    out.push(inline);
  }
  return out;
}
