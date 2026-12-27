import assert from "node:assert/strict";
import test from "node:test";
import { createAsyncCache, createAsyncHub } from "@clock-p/async-hub";

const ok = value => ({ ok: true, value });
const fail = error => ({ ok: false, error });

function setup(channelOptions, cacheOptions) {
  const hub = createAsyncHub();
  const requests = [];
  const released = [];
  const evicted = [];
  const channel = hub.createChannel((key, settle) => requests.push({ key, settle }), {
    releaseValue: value => released.push(value), ...channelOptions,
  });
  const cache = createAsyncCache(channel, { onEvict: value => evicted.push(value), ...cacheOptions });
  return { hub, channel, cache, requests, released, evicted };
}

test("Singleflight 合并轮询与重复订阅，取消幂等，回调失败不影响其他订阅", () => {
  const { hub, cache, requests, released, evicted } = setup();
  assert.equal(cache.get("k"), undefined);
  assert.equal(requests.length, 0);
  assert.equal(cache.getOrLoad("k"), undefined);
  const events = [];
  const listener = res => events.push(res);
  const cancel = cache.subscribeLoad("k", listener);
  cache.subscribeLoad("k", () => { throw Error("intentional"); });
  cache.subscribeLoad("k", listener);
  cancel();
  cancel();
  for (let i = 0; i < 50; i++) cache.getOrLoad("k");
  assert.equal(requests.length, 1);
  requests[0].settle(ok(false));
  hub.flush();
  assert.deepEqual(events, [ok(false)]);
  assert.equal(cache.getOrLoad("k"), false);
  cache.subscribeLoad("k", listener)();
  assert.deepEqual(events, [ok(false), ok(false)]);
  assert.equal(requests.length, 1);
  hub.dispose();
  assert.deepEqual(released, []);
  cache.invalidate("k");
  cache.clear();
  assert.deepEqual(evicted, [false]);
});

test("失败冷却使用单调毫秒，边界复拉，失效清除冷却，成功的 undefined 可缓存", t => {
  let now = 150;
  t.mock.method(performance, "now", () => now);
  const { hub, cache, requests, evicted } = setup({}, { retryCooldownMs: 25 });
  const events = [];
  cache.subscribeLoad("k", res => events.push(res));
  requests[0].settle(fail("offline"));
  hub.flush();
  now = 174.999;
  for (let i = 0; i < 20; i++) cache.getOrLoad("k");
  cache.subscribeLoad("k", res => events.push(res));
  assert.deepEqual(events, [fail("offline"), fail("offline")]);
  assert.equal(requests.length, 1);
  now = 175;
  cache.getOrLoad("k");
  assert.equal(requests.length, 2);
  requests[1].settle(fail("again"));
  hub.flush();
  cache.invalidate("k");
  cache.getOrLoad("k");
  requests[2].settle(ok(undefined));
  hub.flush();
  cache.getOrLoad("k");
  assert.equal(requests.length, 3);
  cache.clear();
  assert.deepEqual(evicted, [undefined]);
});

test("invalidate 和 clear 隔离跨代成功与失败，三种所有权分别回收", () => {
  const { hub, cache, requests, released, evicted } = setup();
  const calls = [];
  cache.subscribeLoad("a", res => calls.push(res));
  cache.subscribeLoad("b", res => calls.push(res));
  cache.getOrLoad("c");
  requests[2].settle(ok("ready-before-flush"));
  cache.clear();
  cache.clear();
  assert.deepEqual(released, ["ready-before-flush"]);
  cache.getOrLoad("a");
  cache.getOrLoad("b");
  requests[3].settle(ok("new-a"));
  requests[4].settle(ok("new-b"));
  hub.flush();
  requests[0].settle(ok("stale-a"));
  requests[1].settle(fail("stale-b"));
  assert.equal(hub.flush(), 0);
  assert.deepEqual(calls, []);
  assert.equal(cache.get("a"), "new-a");
  assert.equal(cache.getOrLoad("b"), "new-b");
  cache.invalidate("a");
  cache.invalidate("a");
  cache.clear();
  assert.deepEqual(released, ["ready-before-flush", "stale-a"]);
  assert.deepEqual(evicted, ["new-a", "new-b"]);
});

