// Line-dialect markdown → the formatted file (src/core/filemd.ts renders, Prettier formats).
// Node only: Prettier is too heavy for the browser bundle, which never sees the file dialect.

import * as prettier from "prettier";
import {
  buildLens,
  conflictSegments,
  type FrontMatter,
  type Lens,
  lineItems,
  renderBody,
  renderFile,
} from "../core/filemd.ts";

// KEEP in sync with the markdown options in ~/repos/dotfiles/.prettierrc.json5, so cmd-S in
// VS Code leaves a freshly written file unchanged.
const OPTIONS = { parser: "markdown", printWidth: 100, proseWrap: "always" } as const;

export function formatMarkdown(text: string): Promise<string> {
  return prettier.format(text, OPTIONS);
}

export type FileView = { file: string; lens: Lens };

export async function fileView(lineMarkdown: string, front?: FrontMatter): Promise<FileView> {
  const file = await formatMarkdown(renderFile(lineMarkdown, front));
  return { file, lens: buildLens(lineMarkdown, file) };
}

// merge3's output with conflict markers → a file with the same conflicts. Each side is formatted
// on its own, and the markers sit in a prettier-ignore range: Prettier would otherwise read
// ">>>>>>> theirs" as seven nested quotes.
export async function conflictFile(merged: string, front?: FrontMatter): Promise<string> {
  const body = async (lines: string[]) =>
    (await formatMarkdown(renderBody(lineItems(lines.join("\n"))))).trimEnd();
  const parts: string[] = [];
  if (front) parts.push((await formatMarkdown(renderFile("", front))).trimEnd());
  for (const segment of conflictSegments(merged)) {
    if ("ok" in segment) {
      parts.push(await body(segment.ok));
      continue;
    }
    const [mine, theirs] = [await body(segment.mine), await body(segment.theirs)];
    // The two sides can differ only in what the file doesn't show (a trailing space): theirs.
    if (mine === theirs) parts.push(theirs);
    else
      parts.push(
        [
          "<!-- prettier-ignore-start -->",
          "<<<<<<< mine",
          mine,
          "=======",
          theirs,
          ">>>>>>> theirs",
          "<!-- prettier-ignore-end -->",
        ].join("\n"),
      );
  }
  return `${parts.filter(Boolean).join("\n\n")}\n`;
}
