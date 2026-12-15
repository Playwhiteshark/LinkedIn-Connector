import { test } from "node:test";
import assert from "node:assert/strict";

import { commentId, commentPost, parseCommentRef, parsePostRef } from "../src/urns.ts";

test("post URNs pass through", () => {
  assert.equal(parsePostRef("urn:li:activity:7401234567890123456"), "urn:li:activity:7401234567890123456");
  assert.equal(parsePostRef("urn:li:share:123"), "urn:li:share:123");
  assert.equal(parsePostRef("urn:li:ugcPost:456"), "urn:li:ugcPost:456");
});

test("feed/update URLs, plain and encoded", () => {
  assert.equal(parsePostRef("https://www.linkedin.com/feed/update/urn:li:activity:7401234567890123456/"), "urn:li:activity:7401234567890123456");
  assert.equal(parsePostRef("https://www.linkedin.com/feed/update/urn%3Ali%3AugcPost%3A99/?utm_source=x"), "urn:li:ugcPost:99");
});

test("posts/ share links", () => {
  assert.equal(
    parsePostRef("https://www.linkedin.com/posts/rufusgsmith_robotics-ai-activity-7401234567890123456-AbCd?utm_source=share"),
    "urn:li:activity:7401234567890123456",
  );
  assert.equal(parsePostRef("https://www.linkedin.com/posts/someone_title-ugcPost-7401-xYz"), "urn:li:ugcPost:7401");
});

test("profile activity pages are not a single post", () => {
  assert.equal(parsePostRef("https://www.linkedin.com/in/rufusgsmith/recent-activity/all/"), null);
  assert.equal(parseCommentRef("https://www.linkedin.com/in/rufusgsmith/"), null);
});

test("comment URNs in API and URL forms", () => {
  const api = "urn:li:comment:(urn:li:activity:111,222)";
  assert.equal(parseCommentRef(api), api);
  assert.equal(
    parseCommentRef("https://www.linkedin.com/feed/update/urn:li:activity:111/?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A111%2C222%29"),
    api,
  );
  assert.equal(commentId(api), "222");
  assert.equal(commentPost(api), "urn:li:activity:111");
});

test("reply links target the reply, and the post is still found", () => {
  const url = "https://www.linkedin.com/feed/update/urn:li:activity:111/?commentUrn=urn%3Ali%3Acomment%3A%28activity%3A111%2C222%29&replyUrn=urn%3Ali%3Acomment%3A%28activity%3A111%2C333%29";
  assert.equal(parseCommentRef(url), "urn:li:comment:(urn:li:activity:111,333)");
  assert.equal(parsePostRef(url), "urn:li:activity:111");
});

test("a bare comment URN still yields its post", () => {
  assert.equal(parsePostRef("urn:li:comment:(urn:li:activity:111,222)"), "urn:li:activity:111");
});
