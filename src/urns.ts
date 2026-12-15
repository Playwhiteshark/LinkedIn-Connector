// Parse LinkedIn post and comment references (URNs or linkedin.com URLs) without any API call.
// Self-serve apps cannot read other members' posts, so this is purely syntactic.

export type PostUrn = `urn:li:${"activity" | "share" | "ugcPost"}:${string}`;
export type CommentUrn = `urn:li:comment:(${PostUrn},${string})`;

const POST_URN = /urn:li:(activity|share|ugcPost):(\d+)/;
// Comment URNs appear as urn:li:comment:(urn:li:activity:1,2) in the API and as
// urn:li:comment:(activity:1,2) in linkedin.com URLs (commentUrn / replyUrn query params).
const COMMENT_URN = /urn:li:comment:\((?:urn:li:)?(activity|share|ugcPost):(\d+),(\d+)\)/;

function decodeAll(input: string): string {
  let s = input.trim();
  for (let i = 0; i < 3 && /%[0-9a-f]{2}/i.test(s); i++) {
    try {
      s = decodeURIComponent(s);
    } catch {
      break;
    }
  }
  return s;
}

/** The post a URL or URN refers to, e.g. linkedin.com/posts/name_slug-activity-123-abcd → urn:li:activity:123. */
export function parsePostRef(input: string): PostUrn | null {
  const s = decodeAll(input);
  const comment = COMMENT_URN.exec(s);
  const direct = POST_URN.exec(s);
  if (direct && (!comment || direct.index < comment.index)) return `urn:li:${direct[1] as "activity"}:${direct[2]}`;
  // /posts/<slug>-activity-<id>-<suffix> and /posts/<slug>-ugcPost-<id>-<suffix>
  const slug = /linkedin\.com\/posts\/[^?#]*?-(activity|ugcPost|share)-(\d+)/i.exec(s);
  if (slug) return `urn:li:${normaliseKind(slug[1]!)}:${slug[2]}`;
  if (comment) return `urn:li:${comment[1] as "activity"}:${comment[2]}`;
  return null;
}

/** A comment a URL or URN refers to. For a reply URL (replyUrn=...), the reply itself. */
export function parseCommentRef(input: string): CommentUrn | null {
  const s = decodeAll(input);
  const reply = /replyUrn=([^&#]+)/.exec(s);
  const target = reply ? decodeAll(reply[1]!) : s;
  const m = COMMENT_URN.exec(target);
  if (!m) return null;
  return `urn:li:comment:(urn:li:${m[1] as "activity"}:${m[2]},${m[3]})`;
}

export function commentId(urn: CommentUrn): string {
  return COMMENT_URN.exec(urn)![3]!;
}

export function commentPost(urn: CommentUrn): PostUrn {
  const m = COMMENT_URN.exec(urn)!;
  return `urn:li:${m[1] as "activity"}:${m[2]}`;
}

function normaliseKind(kind: string): "activity" | "share" | "ugcPost" {
  const k = kind.toLowerCase();
  if (k === "ugcpost") return "ugcPost";
  return k === "share" ? "share" : "activity";
}