test("取消后已交付的旧完成回调检查 epoch，成功释放一次，失败不污染新一代", () => {
  const callbacks = [];
  const cancelled = [];
  const evicted = [];
  const cache = createAsyncCache({
    submit(key, callback) { callbacks.push(callback); return callbacks.length; },
    getStatus() { return "running"; },
    cancel(id) { cancelled.push(id); },
  }, { onEvict: value => evicted.push(value) });
  const events = [];
  cache.subscribeLoad("k", res => events.push(res));
  cache.invalidate("k");
  cache.subscribeLoad("k", res => events.push(res));
  cache.clear();
  cache.subscribeLoad("k", res => events.push(res));
  callbacks[2](ok("current"));
  callbacks[0](ok("old"));
  callbacks[1](fail("old"));
  assert.equal(cache.getOrLoad("k"), "current");
  assert.deepEqual(events, [ok("current")]);
  assert.deepEqual(cancelled, [1, 2]);
  cache.clear();
  assert.deepEqual(evicted, ["old", "current"]);
});

test("缓存交付中失效阻止后续通知，释放器重入 clear 后的请求仍可命中", () => {
  const events = [];
  let cache;
  const { hub, requests, cache: owned } = setup({}, {
    onEvict: value => { events.push("evict " + value); cache.getOrLoad("a"); },
  });
  cache = owned;
  cache.subscribeLoad("a", res => { events.push(res.value); cache.clear(); });
  cache.subscribeLoad("a", () => events.push("stale listener"));
  requests[0].settle(ok("first"));
  hub.flush();
  assert.deepEqual(events, ["first", "evict first"]);
  assert.equal(requests.length, 2);
  requests[1].settle(ok("second"));
  hub.flush();
  assert.equal(cache.get("a"), "second");
});

test("宿主启动时重入同 key 并失效，submit 返回 ID 后补撤单", () => {
  const hub = createAsyncHub();
  const work = [];
  const released = [];
  let cache;
  const channel = hub.createChannel((key, settle) => {
    work.push(settle);
    if (work.length === 1) {
      cache.getOrLoad(key);
      cache.invalidate(key);
    }
  }, { maxConcurrency: 1, releaseValue: value => released.push(value) });
  cache = createAsyncCache(channel);
  cache.getOrLoad("k");
  cache.getOrLoad("k");
  assert.equal(work.length, 1);
  work[0](ok("old"));
  work[1](ok("new"));
  hub.flush();
  assert.deepEqual(released, ["old"]);
  assert.equal(cache.get("k"), "new");
});

test("零冷却的失败订阅立即重拉，其余订阅仍收到原请求的失败", () => {
  const { hub, cache, requests } = setup({}, { retryCooldownMs: 0 });
  const events = [];
  cache.subscribeLoad("k", res => {
    events.push(res);
    cache.subscribeLoad("k", fresh => events.push(fresh));
  });
  cache.subscribeLoad("k", res => events.push(res));
  requests[0].settle(fail("first attempt"));
  hub.flush();
  assert.deepEqual(events, [fail("first attempt"), fail("first attempt")]);
  requests[1].settle(ok("retried"));
  hub.flush();
  assert.deepEqual(events.at(-1), ok("retried"));
});

test("满载同步拒绝后可重试，过期的 flight 在下一次访问时重拉", () => {
  const { hub, cache, requests, released } = setup({ maxOutstanding: 1, maxReadyRetainFrames: 0 });
  const events = [];
  cache.subscribeLoad("a", res => events.push(res));
  cache.subscribeLoad("b", res => events.push(res));
  assert.deepEqual(events, [fail("load rejected")]);
  requests[0].settle(ok("expired"));
  hub.flush(0);
  assert.deepEqual(released, ["expired"]);
  cache.getOrLoad("a");
  requests[1].settle(ok("fresh"));
  hub.flush();
  assert.deepEqual(events, [fail("load rejected"), ok("fresh")]);
  cache.getOrLoad("b");
  assert.deepEqual(requests.map(r => r.key), ["a", "a", "b"]);
  hub.dispose();
  cache.subscribeLoad("b", res => events.push(res));
  assert.deepEqual(events.at(-1), fail("load rejected"));
});
