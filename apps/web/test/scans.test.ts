/**
 * Scans of the web app's source (REQ-237, REQ-331, REQ-385; AD-20, AD-23). Each scan runs on the real files and on a
 * planted sample, so a scan that finds nothing is shown able to find something.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const app = resolve(import.meta.dirname, "..");

/** Every file under `dir`, whatever its extension, so a `.tsx`, `.mts` or `.js` file is scanned too. */
const sourceFiles = (dir: string): ReadonlyArray<string> =>
  readdirSync(join(app, dir), { recursive: true, encoding: "utf8" })
    .map((path) => join(dir, path))
    .filter((path) => statSync(join(app, path)).isFile())
    .sort();

/**
 * The source with its comments blanked and its strings kept. String-aware, so `"image/*"` opens no comment and
 * `"http://host"` holds none. Inside a template, `${...}` is code again.
 */
export const withoutComments = (source: string): string => {
  let out = "";
  let at = 0;
  // A stack of open templates: each entry counts the braces opened inside its current `${`.
  const templates: Array<number> = [];
  const n = source.length;
  while (at < n) {
    const c = source[at] ?? "";
    const next = source[at + 1] ?? "";
    if (c === "/" && next === "/") {
      while (at < n && source[at] !== "\n") at++;
      continue;
    }
    if (c === "/" && next === "*") {
      const end = source.indexOf("*/", at + 2);
      at = end === -1 ? n : end + 2;
      out += " ";
      continue;
    }
    if (c === "'" || c === '"' || c === "`") {
      // Read a string, or a template up to its end or its first `${`.
      let end = at + 1;
      while (end < n && source[end] !== c) {
        if (source[end] === "\\") end++;
        else if (c === "`" && source[end] === "$" && source[end + 1] === "{") break;
        end++;
      }
      if (c === "`" && end < n && source[end] === "$") {
        templates.push(0);
        out += source.slice(at, end + 2);
        at = end + 2;
      } else {
        out += source.slice(at, end + 1);
        at = end + 1;
      }
      continue;
    }
    if (templates.length > 0 && c === "{") templates[templates.length - 1] = (templates.at(-1) ?? 0) + 1;
    if (templates.length > 0 && c === "}") {
      const depth = templates.at(-1) ?? 0;
      if (depth === 0) {
        // Back in the template: read it on as a string from here, by treating `}` as its opening quote.
        templates.pop();
        let end = at + 1;
        while (end < n && source[end] !== "`") {
          if (source[end] === "\\") end++;
          else if (source[end] === "$" && source[end + 1] === "{") break;
          end++;
        }
        if (end < n && source[end] === "$") {
          templates.push(0);
          out += source.slice(at, end + 2);
          at = end + 2;
        } else {
          out += source.slice(at, end + 1);
          at = end + 1;
        }
        continue;
      }
      templates[templates.length - 1] = depth - 1;
    }
    out += c;
    at++;
  }
  return out;
};

