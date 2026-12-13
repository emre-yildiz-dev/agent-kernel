/**
 * REQ-318 (story 69, AD-21 rule 7): an answer changes no state. The question workflow's files and the answer export,
 * with every file they import over relative paths, transitively, import nothing of Memory, of the Inbox, or of a
 * settings writer (the operator-change store, the bootstrap). A positive control shows the scan follows imports.
 *
 * The scan stops at the Outbox's export list (`outbox/exports.ts`): the Outbox is the one way out and writes nothing
 * (AD-3, story 22), and its other exports' builders (the memory export, story 58, reads Memory's pure helpers) are
 * reads that the question reaches only through `Outbox.export`. Every file before that boundary is scanned.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, relative, resolve } from "node:path";
import { describe, expect, it } from "@effect/vitest";

const src = resolve(import.meta.dirname, "../../../src");

/** Every `import`/`export … from` specifier of a file, comments stripped. */
const specifiers = (source: string): ReadonlyArray<string> => {
  const code = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
  return [...code.matchAll(/(?:import|export)\s+(?:type\s+)?(?:[^"';]*?\s+from\s+)?["']([^"']+)["']/g)].map(
    (m) => m[1] ?? "",
  );
};

/** The files `start` reaches over relative imports, itself included, relative to `src`. */
const closure = (starts: ReadonlyArray<string>, boundary: ReadonlyArray<string> = []): ReadonlyArray<string> => {
  const seen = new Set<string>();
  const stops = new Set(boundary.map((file) => resolve(src, file)));
  const visit = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (stops.has(file)) return;
    for (const specifier of specifiers(readFileSync(file, "utf8"))) {
      if (!specifier.startsWith(".")) {
        // A bare import of the kernel itself would bypass the relative scan: none is allowed here.
        expect(specifier.startsWith("@kernel/kernel"), `${relative(src, file)} imports ${specifier}`).toBe(false);
        continue;
      }
      const target = resolve(dirname(file), specifier).replace(/\.js$/, ".ts");
      if (existsSync(target)) visit(target);
    }
  };
  for (const start of starts) visit(resolve(src, start));
  return [...seen].map((file) => relative(src, file)).sort();
};

const forbidden = (file: string): boolean =>
  file.startsWith("memory/") ||
  file.startsWith("inbox/") ||
  file === "settings/OperatorChanges.ts" ||
  file === "settings/bootstrap.ts";

const questionFiles = readdirSync(resolve(src, "workflows/question"))
  .filter((name) => name.endsWith(".ts"))
  .map((name) => `workflows/question/${name}`);

describe("REQ-318: no code path from an answer to a state change", () => {
  it("the question workflow and the answer export import no Memory, Inbox or settings writer, transitively", () => {
    expect(questionFiles).toEqual(["workflows/question/question.ts", "workflows/question/steps.ts"]);
    const reached = closure([...questionFiles, "outbox/answer.ts"], ["outbox/exports.ts"]);
    expect(reached).toContain("outbox/exports.ts");
    // The scan reaches what the steps use: the gateway, the catalogue, the Outbox, Record, Settings.
    for (const file of ["gateway/Gateway.ts", "outbox/catalogue.ts", "outbox/Outbox.ts", "record/Record.ts"]) {
      expect(reached).toContain(file);
    }
    expect(reached.filter(forbidden)).toEqual([]);
  });

  it("control: the same scan from the Inbox finds the Inbox and a settings writer", () => {
    const reached = closure(["inbox/Inbox.ts"]);
    expect(reached).toContain("inbox/dispatch.ts");
    expect(reached.filter(forbidden).length).toBeGreaterThan(0);
  });
});
