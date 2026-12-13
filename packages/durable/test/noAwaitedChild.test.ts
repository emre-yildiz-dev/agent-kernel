import { fileURLToPath } from "node:url";
import { describe, expect, it } from "@effect/vitest";
import { placeOf, stripComments, workspaceSources } from "./support/durableScan.js";

/**
 * REQ-054 (INV-4, AD-4): no workflow waits on another. A parent polls the record between durable sleeps; it never
 * AWAITS a child execution.
 *
 * A source scan cannot tell which functions run inside a body (a body calls helpers in other modules), so the scan
 * holds the narrower rule EVERYWHERE in `src`, packages and apps, `packages/durable` included: every `.execute` call
 * passes `{ discard: true }`, or is a pinned site below, each with its reason. A new site of either kind fails until
 * it is decided here. A pinned site that no longer occurs fails too, so the list stays the set that exists.
 *
 * What it reads: comment-stripped `src` (the same filesystem walk as `support/durableScan.ts`, no git), every
 * `.execute` and `["execute"]` occurrence (a CALL, its arguments taken by balanced parentheses so a
 * `discard: true` on a later line counts, or a REFERENCE: an `execute` handed on uncalled) and every destructuring of
 * `execute`. A call whose first argument is a `sql` tagged template (Drizzle's `db.execute(sql\`…\`)`) is a database
 * statement and is not counted. Blind spots: a method name built at run time, and a definition passed around under another name and
 * called through it.
 */

const ROOT = fileURLToPath(new URL("../../../", import.meta.url));

type Kind = "call" | "reference" | "destructured";

interface Site {
  readonly file: string;
  /** The expression before `.execute`, whitespace collapsed (`Child`, `options`, `(call result)`). */
  readonly receiver: string;
  readonly kind: Kind;
  /** A call whose arguments pass `discard: true`. */
  readonly discards: boolean;
}

/** The argument list of the call whose `(` is at `open`, by balanced parentheses. */
const argumentsAt = (code: string, open: number): string => {
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    const char = code[i];
    if (char === "(") depth++;
    else if (char === ")") {
      depth--;
      if (depth === 0) return code.slice(open + 1, i);
    }
  }
  return code.slice(open + 1);
};

/** The identifier ending just before `end` (after whitespace), and where it starts. */
const identifierBefore = (code: string, end: number): { readonly name: string; readonly start: number } | undefined => {
  let i = end;
  while (i > 0 && /\s/.test(code[i - 1] ?? "")) i--;
  let start = i;
  while (start > 0 && /[\w$]/.test(code[start - 1] ?? "")) start--;
  return start < i ? { name: code.slice(start, i), start } : undefined;
};

/** The receiver chain ending before `end` (`a.b.c`), or `(call result)` after `)`/`]`; and whether it is a type. */
const receiverBefore = (code: string, end: number): { readonly receiver: string; readonly isType: boolean } => {
  let i = end;
  while (i > 0 && /\s/.test(code[i - 1] ?? "")) i--;
  if (code[i - 1] === ")" || code[i - 1] === "]") return { receiver: "(call result)", isType: false };
  const parts: Array<string> = [];
  let at = i;
  for (;;) {
    const id = identifierBefore(code, at);
    if (id === undefined) break;
    parts.unshift(id.name);
    let j = id.start;
    while (j > 0 && /\s/.test(code[j - 1] ?? "")) j--;
    if (code[j - 1] !== ".") {
      at = id.start;
      break;
    }
    at = j - 1;
  }
  return { receiver: parts.join("."), isType: identifierBefore(code, at)?.name === "typeof" };
};

/** The index just past a balanced `<…>` type-argument list starting at `open`, or `open` when there is none. */
const skipTypeArguments = (code: string, open: number): number => {
  if (code[open] !== "<") return open;
  let depth = 0;
  for (let i = open; i < code.length; i++) {
    if (code[i] === "<") depth++;
    else if (code[i] === ">") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return open;
};

const DISCARD_TRUE = /\bdiscard\s*:\s*true\b/;
/** A first argument that is a `sql` tagged template: a database statement, not a workflow start. */
const SQL_TEMPLATE = /^\s*sql\s*`/;
const EXECUTE_MEMBER = /\.\s*execute\b|\[\s*(["'`])execute\1\s*\]/g;
const DESTRUCTURED = /\b(?:const|let|var)\s*\{[^}]*\bexecute\b[^}]*\}\s*=/g;

/** Every `execute` site in one file's code (comments stripped first). */
const executeSites = (file: string, source: string): ReadonlyArray<Site> => {
  const code = stripComments(source);
  const sites: Array<Site> = [];
  for (const match of code.matchAll(EXECUTE_MEMBER)) {
    const { receiver, isType } = receiverBefore(code, match.index);
    if (isType) continue;
    let next = match.index + match[0].length;
    while (next < code.length && /\s/.test(code[next] ?? "")) next++;
    next = skipTypeArguments(code, next);
    while (next < code.length && /\s/.test(code[next] ?? "")) next++;
    if (code[next] === "(") {
      const args = argumentsAt(code, next);
      // A Drizzle statement, `db.execute(sql\`…\`)`: its first argument is a `sql` tagged template, never a payload.
      if (SQL_TEMPLATE.test(args)) continue;
      sites.push({ file, receiver, kind: "call", discards: DISCARD_TRUE.test(args) });
    } else {
      sites.push({ file, receiver, kind: "reference", discards: false });
    }
  }
  for (const _ of code.matchAll(DESTRUCTURED)) {
    sites.push({ file, receiver: "(destructured)", kind: "destructured", discards: false });
  }
  return sites;
};

