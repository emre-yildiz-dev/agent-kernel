/**
 * Every dependency in every workspace manifest and the root manifest is an exact version or `workspace:*`. Every
 * package of the architecture's Stack table that appears is at its Stack version. Bun is 1.4.5 in `packageManager`
 * and in `.bun-version`.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The architecture's Stack table, as package name to version. */
export const STACK: Readonly<Record<string, string>> = {
  effect: "4.2.0",
  "@effect/platform-bun": "4.2.0",
  "@effect/sql-pg": "4.2.0",
  "@effect/opentelemetry": "4.2.0",
  "@effect/ai-amazon-bedrock": "4.2.0",
  "@effect/ai-openai-compat": "4.2.0",
  "@effect/ai-typesafe": "4.2.0",
  "@effect/vitest": "4.2.0",
  "@effect/tsgo": "0.74.1",
  "drizzle-orm": "1.0.0-rc.5",
  "drizzle-kit": "1.0.0-rc.5",
  typescript: "7.0.2",
  vitest: "5.1.1",
  vite: "8.3.8",
  "@biomejs/biome": "2.6.8",
  "happy-dom": "20.14.5",
};

export const BUN_VERSION = "1.4.5";

const exactSemver = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;
const dependencyFields = ["dependencies", "devDependencies", "optionalDependencies"] as const;

export interface Manifest {
  /** Repository-relative path, used in messages. */
  readonly path: string;
  readonly json: Record<string, unknown>;
}

/** The problems of one manifest, each naming the manifest and the package. */
export const checkManifest = ({ path, json }: Manifest): ReadonlyArray<string> => {
  const problems: Array<string> = [];
  for (const field of dependencyFields) {
    const deps = json[field];
    if (deps === undefined) continue;
    if (typeof deps !== "object" || deps === null) {
      problems.push(`${path}: "${field}" is not an object`);
      continue;
    }
    for (const [name, spec] of Object.entries(deps)) {
      if (typeof spec !== "string") {
        problems.push(`${path}: ${name} has no version string`);
      } else if (name.startsWith("@kernel/")) {
        if (spec !== "workspace:*") problems.push(`${path}: ${name} is "${spec}", expected "workspace:*"`);
      } else if (!exactSemver.test(spec)) {
        problems.push(`${path}: ${name} is "${spec}", not an exact version`);
      } else if (STACK[name] !== undefined && STACK[name] !== spec) {
        problems.push(`${path}: ${name} is "${spec}", the Stack table pins ${STACK[name]}`);
      }
    }
  }
  return problems;
};

export interface PinsInput {
  readonly root: Manifest;
  readonly workspaces: ReadonlyArray<Manifest>;
  /** Contents of `.bun-version`, or undefined when the file is missing. */
  readonly bunVersionFile: string | undefined;
  /** Workspace manifests that are missing or do not parse, by repository-relative path. */
  readonly unreadable?: ReadonlyArray<string>;
}

export const checkPins = ({ root, workspaces, bunVersionFile, unreadable = [] }: PinsInput): ReadonlyArray<string> => {
  const problems = [
    ...unreadable.map((path) => `${path}: missing or not valid JSON, so it cannot be checked`),
    ...[root, ...workspaces].flatMap(checkManifest),
  ];
  if (root.json.packageManager !== `bun@${BUN_VERSION}`) {
    problems.push(
      `${root.path}: packageManager is "${String(root.json.packageManager)}", expected "bun@${BUN_VERSION}"`,
    );
  }
  if (bunVersionFile?.trim() !== BUN_VERSION) {
    problems.push(`.bun-version: is "${bunVersionFile?.trim() ?? "missing"}", expected "${BUN_VERSION}"`);
  }
  return problems;
};

const readManifest = (repo: string, path: string): Manifest => ({
  path,
  json: JSON.parse(readFileSync(join(repo, path), "utf8")) as Record<string, unknown>,
});

/** The root manifest and every `packages/*` and `apps/*` manifest of a repository. */
export const readPinsInput = (repo: string): PinsInput => {
  const unreadable: Array<string> = [];
  const workspaces = ["packages", "apps"].flatMap((group) =>
    readdirSync(join(repo, group), { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .flatMap((entry) => {
        const path = `${group}/${entry.name}/package.json`;
        try {
          return [readManifest(repo, path)];
        } catch {
          unreadable.push(path);
          return [];
        }
      }),
  );
  let bunVersionFile: string | undefined;
  try {
    bunVersionFile = readFileSync(join(repo, ".bun-version"), "utf8");
  } catch {
    bunVersionFile = undefined;
  }
  return { root: readManifest(repo, "package.json"), workspaces, bunVersionFile, unreadable };
};

if (import.meta.main) {
  const problems = checkPins(readPinsInput(join(import.meta.dirname, "..")));
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    process.exit(1);
  }
  console.log("check-pins: every dependency is pinned.");
}
