// Thin client for the LinkedIn endpoints available to a self-serve app with the
// "Sign In with LinkedIn using OpenID Connect" and "Share on LinkedIn" products.

export const LINKEDIN_SCOPES = ["openid", "profile", "email", "w_member_social"] as const;

export type LinkedInUserInfo = {
  sub: string;
  name?: string;
  given_name?: string;
  family_name?: string;
  email?: string;
  email_verified?: boolean;
  picture?: string;
  locale?: unknown;
};

export class LinkedInError extends Error {
  readonly status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export function authorizationUrl(clientId: string, redirectUri: string, state: string): string {
  const url = new URL("https://www.linkedin.com/oauth/v2/authorization");
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  url.searchParams.set("scope", LINKEDIN_SCOPES.join(" "));
  return url.toString();
}

export async function exchangeCode(
  env: Env,
  code: string,
  redirectUri: string,
): Promise<{ accessToken: string; expiresAt: number; scope: string }> {
  const res = await fetch("https://www.linkedin.com/oauth/v2/accessToken", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: redirectUri,
      client_id: env.LINKEDIN_CLIENT_ID,
      client_secret: env.LINKEDIN_CLIENT_SECRET,
    }),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body.access_token !== "string") {
    throw new LinkedInError(`LinkedIn token exchange failed (${res.status}): ${describe(body)}`, res.status);
  }
  const expiresIn = typeof body.expires_in === "number" ? body.expires_in : 60 * 24 * 3600;
  return {
    accessToken: body.access_token,
    expiresAt: Date.now() + expiresIn * 1000,
    scope: typeof body.scope === "string" ? body.scope : "",
  };
}

