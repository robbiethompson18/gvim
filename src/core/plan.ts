// Turn (base blocks, edited blocks) into a Docs batchUpdate request list.
//
// Phase 1, text: lay both versions out flat (paragraph text + "\n", atoms as docLen filler) so
// that flat offset + 1 == Docs index. Atoms are immutable, so both layouts have the same atoms
// in the same order and we diff the text segments between atoms independently. Edits are
// applied bottom-up, so each request's indices are valid in the original doc.
//
// Phase 2, attributes: after phase 1 the doc's text equals the new flat text, so new offsets
// are valid indices. For each new paragraph we predict which paragraph style / bullet Docs
// gave it (Docs copies attributes onto paragraphs created by an inserted "\n"; merges from
// deleting a "\n" are unspecified, so those are "unknown"), and emit only the requests that
// move the prediction to what the markdown says. Bullets matter most here: needlessly
// deleting and recreating a list item's bullet can split a numbered list.

import diff from "fast-diff";
import type { Block, Bullet, Inline, NamedStyle, Para } from "./model.ts";
import { sameBullet, sameInlines } from "./model.ts";

const ATOM_FILL = "￼";

export type DocsRequest = Record<string, unknown>;
export type Plan = { ok: true; requests: DocsRequest[] } | { ok: false; error: string };

type ParaLayout = { para: Para; start: number; end: number }; // end is after the "\n"
type Layout = {
  flat: string;
  paras: ParaLayout[];
  // [start, end) of each text segment between atoms, and whether a block atom follows it.
  segments: { start: number; end: number; beforeBlockAtom: boolean }[];
};

function layout(blocks: Block[]): Layout {
  let flat = "";
  const paras: ParaLayout[] = [];
  const segments: Layout["segments"] = [];
  let segStart = 0;
  const cut = (beforeBlockAtom: boolean) => {
    segments.push({ start: segStart, end: flat.length, beforeBlockAtom });
  };
  for (const block of blocks) {
    if (block.kind === "blockAtom") {
      cut(true);
      flat += ATOM_FILL.repeat(block.docLen);
      segStart = flat.length;
      continue;
    }
    const start = flat.length;
    for (const inline of block.inlines) {
      if (inline.kind === "text") {
        flat += inline.text;
        continue;
      }
      cut(false);
      flat += ATOM_FILL.repeat(inline.docLen);
      segStart = flat.length;
    }
    flat += "\n";
    paras.push({ para: block, start, end: flat.length });
  }
  cut(false);
  return { flat, paras, segments };
}

// Copy docLen from base atoms into parsed atoms; fail if the atom sequence changed.
function resolveAtoms(base: Block[], next: Block[]): string | null {
  const atomsOf = (blocks: Block[]) => {
    const out: { id: string; block: boolean; ref: { docLen: number } }[] = [];
    for (const b of blocks) {
      if (b.kind === "blockAtom") out.push({ id: b.id, block: true, ref: b });
      else
        for (const inline of b.inlines)
          if (inline.kind === "atom") out.push({ id: inline.id, block: false, ref: inline });
    }
    return out;
  };
  const a = atomsOf(base);
  const b = atomsOf(next);
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const x = a[i];
    const y = b[i];
    if (!x || !y || x.id !== y.id || x.block !== y.block) {
      const what = y ? `“${y.id}”` : x ? `“${x.id}” is missing` : "?";
      return `placeholders can't be added, removed, or reordered in v1 (first difference: ${what})`;
    }
    y.ref.docLen = x.ref.docLen;
  }
  const last = next[next.length - 1];
  if (last?.kind !== "para") return "the doc must end with a normal line, not a placeholder";
  for (let i = 0; i < next.length; i++)
    if (next[i]?.kind === "blockAtom" && next[i - 1]?.kind !== "para")
      return "a table/section placeholder must have a text line right above it";
  return null;
}

type Edit = { pos: number; del: number; ins: string; merges: boolean };

