/**
 * Parse options for decoding (story 4).
 *
 * In messages decode with Effect's default (`onExcessProperty: "ignore"`): an identity key a caller adds is dropped.
 * Model proposals (the planned query included) decode with `strict`: a key the Schema does not name is refused.
 */
import type { SchemaAST } from "effect";

/** Refuse any key the Schema does not name. Use it to decode every model proposal. */
export const strict: SchemaAST.ParseOptions = { onExcessProperty: "error" };