export async function getUserInfo(accessToken: string): Promise<LinkedInUserInfo> {
  const res = await fetch("https://api.linkedin.com/v2/userinfo", {
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body.sub !== "string") {
    throw new LinkedInError(`LinkedIn userinfo failed (${res.status}): ${describe(body)}`, res.status);
  }
  return body as LinkedInUserInfo;
}

export class LinkedInClient {
  private readonly accessToken: string;
  private readonly memberSub: string;
  private readonly apiVersion: string;

  constructor(accessToken: string, memberSub: string, apiVersion: string) {
    this.accessToken = accessToken;
    this.memberSub = memberSub;
    this.apiVersion = apiVersion;
  }

  get personUrn(): string {
    return `urn:li:person:${this.memberSub}`;
  }

  private headers(extra: Record<string, string> = {}): Record<string, string> {
    return {
      Authorization: `Bearer ${this.accessToken}`,
      "LinkedIn-Version": this.apiVersion,
      "X-Restli-Protocol-Version": "2.0.0",
      ...extra,
    };
  }

  /** Upload an image and return its `urn:li:image:...`. */
  async uploadImage(bytes: ArrayBuffer, contentType: string): Promise<string> {
    const init = await fetch("https://api.linkedin.com/rest/images?action=initializeUpload", {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ initializeUploadRequest: { owner: this.personUrn } }),
    });
    const initBody = (await init.json().catch(() => ({}))) as { value?: { uploadUrl?: string; image?: string } };
    const uploadUrl = initBody.value?.uploadUrl;
    const imageUrn = initBody.value?.image;
    if (!init.ok || !uploadUrl || !imageUrn) {
      throw new LinkedInError(`LinkedIn image upload init failed (${init.status}): ${describe(initBody)}`, init.status);
    }
    const put = await fetch(uploadUrl, {
      method: "PUT",
      headers: { Authorization: `Bearer ${this.accessToken}`, "Content-Type": contentType },
      body: bytes,
    });
    if (!put.ok) {
      throw new LinkedInError(`LinkedIn image upload failed (${put.status}): ${await put.text().catch(() => "")}`, put.status);
    }
    return imageUrn;
  }

  /**
   * Upload a video (multipart, 4 MB parts as LinkedIn instructs) and return its `urn:li:video:...`.
   * Optional thumbnail image and SRT captions are uploaded to the URLs LinkedIn returns.
   */
  async uploadVideo(
    bytes: ArrayBuffer,
    extras: { thumbnail?: { bytes: ArrayBuffer; type: string }; captionsSrt?: ArrayBuffer } = {},
  ): Promise<string> {
    const init = await fetch("https://api.linkedin.com/rest/videos?action=initializeUpload", {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({
        initializeUploadRequest: {
          owner: this.personUrn,
          fileSizeBytes: bytes.byteLength,
          uploadCaptions: Boolean(extras.captionsSrt),
          uploadThumbnail: Boolean(extras.thumbnail),
        },
      }),
    });
    const initBody = (await init.json().catch(() => ({}))) as {
      value?: {
        video?: string;
        uploadToken?: string;
        uploadInstructions?: { uploadUrl: string; firstByte: number; lastByte: number }[];
        thumbnailUploadUrl?: string;
        captionsUploadUrl?: string;
      };
    };
    const v = initBody.value;
    if (!init.ok || !v?.video || !v.uploadInstructions?.length) {
      throw new LinkedInError(`LinkedIn video upload init failed (${init.status}): ${describe(initBody)}`, init.status);
    }
    const partIds: string[] = [];
    for (const part of v.uploadInstructions) {
      const put = await fetch(part.uploadUrl, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: bytes.slice(part.firstByte, part.lastByte + 1),
      });
      const etag = put.headers.get("etag");
      if (!put.ok || !etag) {
        throw new LinkedInError(`LinkedIn video part upload failed (${put.status}) at bytes ${part.firstByte}-${part.lastByte}.`, put.status);
      }
      partIds.push(etag);
    }
    const fin = await fetch("https://api.linkedin.com/rest/videos?action=finalizeUpload", {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ finalizeUploadRequest: { video: v.video, uploadToken: v.uploadToken ?? "", uploadedPartIds: partIds } }),
    });
    if (!fin.ok) {
      throw new LinkedInError(`LinkedIn video finalize failed (${fin.status}): ${describe(await readError(fin))}`, fin.status);
    }
    if (extras.thumbnail && v.thumbnailUploadUrl) {
      await this.putTo(v.thumbnailUploadUrl, extras.thumbnail.bytes, extras.thumbnail.type, "thumbnail");
    }
    if (extras.captionsSrt && v.captionsUploadUrl) {
      await this.putTo(v.captionsUploadUrl, extras.captionsSrt, "application/octet-stream", "captions");
    }
    return v.video;
  }

  /** Wait (briefly) until LinkedIn has processed a video; returns the last status seen. */
  async waitForVideo(urn: string, timeoutMs = 20_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    let status = "UNKNOWN";
    while (Date.now() < deadline) {
      const res = await fetch(`https://api.linkedin.com/rest/videos/${encodeURIComponent(urn)}`, { headers: this.headers() });
      const body = (await res.json().catch(() => ({}))) as { status?: string };
      status = body.status ?? `HTTP_${res.status}`;
      if (status === "AVAILABLE" || status === "PROCESSING_FAILED" || !res.ok) return status;
      await new Promise((r) => setTimeout(r, 2000));
    }
    return status;
  }

  /** Upload a PDF/PPT/PPTX/DOC/DOCX and return its `urn:li:document:...`. */
  async uploadDocument(bytes: ArrayBuffer): Promise<string> {
    const init = await fetch("https://api.linkedin.com/rest/documents?action=initializeUpload", {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify({ initializeUploadRequest: { owner: this.personUrn } }),
    });
    const initBody = (await init.json().catch(() => ({}))) as { value?: { uploadUrl?: string; document?: string } };
    const { uploadUrl, document } = initBody.value ?? {};
    if (!init.ok || !uploadUrl || !document) {
      throw new LinkedInError(`LinkedIn document upload init failed (${init.status}): ${describe(initBody)}`, init.status);
    }
    await this.putTo(uploadUrl, bytes, "application/octet-stream", "document", true);
    return document;
  }

  private async putTo(url: string, bytes: ArrayBuffer, contentType: string, what: string, auth = false): Promise<void> {
    const put = await fetch(url, {
      method: "PUT",
      headers: { ...(auth ? { Authorization: `Bearer ${this.accessToken}` } : {}), "Content-Type": contentType },
      body: bytes,
    });
    if (!put.ok) {
      throw new LinkedInError(`LinkedIn ${what} upload failed (${put.status}): ${await put.text().catch(() => "")}`, put.status);
    }
  }

  async createPost(post: {
    commentary: string;
    visibility: "PUBLIC" | "CONNECTIONS";
    content?: PostContent;
    reshareOf?: string;
  }): Promise<string> {
    const body: Record<string, unknown> = {
      author: this.personUrn,
      commentary: post.commentary,
      visibility: post.visibility,
      distribution: { feedDistribution: "MAIN_FEED", targetEntities: [], thirdPartyDistributionChannels: [] },
      lifecycleState: "PUBLISHED",
      isReshareDisabledByAuthor: false,
    };
    const c = post.content;
    if (c?.kind === "image") {
      body.content = { media: { id: c.urn, ...(c.altText ? { altText: c.altText } : {}) } };
    } else if (c?.kind === "multiImage") {
      body.content = { multiImage: { images: c.images.map((i) => ({ id: i.urn, ...(i.altText ? { altText: i.altText } : {}) })) } };
    } else if (c?.kind === "video" || c?.kind === "document") {
      body.content = { media: { id: c.urn, ...(c.title ? { title: c.title } : {}) } };
    } else if (c?.kind === "article") {
      const article: Record<string, string> = { source: c.source };
      if (c.title) article.title = c.title;
      if (c.description) article.description = c.description;
      body.content = { article };
    }
    if (post.reshareOf) body.reshareContext = { parent: post.reshareOf };
    const res = await fetch("https://api.linkedin.com/rest/posts", {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json" }),
      body: JSON.stringify(body),
    });
    if (res.status !== 201 && !res.ok) {
      throw new LinkedInError(`LinkedIn post creation failed (${res.status}): ${describe(await readError(res))}`, res.status);
    }
    const urn = res.headers.get("x-restli-id") ?? res.headers.get("x-linkedin-id");
    if (!urn) throw new LinkedInError("LinkedIn accepted the post but returned no post id.", res.status);
    return urn;
  }

  /** Replace the text of one of the member's published posts (media cannot be changed). */
  async editPost(urn: string, commentary: string): Promise<void> {
    const res = await fetch(`https://api.linkedin.com/rest/posts/${encodeURIComponent(urn)}`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json", "X-RestLi-Method": "PARTIAL_UPDATE" }),
      body: JSON.stringify({ patch: { $set: { commentary } } }),
    });
    if (res.status !== 204 && !res.ok) {
      throw new LinkedInError(`LinkedIn post edit failed (${res.status}): ${describe(await readError(res))}`, res.status);
    }
  }

  async deletePost(urn: string): Promise<void> {
    const res = await fetch(`https://api.linkedin.com/rest/posts/${encodeURIComponent(urn)}`, {
      method: "DELETE",
      headers: this.headers({ "X-RestLi-Method": "DELETE" }),
    });
    if (res.status !== 204 && !res.ok) {
      throw new LinkedInError(`LinkedIn post deletion failed (${res.status}): ${describe(await readError(res))}`, res.status);
    }
  }

  // Comments and reactions: LinkedIn's versioned /rest/ endpoints return 403 partnerApi… for self-serve apps
  // (they need the Community Management API). So each call tries /rest first (works for approved apps and
  // keeps working if /v2 is retired) and falls back to the legacy unversioned /v2 endpoints on that 403.
  private v2Headers(extra: Record<string, string> = {}): Record<string, string> {
    return { Authorization: `Bearer ${this.accessToken}`, "X-Restli-Protocol-Version": "2.0.0", ...extra };
  }

  /** Comment on a post, or reply to a comment when `parentComment` is given. */
  async createComment(post: string, text: string, parentComment?: string): Promise<{ urn: string; route: Route }> {
    const target = encodeURIComponent(parentComment ?? post);
    const body = JSON.stringify({
      actor: this.personUrn,
      object: post,
      message: { text },
      ...(parentComment ? { parentComment } : {}),
    });
    return this.withFallback("comment", [
      ["rest", () => fetch(`https://api.linkedin.com/rest/socialActions/${target}/comments`, { method: "POST", headers: this.headers({ "Content-Type": "application/json" }), body })],
      ["v2", () => fetch(`https://api.linkedin.com/v2/socialActions/${target}/comments`, { method: "POST", headers: this.v2Headers({ "Content-Type": "application/json" }), body })],
    ], async (res) => {
      const json = (await res.clone().json().catch(() => ({}))) as Record<string, unknown>;
      const urn = json.$URN ?? json.commentUrn ?? res.headers.get("x-restli-id") ?? json.id;
      return typeof urn === "string" ? urn : String(urn ?? "");
    });
  }

  async deleteComment(post: string, commentId: string): Promise<Route> {
    const path = `socialActions/${encodeURIComponent(post)}/comments/${encodeURIComponent(commentId)}?actor=${encodeURIComponent(this.personUrn)}`;
    const { route } = await this.withFallback("comment deletion", [
      ["rest", () => fetch(`https://api.linkedin.com/rest/${path}`, { method: "DELETE", headers: this.headers({ "X-RestLi-Method": "DELETE" }) })],
      ["v2", () => fetch(`https://api.linkedin.com/v2/${path}`, { method: "DELETE", headers: this.v2Headers() })],
    ]);
    return route;
  }

  async react(root: string, reactionType: ReactionType): Promise<Route> {
    const actor = encodeURIComponent(this.personUrn);
    const body = JSON.stringify({ root, reactionType });
    const attempts: Attempt[] = [
      ["rest", () => fetch(`https://api.linkedin.com/rest/reactions?actor=${actor}`, { method: "POST", headers: this.headers({ "Content-Type": "application/json" }), body })],
      ["v2", () => fetch(`https://api.linkedin.com/v2/reactions?actor=${actor}`, { method: "POST", headers: this.v2Headers({ "Content-Type": "application/json" }), body })],
    ];
    if (reactionType === "LIKE") {
      attempts.push(["v2-likes", () => fetch(`https://api.linkedin.com/v2/socialActions/${encodeURIComponent(root)}/likes`, {
        method: "POST",
        headers: this.v2Headers({ "Content-Type": "application/json" }),
        body: JSON.stringify({ actor: this.personUrn, object: root }),
      })]);
    }
    const { route } = await this.withFallback("reaction", attempts);
    return route;
  }

  async removeReaction(root: string): Promise<Route> {
    const key = `(actor:${encodeURIComponent(this.personUrn)},entity:${encodeURIComponent(root)})`;
    const { route } = await this.withFallback("reaction removal", [
      ["rest", () => fetch(`https://api.linkedin.com/rest/reactions/${key}`, { method: "DELETE", headers: this.headers({ "X-RestLi-Method": "DELETE" }) })],
      ["v2", () => fetch(`https://api.linkedin.com/v2/reactions/${key}`, { method: "DELETE", headers: this.v2Headers() })],
      ["v2-likes", () => fetch(`https://api.linkedin.com/v2/socialActions/${encodeURIComponent(root)}/likes/${encodeURIComponent(this.personUrn)}?actor=${encodeURIComponent(this.personUrn)}`, { method: "DELETE", headers: this.v2Headers() })],
    ]);
    return route;
  }

  /**
   * Try each route in order. A route that LinkedIn refuses as partner-only (403) or doesn't know (404/405/410)
   * falls through to the next one; any other failure stops. The last refusal is thrown if none succeed.
   */
  private async withFallback<T = undefined>(
    what: string,
    attempts: Attempt[],
    read?: (res: Response) => Promise<T>,
  ): Promise<{ urn: T; route: Route }> {
    let last: LinkedInError | undefined;
    for (const [route, call] of attempts) {
      const res = await call();
      if (res.ok) return { urn: (read ? await read(res) : undefined) as T, route };
      const error = new LinkedInError(`LinkedIn ${what} failed on ${route} (${res.status}): ${describe(await readError(res))}`, res.status);
      if (!isPartnerGate(error) && ![404, 405, 410].includes(res.status)) throw error;
      last = error;
    }
    throw last ?? new LinkedInError(`LinkedIn ${what} failed.`, 0);
  }
}