function segmentEdits(
  oldFlat: string,
  newFlat: string,
  oldSeg: Layout["segments"][number],
  newSeg: Layout["segments"][number],
  isLast: boolean,
): Edit[] | string {
  // The body's final "\n" can never be deleted or inserted after; leave it out of the diff.
  const trim = isLast ? 1 : 0;
  const a = oldFlat.slice(oldSeg.start, oldSeg.end - trim);
  const b = newFlat.slice(newSeg.start, newSeg.end - trim);
  if (a === b) return [];
  const edits: Edit[] = [];
  let pos = 0;
  for (const [op, text] of diff(a, b)) {
    if (op === diff.EQUAL) {
      pos += text.length;
      continue;
    }
    const prev = edits[edits.length - 1];
    const touching = prev && prev.pos + prev.del === pos;
    if (op === diff.DELETE) {
      if (touching) prev.del += text.length;
      else edits.push({ pos, del: text.length, ins: "", merges: false });
      pos += text.length;
    } else if (touching) {
      prev.ins += text;
    } else {
      edits.push({ pos, del: 0, ins: text, merges: false });
    }
  }

  for (const e of edits) {
    const atEnd = e.pos + e.del === a.length && oldSeg.beforeBlockAtom;
    if (e.del === 0) {
      // Pure insert of whole paragraphs at a paragraph start: rotate "X\n" at p into "\nX" at
      // p-1 so the new paragraphs split off the paragraph above (and copy its attributes),
      // like pressing Enter at the end of a line. Mandatory right before a table, where
      // Docs has no paragraph to insert into.
      if (e.pos > 0 && a[e.pos - 1] === "\n" && e.ins.endsWith("\n")) {
        e.ins = `\n${e.ins.slice(0, -1)}`;
        e.pos -= 1;
      } else if (atEnd) {
        return "can't insert text right before a table without a new line";
      }
    } else if (atEnd) {
      // The "\n" right before a table/section can't be deleted.
      if (e.ins.endsWith("\n") && a[e.pos + e.del - 1] === "\n") {
        e.del -= 1;
        e.ins = e.ins.slice(0, -1);
      } else if (e.ins === "" && e.pos > 0 && a[e.pos - 1] === "\n") {
        e.pos -= 1; // delete "\nX" instead of "X\n"
      } else {
        return "can't delete the line right above a table";
      }
    }
    const deleted = a.slice(e.pos, e.pos + e.del);
    const wholeParas = (e.pos === 0 || a[e.pos - 1] === "\n") && deleted.endsWith("\n");
    e.merges = deleted.includes("\n") && !wholeParas;
    e.pos += oldSeg.start;
  }
  return edits.filter((e) => e.del > 0 || e.ins !== "");
}

const BULLET_PRESET: Record<Bullet["kind"], string> = {
  bullet: "BULLET_DISC_CIRCLE_SQUARE",
  number: "NUMBERED_DECIMAL_ALPHA_ROMAN",
  check: "BULLET_CHECKBOX",
};

type Attrs = { style: NamedStyle; bullet: Bullet | null };

