import assert from "node:assert/strict";
import test from "node:test";
import { createAsyncHub } from "@clock-p/async-hub";

const success = value => ({ ok: true, value });
const failure = error => ({ ok: false, error });

test("零容量拒绝提交，零并发只排队并支持撤单与关闭", () => {
  const hub = createAsyncHub();
  let starts = 0;
  const run = () => { starts++; };
  assert.equal(hub.createChannel(run, { maxOutstanding: 0 }).submit("a"), undefined);
  const queue = hub.createChannel(run, { maxConcurrency: 0, maxOutstanding: 1 });
  const first = queue.submit("a");
  assert.equal(queue.getStatus(first), "queued");
  assert.equal(queue.submit("b"), undefined);
  queue.cancel(first);
  const second = queue.submit("b");
  hub.dispose();
  assert.equal(queue.getStatus(second), "missing");
  assert.equal(starts, 0);
});

test("两个并发槽与 FIFO，排队撤单，ready 不占在途配额", () => {
  const hub = createAsyncHub();
  const starts = [];
  const finish = new Map();
  const channel = hub.createChannel((req, settle) => {
    starts.push(req);
    finish.set(req, settle);
  }, { maxConcurrency: 2, maxOutstanding: 4 });
  const a = channel.submit("a");
  const b = channel.submit("b");
  const c = channel.submit("c");
  const d = channel.submit("d");
  assert.equal(typeof a, "number");
  assert.equal(channel.getStatus(b), "running");
  assert.equal(channel.getStatus(d), "queued");
  assert.equal(channel.poll(a), undefined);
  assert.equal(channel.submit("full"), undefined);
  channel.cancel(c);
  channel.cancel(c);
  assert.equal(channel.getStatus(c), "missing");
  const e = channel.submit("e");
  finish.get("b")(success(0));
  const f = channel.submit("f");
  assert.deepEqual(starts, ["a", "b", "d"]);
  finish.get("d")(failure("bad"));
  finish.get("a")(success(false));
  assert.deepEqual(starts, ["a", "b", "d", "e", "f"]);
  assert.equal(channel.getStatus(e), "running");
  assert.equal(channel.getStatus(f), "running");
  assert.deepEqual(channel.poll(b), success(0));
  assert.deepEqual(channel.poll(a), success(false));
  assert.deepEqual(channel.poll(d), failure("bad"));
  assert.equal(channel.poll(d), undefined);
  assert.equal(channel.getStatus(d), "missing");
});

test("running 软取消，真实结算只归还一次槽位和晚到成功值", () => {
  const hub = createAsyncHub();
  const calls = [];
  const starts = [];
  const finish = [];
  const released = [];
  const channel = hub.createChannel((req, settle) => {
    starts.push(req);
    finish.push(settle);
  }, { maxConcurrency: 1, maxOutstanding: 2, releaseValue: value => released.push(value) });
  const a = channel.submit("a", res => calls.push(res));
  const b = channel.submit("b");
  channel.cancel(a);
  assert.equal(channel.getStatus(a), "missing");
  assert.equal(channel.getStatus(b), "queued");
  assert.equal(channel.submit("c"), undefined);
  finish[0](success("a"));
  finish[0](success("a"));
  assert.deepEqual(released, ["a"]);
  assert.deepEqual(starts, ["a", "b"]);
  const c = channel.submit("c");
  channel.cancel(b);
  finish[1](failure("late"));
  assert.equal(channel.getStatus(c), "running");
  finish[2](success("c"));
  channel.cancel(c);
  channel.cancel(c);
  assert.deepEqual(released, ["a", "c"]);
  assert.equal(hub.flush(), 0);
  assert.deepEqual(calls, []);
});

test("冻结跨通道完成顺序，重入 poll / cancel / flush，异常与新增完成都不改变快照", () => {
  const hub = createAsyncHub();
  const events = [];
  const released = [];
  const instant = (req, settle) => settle(success(req));
  const one = hub.createChannel(instant, { releaseValue: value => released.push(value) });
  const two = hub.createChannel(instant, { releaseValue: value => released.push(value) });
  const first = one.submit("first", () => {
    events.push(one.getStatus(first), one.poll(first), two.poll(polled), hub.flush());
    two.cancel(cancelled);
    two.submit("new", res => events.push(res.value));
    throw Error("intentional");
  });
  const polled = two.submit("polled", () => events.push("unexpected"));
  const cancelled = two.submit("cancelled", () => events.push("unexpected"));
  one.submit("next", res => events.push(res.value));
  assert.equal(two.getStatus(first), "missing");
  assert.equal(hub.flush(0), 0);
  assert.equal(hub.flush(20), 2);
  assert.deepEqual(events, ["missing", undefined, success("polled"), 0, "next"]);
  assert.deepEqual(released, ["cancelled"]);
  assert.equal(hub.flush(1), 1);
  assert.equal(events.at(-1), "new");
  hub.dispose();
  assert.deepEqual(released, ["cancelled"]);
});

