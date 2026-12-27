import { Clock } from "@clock-p/runtime/clock";
import type { AsyncCache, AsyncCacheOptions, AsyncChannel, AsyncResult, TaskId, TaskPriority } from "./types.js";
import { notify } from "./notify.js";

type Listener<T> = (res: AsyncResult<T>) => void;
interface Subscription<T> { listener?: Listener<T> }
interface Flight<T> {
  tid?: TaskId<T>;
  subscribers?: Set<Subscription<T>>;
}
interface Entry<T> {
  epoch: number;
  flight?: Flight<T>;
  result?: AsyncResult<T>;
  retryAt: number;
}

function noop(): void {}

function subscribe<T>(flight: Flight<T>, listener: Listener<T>): () => void {
  const subscribers = flight.subscribers ?? new Set<Subscription<T>>();
  flight.subscribers = subscribers;
  const subscription: Subscription<T> = { listener };
  subscribers.add(subscription);
  return () => {
    subscription.listener = undefined;
    subscribers.delete(subscription);
  };
}

function finishSubscriptions<T>(flight: Flight<T>, entry: Entry<T>, epoch: number, result?: AsyncResult<T>): void {
  const subscribers = flight.subscribers;
  if (subscribers === undefined) return;
  flight.subscribers = undefined;
  for (const subscription of subscribers) {
    const listener = subscription.listener;
    subscription.listener = undefined;
    subscribers.delete(subscription);
    if (entry.epoch === epoch && listener !== undefined && result !== undefined) notify(listener, result);
  }
}

class Cache<TKey, TVal> implements AsyncCache<TKey, TVal> {
  private entries = new Map<TKey, Entry<TVal>>();
  private readonly cooldown: number;
  private readonly evict?: (value: TVal) => void;

  constructor(private readonly channel: AsyncChannel<TKey, TVal>, opts?: AsyncCacheOptions<TVal>) {
    this.cooldown = opts?.retryCooldownMs ?? 1000;
    this.evict = opts?.onEvict;
  }

  get(key: TKey): TVal | undefined {
    const result = this.entries.get(key)?.result;
    return result?.ok === true ? result.value : undefined;
  }

  getOrLoad(key: TKey): TVal | undefined {
    const entry = this.entryFor(key);
    if (entry.result?.ok === true) return entry.result.value;
    this.load(key, entry);
    return undefined;
  }

  subscribeLoad(key: TKey, onReady: Listener<TVal>, priority?: TaskPriority): () => void {
    return this.load(key, this.entryFor(key), onReady, priority);
  }

  promote(key: TKey): void {
    const tid = this.entries.get(key)?.flight?.tid;
    if (tid !== undefined) this.channel.promote(tid);
  }

  private entryFor(key: TKey): Entry<TVal> {
    let entry = this.entries.get(key);
    if (entry === undefined) {
      entry = { epoch: 0, retryAt: 0 };
      this.entries.set(key, entry);
    }
    return entry;
  }

  private load(key: TKey, entry: Entry<TVal>, listener?: Listener<TVal>, priority?: TaskPriority): () => void {
    const result = entry.result;
    if (result !== undefined && (result.ok || Clock.nowMs() < entry.retryAt)) {
      if (listener !== undefined) notify(listener, result);
      return noop;
    }
    const previous = entry.flight;
    if (previous !== undefined && (previous.tid === undefined || this.channel.getStatus(previous.tid) !== "missing")) {
      if (priority === "urgent" && previous.tid !== undefined) this.channel.promote(previous.tid);
      return listener !== undefined ? subscribe(previous, listener) : noop;
    }
    // 已随帧预算过期的 ticket 在下次访问时重拉，仍有效的订阅随本次请求收口。
    const flight: Flight<TVal> = { subscribers: previous?.subscribers };
    if (previous !== undefined) previous.subscribers = undefined;
    entry.flight = flight;
    entry.result = undefined;
    const epoch = entry.epoch;
    const unsubscribe = listener !== undefined ? subscribe(flight, listener) : noop;
    const tid = this.channel.submit(key, res => {
      if (entry.epoch !== epoch || this.entries.get(key) !== entry || entry.flight !== flight) {
        // 回调已领取所有权。只有这个路径的过代成功值才交给缓存释放器。
        this.releaseResult(res);
        return;
      }
      entry.flight = undefined;
      entry.result = res;
      if (!res.ok) entry.retryAt = Clock.nowMs() + this.cooldown;
      finishSubscriptions(flight, entry, epoch, res);
    }, priority);
    if (tid === undefined) {
      if (entry.epoch === epoch && this.entries.get(key) === entry) {
        this.entries.delete(key);
        entry.flight = undefined;
        finishSubscriptions(flight, entry, epoch, { ok: false, error: "load rejected" });
      }
    } else if (entry.epoch !== epoch || this.entries.get(key) !== entry) {
      // 执行器可能在 submit 返回 ID 之前同步触发失效。
      this.channel.cancel(tid);
    } else {
      flight.tid = tid;
    }
    return unsubscribe;
  }

  private releaseResult(result?: AsyncResult<TVal>): void {
    if (result?.ok === true && this.evict !== undefined) notify(this.evict, result.value);
  }

  private retire(entry: Entry<TVal>): void {
    entry.epoch++;
    const flight = entry.flight;
    const result = entry.result;
    entry.flight = undefined;
    entry.result = undefined;
    if (flight !== undefined) {
      finishSubscriptions(flight, entry, entry.epoch);
      if (flight.tid !== undefined) this.channel.cancel(flight.tid);
    }
    this.releaseResult(result);
  }

  invalidate(key: TKey): void {
    const entry = this.entries.get(key);
    if (entry === undefined) return;
    this.entries.delete(key);
    this.retire(entry);
  }

  clear(): void {
    const retired = this.entries;
    this.entries = new Map<TKey, Entry<TVal>>();
    for (const [, entry] of retired) this.retire(entry);
  }
}

export function createAsyncCache<TKey, TVal>(channel: AsyncChannel<TKey, TVal>, opts?: AsyncCacheOptions<TVal>): AsyncCache<TKey, TVal> {
  return new Cache(channel, opts);
}