const label = (site: Site): string => `${site.file} ${site.receiver} ${site.kind}`;

/**
 * THE PINNED SITES that do not pass `discard: true`, by file, receiver and kind, each with its reason. None awaits a
 * workflow. `Client.ts` and `Runner.ts` hold none: they only compose layers.
 */
const PINNED: Readonly<Record<string, string>> = {
  "packages/durable/src/defineWorkflow.ts workflow reference":
    "the definition's own `execute`, sealed and forwarded (`payloadChecked(workflow.execute)`): where one is defined, not called",
  "packages/durable/src/defineStep.ts options reference":
    "a step's work, `options.execute`, handed to upstream's `Activity.make`: an effect, not a workflow",
  "packages/durable/src/defineCron.ts options reference":
    "a cron tick's work, `options.execute`, run inside the tick: an effect or a function of the scheduled time",
};

describe("REQ-054: no workflow body awaits another workflow: every execute in src passes { discard: true }", () => {
  const sources = [...workspaceSources(ROOT)].filter(([file]) => placeOf(file) !== "test");
  const sites = sources.flatMap(([file, text]) => executeSites(file, text));

  it("the census is not blind: it read the src of packages and apps, and found the pinned sites", () => {
    expect(sources.some(([file]) => file.startsWith("apps/") && file.includes("/src/"))).toBe(true);
    expect(sources.some(([file]) => file.startsWith("packages/") && file.includes("/src/"))).toBe(true);
    expect(sources.some(([file]) => file === "packages/durable/src/Client.ts")).toBe(true);
    expect(sources.some(([file]) => file === "packages/durable/src/Runner.ts")).toBe(true);
    expect(sites.length).toBeGreaterThan(0);
  });

  it("every execute that does not discard is a pinned site", () => {
    expect(
      sites
        .filter((site) => !site.discards)
        .map(label)
        .filter((site) => PINNED[site] === undefined),
    ).toEqual([]);
  });

  it("every pinned site still occurs, so the list names what exists", () => {
    const found = new Set(sites.map(label));
    for (const site of Object.keys(PINNED)) expect(found.has(site), site).toBe(true);
  });
});

describe("the census itself", () => {
  it("finds a body that awaits a child (multi-line), discard false, a reference, a destructuring and a bracket call", () => {
    const planted = [
      "export const ParentLive = Parent.layer(() =>",
      "  Effect.gen(function* () {",
      "    const result = yield* Child",
      "      .execute(",
      "        { jobId },",
      "      );",
      "    yield* Other.execute({ jobId }, { discard: false });",
      "    const start = Child.execute;",
      "    const { execute } = Child;",
      '    yield* Child["execute"]({ jobId });',
      "    yield* Child.execute<Payload>({ jobId });",
      "  }),",
      ");",
    ].join("\n");
    const file = "apps/worker/src/planted.ts";
    const sites = executeSites(file, planted);
    expect(sites.filter((site) => !site.discards).map((site) => `${site.receiver} ${site.kind}`)).toEqual([
      "Child call",
      "Other call",
      "Child reference",
      "Child call",
      "Child call",
      "(destructured) destructured",
    ]);
    // And the test above would name the file: none of these is pinned.
    expect(sites.filter((site) => !site.discards && PINNED[label(site)] === undefined).map((s) => s.file)).toContain(
      file,
    );
  });

  it("a multi-line Drizzle db.execute(sql`…`) passes, while a workflow execute(payload) still fails", () => {
    const source = [
      "export const load = Effect.gen(function* () {",
      "  const rows = yield* db.execute(",
      "    sql`",
      "      SELECT id FROM record.events",
      "      WHERE job_id = 42",
      "    `,",
      "  );",
      "  yield* ReceiptJob.execute({ jobId });",
      "});",
    ].join("\n");
    const sites = executeSites("packages/kernel/src/record/load.ts", source);
    expect(sites.filter((site) => !site.discards).map((site) => `${site.receiver} ${site.kind}`)).toEqual([
      "ReceiptJob call",
    ]);
  });

  it("passes the same body when every call discards (multi-line), and ignores comments and types", () => {
    const control = [
      "export const ParentLive = Parent.layer(() =>",
      "  Effect.gen(function* () {",
      "    // yield* Child.execute({ jobId }): a comment is not a call",
      "    type Args = Parameters<typeof Child.execute>[0];",
      "    /* Child.execute({ jobId }) */",
      "    yield* Child",
      "      .execute(",
      "        { jobId },",
      "        {",
      "          discard: true,",
      "        },",
      "      );",
      "  }),",
      ");",
    ].join("\n");
    const sites = executeSites("apps/worker/src/control.ts", control);
    expect(sites).toHaveLength(1);
    expect(sites.every((site) => site.discards)).toBe(true);
  });
});