test("flush 预算与不同通道保留帧边界，过期只释放无人领取的成功值", () => {
  const hub = createAsyncHub();
  const released = [];
  const calls = [];
  const make = frames => hub.createChannel((res, settle) => settle(res), {
    maxReadyRetainFrames: frames, releaseValue: value => released.push(value),
  });
  const short = make(0);
  const long = make(2);
  short.submit(success("claimed"), res => calls.push(res.value));
  const expired = short.submit(success("expired"), () => calls.push("unexpected"));
  const a = long.submit(success("two"));
  const err = long.submit(failure("two"));
  assert.equal(hub.flush(1), 1);
  assert.deepEqual(calls, ["claimed"]);
  assert.equal(short.getStatus(expired), "missing");
  assert.equal(long.getStatus(a), "ready");
  long.submit(success("later"), res => calls.push(res.value));
  assert.equal(hub.flush(0), 0);
  assert.equal(long.getStatus(a), "ready");
  assert.equal(hub.flush(1), 1);
  assert.equal(long.getStatus(a), "missing");
  assert.equal(long.getStatus(err), "missing");
  assert.deepEqual(calls, ["claimed", "later"]);
  assert.deepEqual(released, ["expired", "two"]);
});

test("dispose 可在派发中重入，清空队列和 ready，并处理晚到结算", () => {
  const hub = createAsyncHub();
  const other = createAsyncHub();
  const released = [];
  const fired = [];
  const started = [];
  let finish;
  const channel = hub.createChannel((req, settle) => {
    started.push(req);
    if (req === "running") finish = settle;
    else settle(success(req));
  }, {
    maxConcurrency: 1,
    releaseValue: value => {
      released.push(value);
      hub.dispose();
      throw Error("one bad finalizer");
    },
  });
  channel.submit("dispatch", res => {
    fired.push(res.value);
    hub.dispose();
  });
  channel.submit("ready-callback", () => fired.push("unexpected"));
  const pollable = channel.submit("ready-poll");
  const running = channel.submit("running", () => fired.push("unexpected"));
  const queued = channel.submit("queued");
  assert.equal(hub.flush(), 1);
  assert.equal(hub.disposed, true);
  assert.equal(other.disposed, false);
  assert.deepEqual(fired, ["dispatch"]);
  assert.deepEqual(started, ["dispatch", "ready-callback", "ready-poll", "running"]);
  for (const id of [pollable, running, queued]) assert.equal(channel.getStatus(id), "missing");
  assert.equal(channel.poll(pollable), undefined);
  assert.equal(channel.submit("no"), undefined);
  assert.equal(hub.createChannel(() => {}).submit("no"), undefined);
  finish(success("running"));
  finish(success("running"));
  hub.dispose();
  assert.deepEqual(released.sort(), ["ready-callback", "ready-poll", "running"]);
});

test("同步抛错归一；先 settle 后 throw 保留首次结果；同步排队结算不增长调用栈", () => {
  const hub = createAsyncHub();
  const channel = hub.createChannel((req, settle) => {
    if (req === "throw") throw "bad";
    if (req === "object") throw Object.create(null);
    settle(success(req));
    throw "after settle";
  });
  assert.deepEqual(channel.poll(channel.submit("throw")), failure("bad"));
  assert.deepEqual(channel.poll(channel.submit("object")), failure("host task failed"));
  assert.deepEqual(channel.poll(channel.submit(123)), success(123));
  let first;
  let starts = 0;
  const many = hub.createChannel((req, settle) => {
    starts++;
    if (req === 0) first = settle;
    else settle(success(req));
  }, { maxConcurrency: 1, maxOutstanding: 5000, maxReadyRetainFrames: 0 });
  for (let i = 0; i < 5000; i++) assert.notEqual(many.submit(i), undefined);
  assert.equal(starts, 1);
  first(success(0));
  assert.equal(starts, 5000);
  assert.equal(hub.flush(), 0);
});

test("双队列保留前台槽，插队不打断已启动的任务，撤销移除对应节点", () => {
  const hub = createAsyncHub(), starts = [], done = [];
  const ch = hub.createChannel((req, settle) => { starts.push(req); done.push(settle); }, {maxConcurrency:2,maxBackground:1});
  const bg = id => ch.submit(id, undefined, "background");
  const first = bg(1), second = bg(2), third = bg(3), last = bg(4);
  ch.cancel(second); ch.promote(third); ch.promote(first);
  assert.deepEqual(starts,[1,3]);
  ch.submit(5); ch.cancel(first);
  done[1](success(3)); done[0](success(1));
  assert.deepEqual(starts,[1,3,5,4]); assert.equal(ch.getStatus(last),"running");
  hub.dispose();
});

test("帧预算限制同步执行器和微任务，缓存命中可提权", async () => {
  const {createAsyncCache} = await import("@clock-p/async-hub");
  const hub = createAsyncHub(), starts = [];
  const cache = createAsyncCache(hub.createChannel((key, done) => {
    starts.push(key); done(success(key));
  }, {maxStartsPerFlush:2}));
  for (const id of [1,2,3]) cache.subscribeLoad(id,()=>{},"background");
  cache.subscribeLoad(3,()=>{},"urgent"); assert.deepEqual(starts,[]);
  hub.flush(); assert.deepEqual(starts,[3,1]);
  hub.flush(); assert.deepEqual(starts,[3,1,2]);
  hub.dispose();
});
