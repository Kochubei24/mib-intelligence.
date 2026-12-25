import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const clientSource = readFileSync(new URL("../public/control/app.js", import.meta.url), "utf8");

test("community controls bind click and submit handlers directly after rendering", () => {
  assert.match(clientSource, /function bindDirectControlHandler\(element, eventName, handler\)/);
  assert.match(clientSource, /bindCommunityControlHandlers\(\);/);
  assert.match(clientSource, /pageContent\.querySelector\('\[data-action="toggle-pause"\]'\),\s*"click",\s*toggleCommunityPause/);
  assert.match(clientSource, /pageContent\.querySelector\('\[data-action="toggle-slash-commands"\]'\),\s*"click",\s*toggleCommunitySlashCommands/);
  assert.match(clientSource, /pageContent\.querySelector\("#manual-message-form"\),\s*"submit",\s*sendManualMessage/);
});

test("Creator Chat composer binds its submit handler directly after the form is inserted", () => {
  assert.match(clientSource, /function bindCreatorChatComposer\(\)/);
  assert.match(clientSource, /pageContent\.querySelector\("#creator-chat-form"\),\s*"submit",\s*sendCreatorChatMessage/);
  assert.match(clientSource, /bindCreatorChatComposer\(\);\s*const timeline = document\.getElementById\("chat-timeline"\)/);
});

test("direct handlers prevent duplicate delegated execution", () => {
  assert.match(clientSource, /event\.stopPropagation\(\);\s*void handler\(element\);/);
});
