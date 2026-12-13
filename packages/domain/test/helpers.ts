import type { SchemaAST } from "effect";
import { Exit, Schema } from "effect";

/** Whether the value decodes, with the default parse options or the ones given. */
export const decodes = (
  schema: Schema.ConstraintDecoder<unknown>,
  input: unknown,
  options?: SchemaAST.ParseOptions,
): boolean => Exit.isSuccess(Schema.decodeUnknownExit(schema, options)(input));

/** The decoded value; throws if the input does not decode. */
export const decode = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  input: unknown,
  options?: SchemaAST.ParseOptions,
): S["Type"] => Schema.decodeUnknownSync(schema, options)(input);

export const UUID7 = "01890a5d-ac96-774b-bcce-b302099a8057";
export const UUID7_B = "01890a5d-ac96-774b-bcce-b302099a8058";
export const UUID4 = "f47ac10b-58cc-4372-a567-0e02b2c3d479";
export const SHA256 = "ab".repeat(32);