export function planUpdate(base: Block[], next: Block[], tabId: string): Plan {
  const atomError = resolveAtoms(base, next);
  if (atomError) return { ok: false, error: atomError };
  const oldL = layout(base);
  const newL = layout(next);
  if (oldL.segments.length !== newL.segments.length)
    return { ok: false, error: "internal: segment count mismatch" };

  const edits: Edit[] = [];
  for (let k = 0; k < oldL.segments.length; k++) {
    const oldSeg = oldL.segments[k];
    const newSeg = newL.segments[k];
    if (!oldSeg || !newSeg) throw new Error("unreachable");
    const r = segmentEdits(oldL.flat, newL.flat, oldSeg, newSeg, k === oldL.segments.length - 1);
    if (typeof r === "string") return { ok: false, error: r };
    edits.push(...r);
  }

  const idx = (offset: number) => offset + 1;
  const range = (start: number, end: number) => ({
    startIndex: idx(start),
    endIndex: idx(end),
    tabId,
  });
  const requests: DocsRequest[] = [];

  // ---- phase 1: text, bottom-up ----
  for (const e of [...edits].sort((x, y) => y.pos - x.pos)) {
    if (e.del > 0) requests.push({ deleteContentRange: { range: range(e.pos, e.pos + e.del) } });
    if (e.ins)
      requests.push({ insertText: { location: { index: idx(e.pos), tabId }, text: e.ins } });
  }

  // ---- phase 2: attributes ----
  // origin[k] for each new flat char: old offset, or -(editIndex + 1) if inserted.
  const sorted = [...edits].sort((x, y) => x.pos - y.pos);
  const oldStyleKey = styleKeys(oldL);
  const origin = new Int32Array(newL.flat.length);
  const mergedAt = new Set<number>(); // new offsets that sit inside a merged paragraph
  let o = 0;
  let n = 0;
  sorted.forEach((e, ei) => {
    while (o < e.pos) origin[n++] = o++;
    for (let t = 0; t < e.ins.length; t++) origin[n++] = -(ei + 1);
    o += e.del;
    if (e.merges) mergedAt.add(n);
  });
  while (n < newL.flat.length) origin[n++] = o++;
  if (o !== oldL.flat.length) return { ok: false, error: "internal: edit mapping drifted" };

  // Old paragraph containing old offset p (binary search on starts).
  const oldParaAt = (p: number): ParaLayout | undefined => {
    let lo = 0;
    let hi = oldL.paras.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if ((oldL.paras[mid]?.start ?? 0) <= p) lo = mid;
      else hi = mid - 1;
    }
    const para = oldL.paras[lo];
    return para && para.start <= p && p < para.end ? para : undefined;
  };

  const bulletWrongAt: boolean[] = [];
  for (const np of newL.paras) {
    const want = np.para;
    const nl = np.end - 1;
    let predicted: Attrs | null = null;
    let unchangedFrom: ParaLayout | undefined;
    const merged = [...mergedAt].some((m) => np.start <= m && m < np.end);
    if (!merged) {
      const src = origin[nl] ?? 0;
      let owner: ParaLayout | undefined;
      if (src >= 0) owner = oldParaAt(src);
      else {
        const e = sorted[-src - 1];
        if (e) owner = oldParaAt(e.pos + e.del);
      }
      if (owner) {
        predicted = { style: owner.para.style, bullet: owner.para.bullet };
        const first = origin[np.start] ?? -1;
        if (
          first === owner.start &&
          src === owner.end - 1 &&
          np.end - np.start === owner.end - owner.start &&
          origin.subarray(np.start, np.end).every((v, t) => v === first + t)
        )
          unchangedFrom = owner;
      }
    }

    const whole = range(np.start, np.end);
    if (!predicted || predicted.style !== want.style)
      requests.push({
        updateParagraphStyle: {
          range: whole,
          paragraphStyle: { namedStyleType: want.style },
          fields: "namedStyleType",
        },
      });

    const bulletWrong = !predicted || !sameBullet(predicted.bullet, want.bullet);
    if (bulletWrong && (!predicted || predicted.bullet) && !want.bullet) {
      requests.push({ deleteParagraphBullets: { range: whole } });
      requests.push({
        updateParagraphStyle: {
          range: whole,
          paragraphStyle: {},
          fields: "indentStart,indentFirstLine",
        },
      });
    }
    bulletWrongAt.push(bulletWrong);

    if (
      np.end - 1 > np.start &&
      !(unchangedFrom && sameInlines(unchangedFrom.para.inlines, want.inlines))
    ) {
      for (const [a, b] of resetPieces(np, origin, oldStyleKey))
        requests.push({
          updateTextStyle: { range: range(a, b), textStyle: {}, fields: "bold,italic,link" },
        });
      let at = np.start;
      for (const inline of want.inlines) {
        const len = inline.kind === "text" ? inline.text.length : inline.docLen;
        if (inline.kind === "text") requests.push(...styleRequests(inline, range(at, at + len)));
        at += len;
      }
    }
  }
  requests.push(...bulletRunRequests(newL.paras, bulletWrongAt, tabId));
  return { ok: true, requests };
}

// Per old flat char: an id for its (bold, italic, link) combination; -1 for atoms and "\n".
function styleKeys(l: Layout): Int32Array {
  const keys = new Int32Array(l.flat.length).fill(-1);
  const ids = new Map<string, number>();
  for (const p of l.paras) {
    let at = p.start;
    for (const inline of p.para.inlines) {
      if (inline.kind === "atom") {
        at += inline.docLen;
        continue;
      }
      const k = JSON.stringify([inline.bold, inline.italic, inline.link]);
      const id = ids.get(k) ?? ids.size;
      ids.set(k, id);
      keys.fill(id, at, at + inline.text.length);
      at += inline.text.length;
    }
  }
  return keys;
}

