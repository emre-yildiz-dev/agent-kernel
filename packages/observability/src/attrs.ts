/**
 * The OpenTelemetry exception attribute keys the logger and the redacting span processor read and write.
 * Use these constants rather than inlining the strings, so a rename stays mechanical.
 */
export const ATTR_EXCEPTION_TYPE = "exception.type";
export const ATTR_EXCEPTION_MESSAGE = "exception.message";
export const ATTR_EXCEPTION_STACKTRACE = "exception.stacktrace";
