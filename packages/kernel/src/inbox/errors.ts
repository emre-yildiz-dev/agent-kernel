/**
 * The Inbox's own error (story 22, AD-18): field-free. A message that does not decode against the pack's in messages
 * is refused with the tag alone; the decode's text, which would quote the message (an image's bytes included), is
 * dropped where it is raised.
 */

/** The message is none of the five in messages of the pack. Nothing was stored. */
export { MessageRefused } from "@kernel/domain/errors";