// Ranges to reset bold/italic/link over, one per (likely) Docs text run. An updateTextStyle
// that *unsets* fields only affects the first text run of its range (measured 2026-11-29:
// clearing a link over "see |link| here" from the paragraph start left the link alone), so we
// cut the paragraph wherever the old styling changes, at atoms, and where inserted text begins
// a paragraph. Inserted text inherits the preceding character's style, so it extends the piece.
function resetPieces(np: ParaLayout, origin: Int32Array, oldKey: Int32Array): [number, number][] {
  const pieces: [number, number][] = [];
  let start = -1;
  let key = -2;
  const close = (end: number) => {
    if (start !== -1 && end > start) pieces.push([start, end]);
    start = -1;
  };
  for (let k = np.start; k < np.end - 1; k++) {
    const src = origin[k] ?? -1;
    const isAtomChar = src >= 0 && (oldKey[src] ?? -1) === -1;
    if (isAtomChar) {
      close(k);
      key = -2;
      continue;
    }
    const kKey = src >= 0 ? (oldKey[src] ?? -1) : start === -1 ? -3 : key;
    if (start === -1 || kKey !== key) {
      close(k);
      start = k;
      key = kKey;
    }
  }
  close(np.end - 1);
  return pieces;
}

// Docs only sets nesting levels correctly when createParagraphBullets covers a whole list at
// once: on a single paragraph it ignores most of the leading tabs (measured 2026-11-29: two tabs
// after a level-1 item gave level 1). So when any item of a contiguous run of list paragraphs
// has the wrong bullet, delete and recreate the run's bullets in one go. Levels come from
// leading tabs relative to the shallowest item, which createParagraphBullets then removes, so
// indices are unchanged afterwards. One preset per run: a run splits where its top-level kind
// changes; a nested item of another kind gets the run's kind (and shows up as a mismatch).
function bulletRunRequests(paras: ParaLayout[], wrong: boolean[], tabId: string): DocsRequest[] {
  const requests: DocsRequest[] = [];
  let i = 0;
  while (i < paras.length) {
    const first = paras[i];
    if (!first?.para.bullet) {
      i++;
      continue;
    }
    let j = i + 1;
    const kind = first.para.bullet.kind;
    while (j < paras.length) {
      const prev = paras[j - 1];
      const cur = paras[j];
      if (!prev || !cur?.para.bullet || cur.start !== prev.end) break;
      if (cur.para.bullet.level === 0 && cur.para.bullet.kind !== kind) break;
      j++;
    }
    const run = paras.slice(i, j);
    if (wrong.slice(i, j).some(Boolean)) {
      const last = run[run.length - 1];
      if (!last) throw new Error("unreachable");
      const minLevel = Math.min(...run.map((p) => p.para.bullet?.level ?? 0));
      const span = { startIndex: first.start + 1, endIndex: last.end + 1, tabId };
      requests.push({ deleteParagraphBullets: { range: span } });
      // deleteParagraphBullets keeps each item's visual nesting as an indent, and
      // createParagraphBullets adds that indent to the tab-derived level. Clear it per
      // paragraph (unsetting may only reach the first paragraph of a multi-paragraph range).
      for (const p of run)
        requests.push({
          updateParagraphStyle: {
            range: { startIndex: p.start + 1, endIndex: p.end + 1, tabId },
            paragraphStyle: {},
            fields: "indentStart,indentFirstLine",
          },
        });
      let tabs = 0;
      for (const p of [...run].reverse()) {
        const level = (p.para.bullet?.level ?? 0) - minLevel;
        if (level === 0) continue;
        tabs += level;
        requests.push({
          insertText: { location: { index: p.start + 1, tabId }, text: "\t".repeat(level) },
        });
      }
      requests.push({
        createParagraphBullets: {
          range: { ...span, endIndex: span.endIndex + tabs },
          bulletPreset: BULLET_PRESET[kind],
        },
      });
    }
    i = j;
  }
  return requests;
}

function styleRequests(inline: Inline & { kind: "text" }, r: object): DocsRequest[] {
  const textStyle: Record<string, unknown> = {};
  const fields: string[] = [];
  if (inline.bold) {
    textStyle.bold = true;
    fields.push("bold");
  }
  if (inline.italic) {
    textStyle.italic = true;
    fields.push("italic");
  }
  if (inline.link) {
    textStyle.link = inline.link;
    fields.push("link");
  }
  if (fields.length === 0) return [];
  return [{ updateTextStyle: { range: r, textStyle, fields: fields.join(",") } }];
}