/** The module specifiers a source imports or re-exports, static and dynamic. */
export const specifiers = (source: string): ReadonlyArray<string> =>
  Array.from(
    withoutComments(source).matchAll(/(?:\bfrom\s*|\bimport\s*\(?\s*)(["'])([^"']+)\1/g),
    (match) => match[2] ?? "",
  );

/** The source without its module specifiers, so `@kernel/domain/api/errors` is no `/api` URL. */
const withoutSpecifiers = (source: string): string =>
  source.replace(/(\bfrom\s*|\bimport\s*\(?\s*)(["'])[^"']*\2/g, "$1''");

/** What a file of `apps/web/src` other than the client may not hold: the network's names and `/api` URLs. */
export const networkUses = (source: string): ReadonlyArray<string> => {
  const code = withoutSpecifiers(withoutComments(source));
  const found: Array<string> = [];
  for (const name of ["fetch", "EventSource", "WebSocket"]) {
    if (new RegExp(`(?<![\\w$])${name}(?![\\w$])`).test(code)) found.push(name);
  }
  if (/["'`][^"'`\n]*\/api(?![\w-])/.test(code)) found.push("/api");
  return found;
};

describe("only the client reaches the network (REQ-237, AD-20)", () => {
  const client = "src/api/client.ts";

  it("finds fetch, EventSource, WebSocket and /api URLs only in src/api/client.ts", () => {
    const files = sourceFiles("src");
    expect(files).toContain(client);
    const offenders = files
      .filter((file) => file !== client)
      .flatMap((file) => networkUses(readFileSync(join(app, file), "utf8")).map((use) => `${file}: ${use}`));
    expect(offenders).toEqual([]);
  });

  it("finds each of them in a planted sample", () => {
    expect(networkUses('await fetch("/x")')).toEqual(["fetch"]);
    expect(networkUses("globalThis.fetch(url)")).toEqual(["fetch"]);
    expect(networkUses('new EventSource("/stream")')).toEqual(["EventSource"]);
    expect(networkUses('new WebSocket("wss://host/socket")')).toEqual(["WebSocket"]);
    expect(networkUses('const url = "/api/exports/energy";')).toEqual(["/api"]);
    expect(networkUses("const url = `http://host/api`;")).toEqual(["/api"]);
    expect(networkUses('const accept = ["image/*"]; fetch(url); /* x */')).toEqual(["fetch"]);
    expect(networkUses(["const url = `$", "{base}/api/x`;"].join(""))).toEqual(["/api"]);
    expect(networkUses(["const s = `a $", "{fetch(x)} b`;"].join(""))).toEqual(["fetch"]);
  });

  it("does not take the app's own words for them", () => {
    const benign = [
      'import { NoSession } from "@kernel/domain/api/errors";',
      'export * from "@kernel/receipts/api";',
      "// no WebSocket is opened, and nothing calls fetch",
      "/* EventSource */",
      "class FetchSession {}",
      "const RequestedRefetch = refetched;",
      'const words = "the export is fetched again";',
      'const link = "http://host/page"; // a comment that names fetch',
    ].join("\n");
    expect(networkUses(benign)).toEqual([]);
  });
});

/** A dependency name that is a charting library. */
export const isChartLibrary = (name: string): boolean =>
  /chart|(^|[/-])d3($|[/-])|plot|vega|victory|nivo|visx|highcharts|recharts|echarts/i.test(name);

describe("no chart library (REQ-331)", () => {
  const dependencies = (manifest: Record<string, unknown>): ReadonlyArray<string> =>
    ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"].flatMap((field) =>
      Object.keys((manifest[field] as Record<string, string> | undefined) ?? {}),
    );

  it("apps/web/package.json lists no charting dependency", () => {
    const manifest = JSON.parse(readFileSync(join(app, "package.json"), "utf8")) as Record<string, unknown>;
    expect(dependencies(manifest).length).toBeGreaterThan(0);
    expect(dependencies(manifest).filter(isChartLibrary)).toEqual([]);
  });

  it("finds one in a planted manifest", () => {
    const planted = {
      dependencies: { effect: "4.2.0", "chart.js": "4" },
      devDependencies: { d3: "7", "@visx/shape": "3" },
    };
    expect(dependencies(planted).filter(isChartLibrary)).toEqual(["chart.js", "d3", "@visx/shape"]);
    expect(["effect", "happy-dom", "vite", "@kernel/receipts"].filter(isChartLibrary)).toEqual([]);
  });
});

/**
 * The receipt pack's modules the web app may import: the API, and the modules that hold Schemas alone (AD-23 rule 4).
 * `fields` is not one: it also exports the pack's item functions.
 */
export const receiptModules: ReadonlyArray<string> = [
  "@kernel/receipts/api",
  "@kernel/receipts/amount",
  "@kernel/receipts/policy",
  "@kernel/receipts/verdictForm",
  "@kernel/receipts/bundle",
];

/** The imports of the receipt pack in a source that are not in the allowlist. */
export const receiptImportsOutside = (source: string): ReadonlyArray<string> =>
  specifiers(source).filter(
    (specifier) =>
      (specifier === "@kernel/receipts" ||
        specifier.startsWith("@kernel/receipts/") ||
        specifier.includes("packages/receipts")) &&
      !receiptModules.includes(specifier),
  );

describe("the web app imports the receipt pack's API and Schemas only (REQ-385, INV-26)", () => {
  it("every import of @kernel/receipts in apps/web names the API or a Schema module", () => {
    // This file is left out: its planted samples are the violations it looks for.
    const files = [...sourceFiles("src"), ...sourceFiles("test")].filter((file) => file !== "test/scans.test.ts");
    const all = files.flatMap((file) => specifiers(readFileSync(join(app, file), "utf8")));
    // The client's import is there to be checked.
    expect(all).toContain("@kernel/receipts/api");
    const offenders = files.flatMap((file) =>
      receiptImportsOutside(readFileSync(join(app, file), "utf8")).map((specifier) => `${file}: ${specifier}`),
    );
    expect(offenders).toEqual([]);
  });

  it("finds an import outside the allowlist in a planted sample", () => {
    const planted = [
      'import { ReceiptApi } from "@kernel/receipts/api";',
      'import { receiptPack } from "@kernel/receipts/pack";',
      'export { kindOf } from "@kernel/receipts/rules";',
      'const pack = await import("@kernel/receipts");',
      'import { x } from "../../../packages/receipts/src/defaults.js";',
      'import { ReceiptFields } from "@kernel/receipts/fields";',
    ].join("\n");
    expect(receiptImportsOutside(planted)).toEqual([
      "@kernel/receipts/pack",
      "@kernel/receipts/rules",
      "@kernel/receipts",
      "../../../packages/receipts/src/defaults.js",
      "@kernel/receipts/fields",
    ]);
  });

  it("each allowed module exists in the pack", () => {
    const pack = resolve(app, "../../packages/receipts/src");
    const present = readdirSync(pack).map((file) => `@kernel/receipts/${file.replace(/\.ts$/, "")}`);
    expect(receiptModules.filter((module) => !present.includes(module))).toEqual([]);
    expect(relative(app, pack)).toBe(join("..", "..", "packages", "receipts", "src"));
  });
});
