import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";

const BASELINE = new URL("./comment-baseline.json", import.meta.url);
const DIRECTIVE =
  /^(?:\/\/\/\s*<|\/[/*]+!?\s*(?:eslint|biome-ignore|oxlint|prettier-ignore|@ts-|@vite-ignore|@__|#__|webpack|@jsx|@license|@preserve|SPDX-|v8 ignore|c8 ignore|istanbul ignore))/;

function trackedSourceFiles() {
  const patterns = ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"];
  return execFileSync("git", ["ls-files", "-co", "--exclude-standard", "-z", ...patterns], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  })
    .split("\0")
    .filter((path) => path && existsSync(path))
    .sort();
}

function comments(path) {
  const text = readFileSync(path, "utf8");
  const source = ts.createSourceFile(path, text, ts.ScriptTarget.Latest, true);
  const starts = new Map();
  const visit = (node) => {
    if (node.kind === ts.SyntaxKind.JsxText) return;
    const children = node.getChildren(source);
    if (children.length > 0) {
      children.forEach(visit);
      return;
    }
    const ranges = [
      ...(ts.getLeadingCommentRanges(text, node.pos) ?? []),
      ...(ts.getTrailingCommentRanges(text, node.pos) ?? []),
    ];
    for (const { pos, end } of ranges) {
      if (end <= node.getStart(source)) starts.set(pos, text.slice(pos, end));
    }
  };
  visit(source);
  return [...starts]
    .filter(([, comment]) => !DIRECTIVE.test(comment))
    .sort(([a], [b]) => a - b)
    .map(([pos, comment]) => ({
      line: source.getLineAndCharacterOfPosition(pos).line + 1,
      text: comment.split("\n", 1)[0],
    }));
}

const found = new Map(trackedSourceFiles().map((path) => [path, comments(path)]));
const counts = Object.fromEntries(
  [...found].filter(([, items]) => items.length > 0).map(([path, items]) => [path, items.length]),
);

if (process.argv.includes("--update")) {
  writeFileSync(BASELINE, `${JSON.stringify(counts, null, 2)}\n`);
} else {
  const baseline = JSON.parse(readFileSync(BASELINE, "utf8"));
  for (const [path, count] of Object.entries(counts)) {
    const allowed = baseline[path] ?? 0;
    if (count <= allowed) continue;
    process.exitCode = 1;
    console.error(`${path}: ${count} comments, ${allowed} allowed. Rename or restructure instead.`);
    for (const { line, text } of found.get(path)) console.error(`  ${path}:${line}: ${text}`);
  }
}
