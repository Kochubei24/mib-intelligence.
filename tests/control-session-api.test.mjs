import test from "node:test";
import assert from "node:assert/strict";
import handler from "../handlers/api/control/session.js";

function responseRecorder() {
  return {
    statusCode: 0,
    headers: {},
    body: "",
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    end(body = "") { this.body = String(body); },
  };
}

test("standalone Control Center session endpoint no longer accepts Mini App initData login", async () => {
  const req = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ initData: "unused" }) };
  const res = responseRecorder();
  await handler(req, res);

  assert.equal(res.statusCode, 405);
  assert.equal(res.headers.allow, "GET, DELETE");
  assert.equal(res.body, "Method Not Allowed");
});

test("session status and logout remain the only supported endpoint methods", async () => {
  for (const method of ["PUT", "PATCH", "OPTIONS"]) {
    const res = responseRecorder();
    await handler({ method, headers: {} }, res);
    assert.equal(res.statusCode, 405);
    assert.equal(res.headers.allow, "GET, DELETE");
  }
});
