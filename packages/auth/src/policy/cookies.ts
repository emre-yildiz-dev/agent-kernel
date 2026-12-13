/**
 * The session cookie's name, and reading it from a Cookie header.
 *
 * The `__Host-` prefix stops a sibling subdomain from planting the cookie: a browser accepts it only with Secure,
 * Path=/ and no Domain. Chrome and Safari refuse it over http://localhost, so the prefixed name is used only when
 * cookies are secure. A secure deployment still reads the plain name, so sessions issued before the switch keep
 * working.
 *
 * Pure: no I/O, no clock, no randomness.
 */

export const HOST_PREFIXED_SESSION_COOKIE = "__Host-session";
export const PLAIN_SESSION_COOKIE = "session";

/** Cookie names to try, preferred first. The first is the name to write. */
export const sessionCookieNames = (secure: boolean): ReadonlyArray<string> =>
  secure ? [HOST_PREFIXED_SESSION_COOKIE, PLAIN_SESSION_COOKIE] : [PLAIN_SESSION_COOKIE];

/**
 * The first matching cookie of a Cookie header, trying `names` in order. Null when absent, "" when present and
 * empty. The header is split rather than matched with a RegExp built from a name, so no name is read as a pattern.
 */
export const readCookie = (header: string, names: ReadonlyArray<string>): string | null => {
  if (header.length === 0) return null;

  const pairs = header.split(";");
  for (const name of names) {
    for (const pair of pairs) {
      const eq = pair.indexOf("=");
      if (eq < 0) continue;
      if (pair.slice(0, eq).trim() === name) {
        return pair.slice(eq + 1).trim();
      }
    }
  }
  return null;
};
