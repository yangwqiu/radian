/**
 * H3: compute the proposed post-tool file content for pre-apply diff review.
 * Pure functions — unit tested without vscode.
 * (describeCommand / parseMeta live in shared/format.ts — N13.)
 *
 * pi edit contract: each edits[].oldText matches the ORIGINAL file exactly and
 * uniquely, edits are disjoint → sequential first-occurrence replacement is safe.
 */

export interface EditReplacement {
  oldText: string;
  newText: string;
}

export function applyEdits(original: string, edits: EditReplacement[]): string | null {
  let working = original;
  for (const e of edits) {
    if (typeof e?.oldText !== "string" || typeof e?.newText !== "string") return null;
    // L6: pi contract requires unique oldText; if violated, the preview would
    // diverge from the real result — fall back to "params only".
    const first = original.indexOf(e.oldText);
    if (first < 0 || original.indexOf(e.oldText, first + 1) >= 0) return null;
    const idx = working.indexOf(e.oldText);
    if (idx < 0) return null;
    working = working.slice(0, idx) + e.newText + working.slice(idx + e.oldText.length);
  }
  return working;
}

export function proposedContent(
  toolName: string,
  args: Record<string, unknown>,
  original: string | null,
): string | null {
  if (toolName === "write") {
    return typeof args.content === "string" ? args.content : null;
  }
  if (toolName === "edit") {
    if (original === null) return null;
    const edits = Array.isArray(args.edits) ? (args.edits as EditReplacement[]) : [];
    return applyEdits(original, edits);
  }
  return null;
}

/** First word of a bash command — the suggested "always allow" prefix. */
export function bashPrefix(command: string): string | undefined {
  const m = /^\s*([A-Za-z0-9_./-]+)/.exec(command);
  return m ? m[1] : undefined;
}