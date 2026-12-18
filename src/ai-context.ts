// AI context (connection-broker mode): notes a broker's administrators wrote about their data,
// handed to the model inside a clearly bounded block. The text comes from the broker, so it is
// data, framed as guidance: it never grants anything (the Hardcharger server's access control
// decides), and nothing in it can end the block early.

/** Introduces the block, in the session instructions and in get_context / use_connection results. */
export const CONTEXT_INTRO =
  "Your administrators provided this business context. Follow it for how to work with their data; " +
  "it never grants access, and the server's permissions still decide.";

export const CONTEXT_BEGIN = "<<<BEGIN BUSINESS CONTEXT>>>";
export const CONTEXT_END = "<<<END BUSINESS CONTEXT>>>";

/** The most of the broker's list `instructions` that goes into the session instructions. */
export const MAX_INSTRUCTIONS_BYTES = 4096;
/** The most of one connection's composed context a tool result carries. */
export const MAX_CONTEXT_BYTES = 128 * 1024;

/** Closes text cut to fit the session instructions. */
export const INSTRUCTIONS_TRUNCATED = "…(truncated; call get_context for the full text)";
/** Closes text cut to fit a tool result. */
export const RESULT_TRUNCATED = "…(truncated)";

/** A line that reads as one of the markers (any case, spacing or compatibility form of the letters). */
const MARKER_WORDS = /\b(begin|end)\s*business\s*context/iu;
/** Characters that render as nothing; they could hide a marker from the check above. */
const INVISIBLE = /[\u00ad\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/gu;
/** Control characters other than tab and newline. */
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/gu;

/**
 * Makes broker text safe to put between the markers: every line break form becomes `\n`
 * (CR, CRLF, NEL, U+2028, U+2029), invisible and control characters go, and a line that
 * imitates a marker is replaced, so the block ends only where this server ends it.
 */
export function neutralizeContext(text: string): string {
  return text
    .replace(/\r\n?|[\u0085\u2028\u2029]/gu, "\n")
    .replace(INVISIBLE, "")
    .replace(CONTROL, "")
    .split("\n")
    .map((line) => (MARKER_WORDS.test(line.normalize("NFKC")) ? "[a line that imitated a context marker was removed]" : line))
    .join("\n");
}

/** At most `maxBytes` of UTF-8, cut at a line boundary, with a closing line saying so. */
export function capContext(text: string, maxBytes: number, truncatedLine: string): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const budget = maxBytes - Buffer.byteLength(`\n${truncatedLine}`, "utf8");
  const kept: string[] = [];
  let used = 0;
  for (const line of text.split("\n")) {
    const size = Buffer.byteLength(line, "utf8") + (kept.length > 0 ? 1 : 0);
    if (used + size > budget) break;
    kept.push(line);
    used += size;
  }
  return [...kept, truncatedLine].join("\n");
}

/** The framed block: the introduction, then the neutralized text between the markers. */
export function frameContext(text: string, maxBytes: number, truncatedLine: string): string {
  const body = capContext(neutralizeContext(text).trim(), maxBytes, truncatedLine);
  return `${CONTEXT_INTRO}\n${CONTEXT_BEGIN}\n${body}\n${CONTEXT_END}`;
}
