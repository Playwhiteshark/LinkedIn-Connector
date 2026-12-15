import { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import type { GrantProps } from "./auth-handler.ts";
import { isPartnerGate, LinkedInClient, LinkedInError, type PostContent, postUrl, REACTION_TYPES } from "./linkedin-api.ts";
import { MAX_COMMENT_CHARS, MAX_COMMENTARY_CHARS, mentionsIn, toCommentary } from "./little-text.ts";
import { commentId, commentPost, parseCommentRef, parsePostRef } from "./urns.ts";

const MB = 1024 * 1024;
const MAX_IMAGE_BYTES = 8 * MB;
// LinkedIn accepts larger videos, but the Worker holds the whole file in memory (128 MB limit).
const MAX_VIDEO_BYTES = 100 * MB;
const MAX_DOCUMENT_BYTES = 100 * MB;
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif"] as const;
const DOCUMENT_TYPES: Record<string, string> = {
  pdf: "application/pdf",
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};
const DAY_MS = 24 * 3600 * 1000;

type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (value: unknown): Result => ({ content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] });
const fail = (text: string): Result => ({ isError: true, content: [{ type: "text", text }] });

const RECONNECT =
  "LinkedIn access for this connector has expired or was revoked. Ask the user to disconnect and reconnect the LinkedIn Connector in their assistant's connector settings (LinkedIn tokens last 60 days).";
const PARTNER_ONLY =
  "LinkedIn refused this because it is reserved for apps approved for LinkedIn's Community Management API (a partner programme). This self-serve connector cannot do it; the user can do it in the LinkedIn app instead.";

const APPROVAL = "Only call this after showing the user exactly what will be published and getting their explicit approval; set the confirm field to true only then.";

const postRef = z.string().min(1).describe("The post: a linkedin.com post URL (…/posts/…-activity-123… or …/feed/update/urn:li:activity:123/) or a URN (urn:li:activity:…, urn:li:share:…, urn:li:ugcPost:…).");

const mediaSource = {
  url: z.url().optional().describe("Public https URL of the file."),
  base64: z.string().optional().describe("Base64 file bytes, used instead of url."),
  mime_type: z.string().optional().describe("MIME type, required with base64."),
};

