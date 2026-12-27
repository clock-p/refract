import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { createAsyncHub } from "@clock-p/async-hub";
import { createWebChannel } from "@clock-p/async-hub/web";

test("Web 适配捕获同步异常、真实 Promise reject 和无法字符串化的错误", async () => {
  const hub = createAsyncHub();
  const channel = createWebChannel(hub, key => {
    if (key === 1) throw Error("sync");
    if (key === 2) return Promise.reject("reject");
    if (key === 3) return Promise.reject(Object.create(null));
    return Promise.resolve(0);
  });
  const events = [];
  const accept = res => events.push(res);
  channel.submit(1, accept);
  channel.submit(2, accept);
  channel.submit(3, accept);
  channel.submit(4, accept);
  await setImmediate();
  assert.deepEqual(events, []);
  assert.equal(hub.flush(), 4);
  assert.deepEqual(events, [
    { ok: false, error: "Error: sync" },
    { ok: false, error: "reject" },
    { ok: false, error: "host task failed" },
    { ok: true, value: 0 },
  ]);
});

test("Web 真实异步软取消与晚到释放，采用 thenable 时只接收首次结算", async () => {
  const hub = createAsyncHub();
  const released = [];
  const started = [];
  const pending = Promise.withResolvers();
  const channel = createWebChannel(hub, req => {
    started.push(req);
    return req === "real" ? pending.promise : {
      then(resolve, reject) { resolve(42); reject("ignored"); resolve(43); },
    };
  }, { maxConcurrency: 1, maxOutstanding: 2, releaseValue: value => released.push(value) });
  const first = channel.submit("real");
  const second = channel.submit("thenable");
  channel.cancel(first);
  assert.deepEqual(started, ["real"]);
  assert.equal(channel.getStatus(second), "queued");
  pending.resolve(41);
  await setImmediate();
  assert.deepEqual(started, ["real", "thenable"]);
  assert.deepEqual(released, [41]);
  assert.deepEqual(channel.poll(second), { ok: true, value: 42 });
  hub.dispose();
  assert.deepEqual(released, [41]);
});
