// Three-way merge of markdown buffers. Lines are paragraphs, so a line-level merge is the
// natural first pass; when both sides touched the same paragraph we retry that hunk word by
// word, which resolves "you fixed a typo, they appended a sentence" without a conflict.
import { diff3Merge } from "node-diff3";

export const MARKER_MINE = "<<<<<<< mine";
export const MARKER_BASE = "||||||| base";
export const MARKER_SPLIT = "=======";
export const MARKER_THEIRS = ">>>>>>> theirs";

export type MergeOutcome = { clean: boolean; text: string };

// Words and the whitespace between them as separate tokens, so joining tokens is lossless.
function tokenize(text: string): string[] {
  return text.match(/\s+|[^\s]+/g) ?? [];
}

function mergeTokens(mine: string, base: string, theirs: string): string | null {
  const regions = diff3Merge(tokenize(mine), tokenize(base), tokenize(theirs), {
    excludeFalseConflicts: true,
  });
  let out = "";
  for (const region of regions) {
    if (region.conflict) return null;
    out += region.ok.join("");
  }
  return out;
}

export function merge3(base: string, mine: string, theirs: string): MergeOutcome {
  if (mine === theirs) return { clean: true, text: mine };
  if (mine === base) return { clean: true, text: theirs };
  if (theirs === base) return { clean: true, text: mine };

  const regions = diff3Merge(mine.split("\n"), base.split("\n"), theirs.split("\n"), {
    excludeFalseConflicts: true,
  });
  const lines: string[] = [];
  let clean = true;
  for (const region of regions) {
    if (region.ok) {
      lines.push(...region.ok);
      continue;
    }
    const { a, o, b } = region.conflict;
    const wordMerged = mergeTokens(a.join("\n"), o.join("\n"), b.join("\n"));
    if (wordMerged !== null) {
      lines.push(...wordMerged.split("\n"));
      continue;
    }
    clean = false;
    lines.push(MARKER_MINE, ...a, MARKER_BASE, ...o, MARKER_SPLIT, ...b, MARKER_THEIRS);
  }
  return { clean, text: lines.join("\n") };
}

export function hasConflictMarkers(text: string): boolean {
  return /^(<<<<<<< mine|>>>>>>> theirs)$/m.test(text);
}