export type Route = "rest" | "v2" | "v2-likes";
type Attempt = [Route, () => Promise<Response>];

export const REACTION_TYPES = ["LIKE", "PRAISE", "EMPATHY", "INTEREST", "APPRECIATION", "ENTERTAINMENT"] as const;
export type ReactionType = (typeof REACTION_TYPES)[number];

export type PostContent =
  | { kind: "article"; source: string; title?: string; description?: string }
  | { kind: "image"; urn: string; altText?: string }
  | { kind: "multiImage"; images: { urn: string; altText?: string }[] }
  | { kind: "video"; urn: string; title?: string }
  | { kind: "document"; urn: string; title?: string };

/** True when LinkedIn refused because the endpoint needs partner-only API access. */
export function isPartnerGate(error: unknown): boolean {
  return error instanceof LinkedInError && error.status === 403 && /partnerApi|not enough permissions/i.test(error.message);
}

async function readError(res: Response): Promise<unknown> {
  const text = await res.text().catch(() => "");
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export function postUrl(urn: string): string {
  return `https://www.linkedin.com/feed/update/${urn}/`;
}

function describe(body: unknown): string {
  if (typeof body === "string") return body.slice(0, 500);
  if (body && typeof body === "object") {
    const o = body as Record<string, unknown>;
    const msg = o.message ?? o.error_description ?? o.error;
    if (typeof msg === "string") return msg;
    return JSON.stringify(body).slice(0, 500);
  }
  return "no details";
}
