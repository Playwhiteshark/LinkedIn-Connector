// LinkedIn post commentary uses "Little Text Format": these characters are reserved
// and must be backslash-escaped, otherwise the post is rejected or silently truncated.
const RESERVED = /[\\|{}@\[\]()<>#*_~]/g;

export function escapeLittleText(text: string): string {
  return text.replace(RESERVED, (ch) => `\\${ch}`);
}

// @[Display Name](urn:li:person:abc) or @[Company](urn:li:organization:123)
const MENTION = /@\[([^\]\n]{1,200})\]\((urn:li:(?:person|organization):[A-Za-z0-9_-]+)\)/g;
const HASHTAG = /(^|[^\p{L}\p{N}_&])#([\p{L}\p{N}_]+)/gu;

function hashtags(text: string): string {
  const out: string[] = [];
  let last = 0;
  for (const m of text.matchAll(HASHTAG)) {
    const start = m.index + m[1]!.length;
    out.push(escapeLittleText(text.slice(last, start)));
    out.push(`{hashtag|\\#|${escapeLittleText(m[2]!)}}`);
    last = start + 1 + m[2]!.length;
  }
  out.push(escapeLittleText(text.slice(last)));
  return out.join("");
}

/**
 * Convert plain user text into LinkedIn commentary.
 * `#word` becomes a real hashtag and `@[Name](urn:li:person:…|urn:li:organization:…)` a real
 * mention; every other reserved character is escaped literally.
 */
export function toCommentary(text: string): string {
  const out: string[] = [];
  let last = 0;
  for (const m of text.matchAll(MENTION)) {
    out.push(hashtags(text.slice(last, m.index)));
    out.push(`@[${escapeLittleText(m[1]!)}](${m[2]})`);
    last = m.index + m[0].length;
  }
  out.push(hashtags(text.slice(last)));
  return out.join("");
}

/** The mention URNs in user text, for reporting back what will be tagged. */
export function mentionsIn(text: string): { name: string; urn: string }[] {
  return [...text.matchAll(MENTION)].map((m) => ({ name: m[1]!, urn: m[2]! }));
}

/** LinkedIn's documented limit for post commentary. */
export const MAX_COMMENTARY_CHARS = 3000;
/** LinkedIn's limit for comment text. */
export const MAX_COMMENT_CHARS = 1250;
