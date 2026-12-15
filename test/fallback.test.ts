import { test } from "node:test";
import assert from "node:assert/strict";

import { LinkedInClient, LinkedInError } from "../src/linkedin-api.ts";

type Call = { url: string; method: string };

function mockFetch(responses: Response[]): Call[] {
  const calls: Call[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), method: init?.method ?? "GET" });
    const next = responses.shift();
    if (!next) throw new Error("unexpected fetch");
    return next;
  }) as typeof fetch;
  return calls;
}

const partner403 = () => new Response(JSON.stringify({ message: "Not enough permissions to access: partnerApiSocialActions.CREATE.20261101", status: 403 }), { status: 403 });
const li = () => new LinkedInClient("token", "abc", "202610");

test("comments try /rest first and fall back to /v2 on a partner-only 403", async () => {
  const calls = mockFetch([partner403(), new Response(JSON.stringify({ $URN: "urn:li:comment:(urn:li:activity:1,2)" }), { status: 201 })]);
  const result = await li().createComment("urn:li:activity:1", "hi");
  assert.deepEqual(result, { urn: "urn:li:comment:(urn:li:activity:1,2)", route: "v2" });
  assert.match(calls[0]!.url, /\/rest\/socialActions\/urn%3Ali%3Aactivity%3A1\/comments$/);
  assert.match(calls[1]!.url, /\/v2\/socialActions\//);
});

test("comments use /rest when it works", async () => {
  const calls = mockFetch([new Response("{}", { status: 201, headers: { "x-restli-id": "urn:li:comment:(urn:li:activity:1,9)" } })]);
  assert.equal((await li().createComment("urn:li:activity:1", "hi")).route, "rest");
  assert.equal(calls.length, 1);
});

test("a non-partner error stops without trying other routes", async () => {
  const calls = mockFetch([new Response(JSON.stringify({ message: "Comment text too long" }), { status: 422 })]);
  await assert.rejects(li().createComment("urn:li:activity:1", "hi"), (e: unknown) => e instanceof LinkedInError && e.status === 422);
  assert.equal(calls.length, 1);
});

test("LIKE falls through rest, v2 reactions, then v2 likes", async () => {
  const calls = mockFetch([partner403(), partner403(), new Response(null, { status: 201 })]);
  assert.equal(await li().react("urn:li:activity:1", "LIKE"), "v2-likes");
  assert.deepEqual(calls.map((c) => c.url.split("?")[0]!.replace("https://api.linkedin.com", "")), [
    "/rest/reactions",
    "/v2/reactions",
    "/v2/socialActions/urn%3Ali%3Aactivity%3A1/likes",
  ]);
});

test("other reactions stop after the two reaction routes and report partner-only", async () => {
  mockFetch([partner403(), partner403()]);
  await assert.rejects(li().react("urn:li:activity:1", "PRAISE"), (e: unknown) => e instanceof LinkedInError && e.status === 403);
});