export function registerTools(server: McpServer, env: Env, getProps: () => GrantProps | null): void {
  const client = (): LinkedInClient | Result => {
    const props = getProps();
    if (!props) return fail("Not authenticated.");
    if (Date.now() >= props.expiresAt) return fail(RECONNECT);
    return new LinkedInClient(props.accessToken, props.sub, env.LINKEDIN_API_VERSION);
  };

  const run = async (fn: (li: LinkedInClient) => Promise<Result>): Promise<Result> => {
    const li = client();
    if (!(li instanceof LinkedInClient)) return li;
    try {
      return await fn(li);
    } catch (error) {
      if (isPartnerGate(error)) return fail(`${PARTNER_ONLY}\n\nLinkedIn said: ${(error as Error).message}`);
      if (error instanceof LinkedInError) {
        if (error.status === 401) return fail(RECONNECT);
        return fail(error.message);
      }
      return fail(error instanceof Error ? error.message : String(error));
    }
  };

  server.registerTool(
    "linkedin_whoami",
    {
      title: "LinkedIn account",
      description: "Show which LinkedIn member this connector acts as, what it can do, and when its LinkedIn access expires.",
      inputSchema: z.object({}),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () => {
      const props = getProps();
      if (!props) return fail("Not authenticated.");
      return ok({
        name: props.name,
        memberUrn: `urn:li:person:${props.sub}`,
        linkedinAccessExpires: new Date(props.expiresAt).toISOString(),
        daysLeft: Math.floor((props.expiresAt - Date.now()) / DAY_MS),
        scopes: props.scope,
        capabilities: [
          "publish posts: text, link card, 1–20 images with alt text, a video (with optional thumbnail and captions) or a PDF/PowerPoint/Word document carousel",
          "#hashtags and @[Name](urn:li:person:…|urn:li:organization:…) mentions in post text",
          "PUBLIC or CONNECTIONS visibility",
          "repost someone's post with your own commentary",
          "edit the text of your own post",
          "comment on a post, reply to a comment, delete your own comment (current endpoint first, legacy /v2 fallback)",
          "delete your own posts",
        ],
        likelyBlocked: "Reactions (like, celebrate…) are partner-only on LinkedIn's current endpoint; the tool falls back to legacy /v2 routes and says so if all refuse.",
        notAvailable: "Reading the feed, other people's posts, comments or analytics, looking up a member's URN by name, and editing profile fields are not available through LinkedIn's self-serve API.",
      });
    },
  );

  server.registerTool(
    "linkedin_resolve_post",
    {
      title: "Resolve a LinkedIn post or comment link",
      description: "Turn a linkedin.com post or comment URL into its URN(s). Purely local parsing; reads nothing from LinkedIn. Use it to check a target before commenting, reacting or resharing.",
      inputSchema: z.object({ ref: z.string().min(1).describe("A linkedin.com URL or URN.") }),
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ ref }) => {
      const post = parsePostRef(ref);
      const comment = parseCommentRef(ref);
      if (!post && !comment) {
        return fail("No post or comment id found. Open the post on LinkedIn, use … → Copy link to post, and pass that URL. Profile links (…/in/…/recent-activity/) don't identify a single post.");
      }
      return ok({ postUrn: post, commentUrn: comment, url: post ? postUrl(post) : undefined });
    },
  );

  server.registerTool(
    "linkedin_create_post",
    {
      title: "Publish a LinkedIn post",
      description: [
        "Publish a post to the user's own LinkedIn feed, as the user. This is immediate and visible to others.",
        APPROVAL,
        "Write plain text: #hashtags become real hashtags; @[Exact Name](urn:li:person:<id>) or @[Exact Company Name](urn:li:organization:<id>) becomes a mention (the URN must be known: LinkedIn offers self-serve apps no people search); all other characters are escaped automatically.",
        "Attach at most one of: link, image, images (2–20), video, document. reshare_of reposts another post with this text as commentary and takes no attachment.",
      ].join(" "),
      inputSchema: z.object({
        text: z.string().max(MAX_COMMENTARY_CHARS).default("").describe("Post body (may be empty only for a reshare)."),
        visibility: z.enum(["PUBLIC", "CONNECTIONS"]).default("PUBLIC"),
        link: z.object({
          url: z.url(),
          title: z.string().max(400).optional(),
          description: z.string().max(4086).optional(),
        }).optional().describe("Article/link card."),
        image: z.object({ ...mediaSource, alt_text: z.string().max(4086).optional() }).optional().describe("A single JPEG, PNG or GIF (≤ 8 MB)."),
        images: z.array(z.object({ ...mediaSource, alt_text: z.string().max(4086).optional() })).min(2).max(20).optional()
          .describe("2–20 JPEG/PNG/GIF images (≤ 8 MB each), shown as a gallery, each with optional alt text."),
        video: z.object({
          url: z.url().describe("Public https URL of an MP4 (≤ 100 MB through this connector)."),
          title: z.string().max(400).optional(),
          thumbnail_url: z.url().optional().describe("Optional JPEG/PNG thumbnail."),
          captions_srt_url: z.url().optional().describe("Optional SRT captions file."),
        }).optional(),
        document: z.object({
          ...mediaSource,
          title: z.string().min(1).max(400).describe("Shown above the carousel, e.g. the file name."),
        }).optional().describe("PDF, PPT/PPTX or DOC/DOCX (≤ 100 MB, ≤ 300 pages), shown as a swipeable carousel."),
        reshare_of: postRef.optional().describe("Repost this post with the text above as your commentary."),
        confirm_publish: z.literal(true).describe("Must be true, meaning the user explicitly approved publishing this exact post."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) =>
      run(async (li) => {
        const attachments = [input.link, input.image, input.images, input.video, input.document].filter(Boolean).length;
        if (attachments > 1) return fail("Attach only one of link, image, images, video or document.");
        if (input.reshare_of && attachments) return fail("A reshare cannot carry its own attachment.");
        if (!input.text.trim() && !input.reshare_of) return fail("Post text is empty.");
        const commentary = toCommentary(input.text);
        if (commentary.length > MAX_COMMENTARY_CHARS) {
          return fail(`Post is too long after formatting (${commentary.length}/${MAX_COMMENTARY_CHARS} characters).`);
        }

        let reshareOf: string | undefined;
        if (input.reshare_of) {
          const parent = parsePostRef(input.reshare_of);
          if (!parent) return fail("reshare_of is not a recognisable LinkedIn post URL or URN.");
          reshareOf = parent;
        }

        let content: PostContent | undefined;
        if (input.link) {
          content = { kind: "article", source: input.link.url, ...(input.link.title ? { title: input.link.title } : {}), ...(input.link.description ? { description: input.link.description } : {}) };
        } else if (input.image) {
          const f = await loadFile(input.image, { maxBytes: MAX_IMAGE_BYTES, types: IMAGE_TYPES, what: "Image" });
          if ("error" in f) return fail(f.error);
          content = { kind: "image", urn: await li.uploadImage(f.bytes, f.type), ...(input.image.alt_text ? { altText: input.image.alt_text } : {}) };
        } else if (input.images) {
          const images: { urn: string; altText?: string }[] = [];
          for (const [i, img] of input.images.entries()) {
            const f = await loadFile(img, { maxBytes: MAX_IMAGE_BYTES, types: IMAGE_TYPES, what: `Image ${i + 1}` });
            if ("error" in f) return fail(f.error);
            images.push({ urn: await li.uploadImage(f.bytes, f.type), ...(img.alt_text ? { altText: img.alt_text } : {}) });
          }
          content = { kind: "multiImage", images };
        } else if (input.video) {
          const f = await loadFile({ url: input.video.url }, { maxBytes: MAX_VIDEO_BYTES, what: "Video" });
          if ("error" in f) return fail(f.error);
          let thumbnail: { bytes: ArrayBuffer; type: string } | undefined;
          if (input.video.thumbnail_url) {
            const t = await loadFile({ url: input.video.thumbnail_url }, { maxBytes: MAX_IMAGE_BYTES, types: ["image/jpeg", "image/png"], what: "Thumbnail" });
            if ("error" in t) return fail(t.error);
            thumbnail = t;
          }
          let captionsSrt: ArrayBuffer | undefined;
          if (input.video.captions_srt_url) {
            const c = await loadFile({ url: input.video.captions_srt_url }, { maxBytes: MB, what: "Captions" });
            if ("error" in c) return fail(c.error);
            captionsSrt = c.bytes;
          }
          const urn = await li.uploadVideo(f.bytes, { ...(thumbnail ? { thumbnail } : {}), ...(captionsSrt ? { captionsSrt } : {}) });
          const status = await li.waitForVideo(urn);
          if (status === "PROCESSING_FAILED") return fail(`LinkedIn could not process the video (${urn}).`);
          content = { kind: "video", urn, ...(input.video.title ? { title: input.video.title } : {}) };
        } else if (input.document) {
          const f = await loadFile(input.document, { maxBytes: MAX_DOCUMENT_BYTES, what: "Document", document: true });
          if ("error" in f) return fail(f.error);
          content = { kind: "document", urn: await li.uploadDocument(f.bytes), title: input.document.title };
        }

        const urn = await li.createPost({ commentary, visibility: input.visibility, ...(content ? { content } : {}), ...(reshareOf ? { reshareOf } : {}) });
        return ok({
          published: true,
          postUrn: urn,
          url: postUrl(urn),
          visibility: input.visibility,
          attachment: content?.kind ?? (reshareOf ? "reshare" : "none"),
          ...(reshareOf ? { resharedPost: reshareOf } : {}),
          mentions: mentionsIn(input.text),
        });
      }),
  );

  server.registerTool(
    "linkedin_edit_post",
    {
      title: "Edit a LinkedIn post's text",
      description: `Replace the text of one of the user's own published posts (media, link and visibility stay as they are). ${APPROVAL} Same text rules as linkedin_create_post.`,
      inputSchema: z.object({
        post: postRef,
        text: z.string().min(1).max(MAX_COMMENTARY_CHARS),
        confirm_edit: z.literal(true).describe("Must be true, meaning the user approved this exact new text."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (input) =>
      run(async (li) => {
        const urn = parsePostRef(input.post);
        if (!urn || urn.startsWith("urn:li:activity:")) {
          return fail("Editing needs the post's urn:li:share:… or urn:li:ugcPost:… (as returned by linkedin_create_post), not an activity id.");
        }
        const commentary = toCommentary(input.text);
        if (commentary.length > MAX_COMMENTARY_CHARS) return fail(`Text is too long after formatting (${commentary.length}/${MAX_COMMENTARY_CHARS}).`);
        await li.editPost(urn, commentary);
        return ok({ edited: true, postUrn: urn, url: postUrl(urn), mentions: mentionsIn(input.text) });
      }),
  );

  server.registerTool(
    "linkedin_delete_post",
    {
      title: "Delete a LinkedIn post",
      description: "Permanently delete one of the user's own LinkedIn posts by its URN (urn:li:share:… or urn:li:ugcPost:…, as returned by linkedin_create_post or shown in the post's URL). Cannot be undone; only call after the user explicitly confirms, then set confirm_delete to true.",
      inputSchema: z.object({
        post_urn: z.string().regex(/^urn:li:(share|ugcPost):\d+$/, "Expected urn:li:share:<id> or urn:li:ugcPost:<id>"),
        confirm_delete: z.literal(true),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (input) =>
      run(async (li) => {
        await li.deletePost(input.post_urn);
        return ok({ deleted: true, postUrn: input.post_urn });
      }),
  );

  server.registerTool(
    "linkedin_comment",
    {
      title: "Comment on a LinkedIn post",
      description: [
        "Post a comment as the user. If target is a comment (a URN or a link copied from a comment, containing commentUrn/replyUrn), this replies to that comment; otherwise it comments on the post.",
        APPROVAL,
        "Plain text only (no mentions or images in comments).",
      ].join(" "),
      inputSchema: z.object({
        target: z.string().min(1).describe("Post or comment: linkedin.com URL or URN."),
        text: z.string().min(1).max(MAX_COMMENT_CHARS),
        confirm_publish: z.literal(true).describe("Must be true, meaning the user approved this exact comment."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async (input) =>
      run(async (li) => {
        const parent = parseCommentRef(input.target);
        const post = parent ? commentPost(parent) : parsePostRef(input.target);
        if (!post) return fail("target is not a recognisable LinkedIn post or comment URL/URN. Use … → Copy link to post on LinkedIn.");
        const { urn, route } = await li.createComment(post, input.text, parent ?? undefined);
        return ok({ commented: true, post, ...(parent ? { replyTo: parent } : {}), commentUrn: urn || undefined, url: postUrl(post), route });
      }),
  );

  server.registerTool(
    "linkedin_delete_comment",
    {
      title: "Delete a LinkedIn comment",
      description: "Delete one of the user's own comments by its comment URN (as returned by linkedin_comment) or a link copied from the comment. Cannot be undone; only call after the user confirms, then set confirm_delete to true.",
      inputSchema: z.object({
        comment: z.string().min(1).describe("urn:li:comment:(urn:li:activity:…,…) or a comment link."),
        confirm_delete: z.literal(true),
      }),
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async (input) =>
      run(async (li) => {
        const urn = parseCommentRef(input.comment);
        if (!urn) return fail("Not a recognisable comment URN or link.");
        const route = await li.deleteComment(commentPost(urn), commentId(urn));
        return ok({ deleted: true, commentUrn: urn, route });
      }),
  );

  server.registerTool(
    "linkedin_react",
    {
      title: "React to a LinkedIn post or comment",
      description: `Add the user's reaction to a post or comment, or remove it with reaction "REMOVE". LIKE=Like, PRAISE=Celebrate, EMPATHY=Love, INTEREST=Insightful, APPRECIATION=Support, ENTERTAINMENT=Funny. ${APPROVAL} Tries LinkedIn's current endpoint, then the legacy /v2 ones (LIKE has one extra legacy route); if all refuse, the tool says reactions are partner-only.`,
      inputSchema: z.object({
        target: z.string().min(1).describe("Post or comment: linkedin.com URL or URN."),
        reaction: z.enum([...REACTION_TYPES, "REMOVE"]).default("LIKE"),
        confirm: z.literal(true).describe("Must be true, meaning the user approved this reaction."),
      }),
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async (input) =>
      run(async (li) => {
        const root = parseCommentRef(input.target) ?? parsePostRef(input.target);
        if (!root) return fail("target is not a recognisable LinkedIn post or comment URL/URN.");
        if (input.reaction === "REMOVE") {
          const route = await li.removeReaction(root);
          return ok({ removed: true, target: root, route });
        }
        const route = await li.react(root, input.reaction);
        return ok({ reacted: input.reaction, target: root, route });
      }),
  );
}

type FileSource = { url?: string | undefined; base64?: string | undefined; mime_type?: string | undefined };

async function loadFile(
  src: FileSource,
  opts: { maxBytes: number; what: string; types?: readonly string[]; document?: boolean },
): Promise<{ bytes: ArrayBuffer; type: string } | { error: string }> {
  const tooBig = { error: `${opts.what} is larger than ${Math.round(opts.maxBytes / MB)} MB.` };
  const check = (type: string, name: string): string | { error: string } => {
    if (opts.document) {
      const ext = /\.([a-z]{3,4})(?:$|[?#])/i.exec(name)?.[1]?.toLowerCase();
      const known = Object.values(DOCUMENT_TYPES).includes(type) ? type : ext && DOCUMENT_TYPES[ext];
      return known || { error: `${opts.what} must be PDF, PPT/PPTX or DOC/DOCX (got "${type || "unknown"}").` };
    }
    if (opts.types && !opts.types.includes(type)) return { error: `${opts.what} type "${type || "unknown"}" is not supported; use ${opts.types.join(", ")}.` };
    return type || "application/octet-stream";
  };
  if (src.base64) {
    if (!src.mime_type) return { error: `mime_type is required with base64 ${opts.what.toLowerCase()} data.` };
    const type = check(src.mime_type.toLowerCase(), "");
    if (typeof type !== "string") return type;
    let bin: string;
    try {
      bin = atob(src.base64.replace(/^data:[^,]*,/, "").replace(/\s+/g, ""));
    } catch {
      return { error: `${opts.what} base64 is not valid.` };
    }
    if (bin.length > opts.maxBytes) return tooBig;
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return { bytes: bytes.buffer, type };
  }
  if (!src.url) return { error: `Provide a url or base64 for the ${opts.what.toLowerCase()}.` };
  if (!src.url.startsWith("https://")) return { error: `${opts.what} url must be https.` };
  const res = await fetch(src.url, { redirect: "follow" });
  if (!res.ok) return { error: `Could not download ${opts.what.toLowerCase()} (${res.status}).` };
  const type = check((res.headers.get("Content-Type") ?? "").split(";")[0]!.trim().toLowerCase(), src.url);
  if (typeof type !== "string") return type;
  if (Number(res.headers.get("Content-Length") ?? "0") > opts.maxBytes) return tooBig;
  const bytes = await res.arrayBuffer();
  if (bytes.byteLength > opts.maxBytes) return tooBig;
  return { bytes, type };
}
