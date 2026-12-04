"use strict";
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const { createServer } = require("node:http");
const { test } = require("node:test");
const { publishVerifiedAssets } = require("./release-publication.cjs");
const { compareFiles } = require("./release-consistency.cjs");

test("interrupted upload resumes without uploading verified assets again", async () => {
  const commit = "a".repeat(40);
  const files = [
    { path: "portable.zip", size: 100, sha256: "1".repeat(64) },
    { path: "component.zip", size: 40, sha256: "2".repeat(64) },
    { path: "ai-os-update.json", size: 8, sha256: "3".repeat(64) },
  ];
  const state = {};
  const assets = [];
  const attempts = [];
  let fail = true;
  let publicVersion = "v4.0.2";
  let draft;
  const remote = {
    get: async () => draft && { ...draft, assets: assets.slice() },
    prepare: async () => { draft = { commit, draft: true }; },
    upload: async file => {
      attempts.push(file.path);
      if (fail && file.path === "component.zip") throw Error("isolated upload interrupted");
      assets.push({ name: file.path, size: file.size, digest: "sha256:" + file.sha256 });
    },
    digest: async asset => asset.digest,
    publish: async () => {
      assert.deepEqual(assets.map(a => a.name).sort(), files.map(f => f.path).sort());
      draft.draft = false;
      publicVersion = "v4.0.3";
    },
    verifyUpdate: async () => assert.equal(publicVersion, "v4.0.3"),
  };
  const run = () => publishVerifiedAssets({ remote, files, state, save: () => {}, commit });
  await assert.rejects(run(), /interrupted/);
  assert.equal(publicVersion, "v4.0.2");
  fail = false;
  await run();
  await run();
  assert.deepEqual(attempts, ["portable.zip", "component.zip", "component.zip", "ai-os-update.json"]);
  assert.equal(state.phase, "update-enabled");
});

test("an interrupted HTTP transfer resumes with the saved receipt and real asset bytes", async t => {
  const commit = "b".repeat(40);
  const payloads = new Map([["portable.zip", "portable-bytes"], ["component.zip", "component-bytes"]]);
  const files = [...payloads].map(([path, body]) => ({
    path, size: Buffer.byteLength(body), sha256: createHash("sha256").update(body).digest("hex"),
  }));
  const assets = new Map();
  const attempts = [];
  let current;
  let interrupt = true;
  const server = createServer(async (request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.method === "PUT") {
      const name = request.url.slice(1);
      attempts.push(name);
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      if (name === "component.zip" && interrupt) {
        interrupt = false;
        response.destroy();
        return;
      }
      const bytes = Buffer.concat(chunks);
      assets.set(name, { name, size: bytes.length, digest: "sha256:" + createHash("sha256").update(bytes).digest("hex") });
    }
    if (request.url === "/draft") current = { commit, draft: true };
    if (request.url === "/publish") current.draft = false;
    response.end(JSON.stringify(current ? { ...current, assets: [...assets.values()] } : null));
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (endpoint, options) => fetch(base + endpoint, options).then(response => response.json());
  const remote = {
    get: () => call("/"),
    prepare: () => call("/draft", { method: "POST" }),
    upload: file => call("/" + file.path, { method: "PUT", body: payloads.get(file.path) }),
    digest: async asset => asset.digest,
    publish: () => call("/publish", { method: "POST" }),
    verifyUpdate: async () => assert.equal((await call("/")).draft, false),
  };
  let receipt = "{}";
  const run = () => publishVerifiedAssets({
    remote, files, state: JSON.parse(receipt), save: state => { receipt = JSON.stringify(state); }, commit,
  });
  await assert.rejects(run(), /fetch failed/);
  assert.equal((await remote.get()).draft, true);
  await run();
  assert.deepEqual(attempts, ["portable.zip", "component.zip", "component.zip"]);
  assert.equal(JSON.parse(receipt).phase, "update-enabled");
});

test("existing asset with a different hash stops without replacing it or publishing", async () => {
  const state = {};
  const file = { path: "portable.zip", sha256: "1".repeat(64), size: 10 };
  const remote = {
    get: async () => ({ commit: "checkpoint", draft: true, assets: [{ name: file.path, size: 10, digest: "sha256:" + "0".repeat(64) }] }),
    digest: async asset => asset.digest,
    upload: async () => assert.fail("must never overwrite"),
    publish: async () => assert.fail("must never publish"),
  };
  await assert.rejects(publishVerifiedAssets({
    remote, files: [file], state, save: () => {}, commit: "checkpoint",
  }), /指纹/);
});

test("consistency reports missing resources, wrong bytes and retired templates with exact ownership", () => {
  const old = "workflows/z-image-outpaint.json";
  const differences = compareFiles([
    { path: "script.js", size: 1, sha256: "original", origin: "fixed-stage" },
    { path: "assets/skin.png", size: 1, sha256: "art" },
  ], [{ path: "script.js", size: 1, sha256: "wrong" }, { path: old, size: 1, sha256: "old" }],
  new Map([["script.js", "workbench-core"], [old, "workbench-core"]]));
  assert.deepEqual(differences.map(d => [d.file, d.reason, d.component, d.origin]), [
    ["script.js", "content-mismatch", "workbench-core", "fixed-stage"],
    ["assets/skin.png", "missing", null, null],
    [old, "extra", "workbench-core", null],
  ]);
});
