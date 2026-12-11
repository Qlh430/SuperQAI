const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { CanvasViewportDataSource } = require("../host-sources/app/canvas-viewport-data-source");
const { CanvasPagedStore } = require("../host-sources/app/canvas-paged-store");
const rules = require("../host-sources/app/canvas-virtualization-rules");
const context = { CanvasVirtualizationRules: rules };
vm.runInNewContext(fs.readFileSync(path.join(__dirname, "design-sources/canvas-virtualizer.js"), "utf8"), context);

const rect = (left, right) => ({ left, right, top: 0, bottom: 100, scale: 0.07 });
const advance = () => new Promise(resolve => setImmediate(resolve));
function paging() {
  let board = "one";
  const calls = [], statuses = [], pages = [];
  const store = new CanvasPagedStore({ rules });
  const applyPage = store.applyViewportPage.bind(store);
  store.applyViewportPage = page => { pages.push(page); return applyPage(page); };
  const source = new CanvasViewportDataSource({
    store, getBoardId: () => board, onStatus: status => statuses.push(status), overscanFactor: 1,
    fetchImpl(url, { signal }) {
      return new Promise((resolve, reject) => calls.push({ url, signal, reject, reply: page => resolve({
        ok: true, json: async () => ({ engineVersion: "canvas-visual-fidelity-v2", boardRevision: 1, mode: "scene", ...page }),
      }) }));
    },
  });
  return { source, store, calls, pages, statuses, switchBoard: () => { board = "two"; } };
}

test("20 covered requests share one fetch, one parse and one installation", async () => {
  const { source, calls, pages } = paging();
  const first = source.request(rect(0, 200));
  const repetitions = Array.from({ length: 20 }, () => source.request(rect(10, 100)));
  assert.equal(calls.length, 1);
  assert.ok(repetitions.every(request => request === first));
  calls[0].reply({});
  await Promise.all(repetitions);
  assert.equal(pages.length, 1);
  assert.equal(calls[0].signal.aborted, false);
});

test("cross-region motion keeps the active request and installs only the final region", async () => {
  const { source, calls, pages, store } = paging();
  const first = source.request(rect(0, 100));
  const middle = source.request(rect(200, 300));
  const final = source.request(rect(400, 500));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].signal.aborted, false);
  calls[0].reply({});
  assert.equal((await first).ignored, true);
  await advance();
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /left=400/);
  calls[1].reply({});
  await Promise.all([middle, final]);
  assert.equal(pages.length, 1);
  assert.equal(store.isViewportComplete(rect(0, 100)), false);
  assert.equal(store.isViewportComplete(rect(400, 500)), true);
});

test("board switch and stale revisions do not install old pages", async () => {
  const { source, calls, pages, store, switchBoard } = paging();
  const first = source.request(rect(0, 100));
  switchBoard();
  const second = source.request(rect(0, 100));
  assert.equal(calls[0].signal.aborted, true);
  calls[0].reply({});
  assert.equal((await first).ignored, true);
  store.boardRevision = 3;
  calls[1].reply({});
  assert.equal((await second).ignored, true);
  assert.equal(store.scenePage, null);
  const third = source.request(rect(0, 100));
  calls[2].reply({ boardRevision: 3 });
  await third;
  assert.equal(pages.length, 2);
});

test("scene coverage from a replaced page does not suppress a return request", () => {
  const { store } = paging();
  store.applyViewportPage({ generation: "1", mode: "scene", bounds: rect(0, 100) });
  store.applyViewportPage({ generation: "2", mode: "scene", bounds: rect(400, 500) });
  assert.equal(store.isViewportComplete(rect(0, 100)), false);
  assert.equal(store.isViewportComplete(rect(400, 500)), true);
});

test("migration and request errors release the active slot", async () => {
  const { source, calls, statuses, store } = paging();
  const migration = source.request(rect(0, 100));
  calls[0].reply({ state: "migrating" });
  assert.equal((await migration).state, "migrating");
  assert.equal(statuses.at(-1).state, "migrating");
  const failure = source.request(rect(0, 100));
  calls[1].reject(new Error("offline"));
  await assert.rejects(failure, /offline/);
  assert.equal(statuses.at(-1).state, "error");
  const retry = source.request(rect(0, 100));
  calls[2].reply({});
  await retry;
  assert.equal(statuses.at(-1).state, "ready");
  assert.equal(store.isViewportComplete(rect(0, 100)), true);
});

test("mount, replacement and unmount failures are isolated and retried next generation", () => {
  const store = new CanvasPagedStore({ rules });
  const ids = Array.from({ length: 40 }, (_, i) => String(i));
  ids.forEach((id, i) => store.upsert({ id, kind: "text", x: i * 20, y: 0, width: 16, height: 16 }));
  store.setMounted("0", { id: "0" }, "light");
  store.setMounted("1", { id: "1" }, "light");
  const errors = [], reports = [], frames = [];
  let inject = true;
  const virtualizer = new context.CanvasVirtualizer({
    store, rules, getViewport: () => ({ width: 1440, height: 900, x: 0, y: 0, scale: 1 }),
    getRepresentationPlan: () => new Map(ids.filter(id => id !== "1").map(id => [id, "full"])),
    requestFrame: callback => frames.push(callback), now: () => 0,
    mount(id) { if (inject && id === "2") throw Error("mount"); return { id }; },
    replace(id) { if (inject) throw Error("replace"); return { id }; },
    unmount(id) { if (inject) throw Error("unmount"); },
    onNodeError: error => errors.push(error), afterFlush: detail => reports.push(detail),
  });
  const drain = () => {
    for (let i = 0; i < 10 && frames.length; i++) frames.shift()();
    assert.equal(frames.length, 0);
  };
  virtualizer.schedule();
  drain();
  assert.deepEqual(errors.map(({ id, operation }) => `${id}:${operation}`).sort(), ["0:replace", "1:unmount", "2:mount"]);
  assert.equal(reports.at(-1).remaining, 0);
  assert.ok(store.getMounted("39"));
  inject = false;
  virtualizer.schedule();
  drain();
  assert.equal(store.getMountedLevel("0"), "full");
  assert.equal(store.getMounted("1"), null);
  assert.ok(store.getMounted("2"));
});
