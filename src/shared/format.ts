/**
 * N13: pure text helpers shared by host and webview (no layer crossing).
 */

/** Human-readable intent for a shell command (rendered as the tool card header summary). */
export function describeCommand(command: string): string {
  const segments = command.split(/\s*(?:&&|\|\||;)\s*/).filter(Boolean);
  const phrases: string[] = [];
  for (const seg of segments.slice(0, 3)) {
    const s = seg.trim().replace(/^cd\s+\S+\s*$/, "");
    if (!s) continue;
    const word = (s.match(/^\s*([A-Za-z0-9_./-]+)/) ?? [])[1] ?? "";
    const rest = s.slice(word.length).trim();
    let phrase: string;
    if (/^(npm|yarn|pnpm)$/.test(word) && /^(run\s+)?test/.test(rest)) phrase = "Run tests";
    else if (/^(npm|yarn|pnpm)$/.test(word) && /^(run\s+)?(build|compile)/.test(rest)) phrase = "Build project";
    else if (/^(npm|yarn|pnpm)$/.test(word) && /^(run\s+)?package/.test(rest)) phrase = "Package extension";
    else if (/^(npm|yarn|pnpm)$/.test(word) && /^install/.test(rest)) phrase = "Install dependencies";
    else if (/^(npm|yarn|pnpm)$/.test(word)) phrase = `npm ${rest.split(/\s+/)[0] ?? ""}`.trim();
    else if (word === "node" && /--test/.test(rest)) phrase = "Run tests";
    else if (word === "node") phrase = "Run node script";
    else if (word === "tsc") phrase = "Typecheck";
    else if (word === "git") {
      const sub = rest.split(/\s+/)[0] ?? "";
      phrase =
        sub === "commit" ? "Commit changes"
        : sub === "add" ? "Stage changes"
        : sub === "push" ? "Push commits"
        : sub === "status" || sub === "diff" || sub === "log" ? "Inspect git state"
        : `git ${sub}`;
    } else if (/^(ls|find|fd)$/.test(word)) phrase = "List files";
    else if (/^(grep|rg|ag)$/.test(word)) phrase = "Search file contents";
    else if (/^(cat|head|tail)$/.test(word)) phrase = "Read file";
    else if (word === "mkdir") phrase = "Create directory";
    else if (/^(rm|rmdir)$/.test(word)) phrase = "Delete files";
    else if (/^(curl|wget)$/.test(word)) phrase = "Fetch URL";
    else if (word === "echo") phrase = "Print text";
    else if (/^(cp|mv)$/.test(word)) phrase = word === "cp" ? "Copy files" : "Move files";
    else phrase = word || s.slice(0, 24);
    if (!phrases.includes(phrase)) phrases.push(phrase);
  }
  const out = phrases.join(", ");
  return out.length > 90 ? out.slice(0, 87) + "…" : out || command.slice(0, 90);
}

/** Bridge confirm messages carry a `@@meta {json}` first line (tool/id/prefix). */
export interface BridgeMeta {
  tool?: string;
  id?: string;
  prefix?: string;
}

export function parseMeta(message: string): { meta: BridgeMeta; body: string } {
  const nl = message.indexOf("\n");
  const first = nl >= 0 ? message.slice(0, nl) : message;
  if (first.startsWith("@@meta ")) {
    try {
      const meta = JSON.parse(first.slice(7)) as BridgeMeta;
      return { meta, body: nl >= 0 ? message.slice(nl + 1) : "" };
    } catch {
      /* fall through */
    }
  }
  return { meta: {}, body: message };
}