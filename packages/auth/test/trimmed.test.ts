import { readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * REQ-123 (INV-22): the port is trimmed to sign-in with seeded users. No source file of `packages/auth/src` and not
 * its `package.json` names a deferred feature: third-party sign-in, mail, self-registration or a reset of a forgotten
 * password.
 */

const TERMS: ReadonlyArray<{ readonly label: string; readonly pattern: RegExp }> = [
  { label: "oauth", pattern: /o-?auth/i },
  { label: "e-mail", pattern: /e-?mail|mailer/i },
  { label: "sign-up", pattern: /sign[-_ ]?up|register/i },
  { label: "password reset", pattern: /password[-_ ]?reset|reset[-_ ]?password|forgot/i },
  { label: "account linking", pattern: /provider|link(ing|ed)?[-_ ]?account/i },
];

interface Finding {
  readonly path: string;
  readonly term: string;
}

/** The deferred terms each file names. Pure, so the self-test can plant a term in a string. */
const scan = (files: ReadonlyArray<{ readonly path: string; readonly text: string }>): ReadonlyArray<Finding> =>
  files.flatMap((file) =>
    TERMS.filter((term) => term.pattern.test(file.text)).map((term) => ({ path: file.path, term: term.label })),
  );

const packageRoot = resolve(import.meta.dirname, "..");

const sourceFiles = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : [full];
  });

const shippedFiles = () =>
  [...sourceFiles(join(packageRoot, "src")), join(packageRoot, "package.json")].map((full) => ({
    path: relative(packageRoot, full),
    text: readFileSync(full, "utf8"),
  }));

describe("trimmed", () => {
  it("reads the sources and the manifest", () => {
    const paths = shippedFiles().map((file) => file.path);
    expect(paths).toContain("package.json");
    expect(paths).toContain(join("src", "AuthService.ts"));
    expect(paths.length).toBeGreaterThan(10);
  });

  it("finds no deferred term in packages/auth/src or package.json", () => {
    expect(scan(shippedFiles())).toEqual([]);
  });

  it("self-test: a planted term fails and names the file", () => {
    const planted = [
      { path: "src/clean.ts", text: "export const signIn = 1; // updatePasswordHash" },
      { path: "src/planted.ts", text: "export const startSignUp = 1;" },
      { path: "src/mail.ts", text: "// send an E-mail" },
    ];
    expect(scan(planted)).toEqual([
      { path: "src/planted.ts", term: "sign-up" },
      { path: "src/mail.ts", term: "e-mail" },
    ]);
  });
});
