import test from "node:test";
import assert from "node:assert/strict";
import {
  buildResearchBenchmarkExport,
  collectVerifiedBenchmarkSources,
} from "../src/research-benchmark-export.js";

test("benchmark export includes only fully opened verified source messages", () => {
  const sources = new Map([
    ["301", {
      message_id: "301", author: "@alice", sender_type: "user",
      text: "Complete source A.", verified: true, text_truncated: false,
      date: "2026-12-20T10:00:00Z",
    }],
    ["302", {
      message_id: "302", author: "@bob", sender_type: "user",
      text: "Search result excerpt only.", verified: false, text_truncated: false,
    }],
    ["303", {
      message_id: "303", author: "MIB", sender_type: "bot",
      text: "Complete source B.", verified: true, text_truncated: false,
    }],
    ["304", {
      message_id: "304", author: "@carol", sender_type: "user",
      text: "Truncated original source...", verified: true, text_truncated: true,
    }],
    ["305", {
      message_id: "305", author: "@erin", sender_type: "user",
      text: "x".repeat(5_001), verified: true, text_truncated: false,
    }],
    ["not-a-message-id", {
      message_id: "not-a-message-id", author: "@dave", sender_type: "user",
      text: "Invalid synthetic ID.", verified: true, text_truncated: false,
    }],
  ]);
  const aspectMap = new Map([
    ["301", new Set(["scope"])],
    ["302", new Set(["scope"])],
    ["303", new Set(["mib_statement"])],
    ["304", new Set(["scope"])],
    ["305", new Set(["scope"])],
  ]);
  const result = collectVerifiedBenchmarkSources(sources, aspectMap);
  assert.deepEqual(result.map(item => item.message_id), ["301", "303"]);
  assert.ok(!result.some(item => item.message_id === "305"), "oversized text is excluded rather than silently truncated");
  assert.deepEqual(result.map(item => item.sender_type), ["user", "bot"]);
  assert.deepEqual(result.map(item => item.aspectIds), [["scope"], ["mib_statement"]]);
  assert.ok(result.every(item => item.verified === true && !("text_truncated" in item)));
  assert.doesNotMatch(JSON.stringify(result), /not-a-message-id|Search result excerpt|Truncated original/u);
});

test("benchmark export is opt-in data packet without chat or Telegram user identifiers", () => {
  const verifiedSources = [{
    message_id: "401",
    author: "@alice",
    sender_type: "user",
    date: "2026-12-20T10:00:00Z",
    text: "A fully opened message.",
    verified: true,
    aspectIds: ["scope"],
  }];
  const packet = buildResearchBenchmarkExport({
    mode: "multi_history",
    question: "What did participants propose?",
    answer: "A participant proposed a feature. ID 401, автор: @alice.",
    result: {
      researchStatus: "complete",
      coverage: [{ id: "scope", status: "verified", verifiedSourceIds: ["401"] }],
      citationValidation: {
        checkedSourceCount: 1,
        invalidIds: [],
        invalidQuoteCount: 0,
        invalidAuthors: [],
        allCitationsVerified: true,
      },
      claimAudit: { checkedClaimCount: 1, allClaimsTraceable: true, claims: [] },
    },
    verifiedSources,
  });
  assert.equal(packet.schemaVersion, 1);
  assert.equal(packet.mode, "multi_history");
  assert.equal(packet.researchStatus, "complete");
  assert.deepEqual(packet.verifiedSources, verifiedSources);
  assert.equal(packet.citationValidation.allCitationsVerified, true);
  assert.equal("chat_id" in packet, false);
  assert.equal("user_id" in packet, false);
  assert.equal("telegram_user_id" in packet, false);
  assert.throws(() => buildResearchBenchmarkExport({ mode: "topic", question: "x" }), /history research modes/u);
});
