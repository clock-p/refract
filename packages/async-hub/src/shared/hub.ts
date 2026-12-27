import type { AsyncChannel, AsyncChannelOptions, AsyncHub, AsyncResult, TaskId, TaskPriority, TaskStatus } from "./types.js";
import { Queue, type Link } from "./queue.js";
import { errorText, notify } from "./notify.js";

interface TicketOwner {
  beginFrame(): void;
  deliver(id: number): void;
  discard(id: number): void;
  discardAll(): void;
}

interface Ticket {
  readonly id: number;
  readonly owner: TicketOwner;
  sequence: number;
  callbackLink?: Link<Ticket>;
  expiresAt: number;
  expiryLink?: Link<Ticket>;
}

interface Slot<TReq, TRes> extends Ticket {
  state: TaskStatus;
  background: boolean;
  pending?: Link<{ readonly slot: Slot<TReq, TRes>; readonly req: TReq }>;
  onDone?: (res: AsyncResult<TRes>) => void;
  result?: AsyncResult<TRes>;
}

type Executor<TReq, TRes> = (req: TReq, settle: (res: AsyncResult<TRes>) => void) => void;

class Hub implements AsyncHub {
  disposed = false;
  private nextId = 0;
  private frame = 0;
  private sequence = 0;
  private flushing = false;
  private readonly channels = new Set<TicketOwner>();
  private readonly budgeted: TicketOwner[] = [];
  private readonly callbacks = new Queue<Ticket>();
  private readonly expirations = new Map<number, Queue<Ticket>>();

  createChannel<TReq, TRes>(startHostTask: Executor<TReq, TRes>, opts?: AsyncChannelOptions<TRes>): AsyncChannel<TReq, TRes> {
    const channel = new Channel(this, startHostTask, opts);
    if (!this.disposed) this.channels.add(channel);
    if (!this.disposed && opts?.maxStartsPerFlush !== undefined) this.budgeted.push(channel);
    return channel;
  }

  allocateId(): number {
    return ++this.nextId;
  }

  retain(ticket: Ticket, frames: number | undefined, hasCallback: boolean): void {
    if (frames !== undefined) {
      ticket.expiresAt = this.frame + frames + 1;
      let bucket = this.expirations.get(ticket.expiresAt);
      if (bucket === undefined) {
        bucket = new Queue<Ticket>();
        this.expirations.set(ticket.expiresAt, bucket);
      }
      ticket.expiryLink = bucket.append(ticket);
    }
    if (hasCallback) {
      ticket.sequence = ++this.sequence;
      ticket.callbackLink = this.callbacks.append(ticket);
    }
  }

  forget(ticket: Ticket): void {
    if (ticket.callbackLink !== undefined) {
      this.callbacks.remove(ticket.callbackLink);
      ticket.callbackLink = undefined;
    }
    if (ticket.expiryLink !== undefined) {
      const bucket = this.expirations.get(ticket.expiresAt)!;
      bucket.remove(ticket.expiryLink);
      if (bucket.first === undefined) this.expirations.delete(ticket.expiresAt);
      ticket.expiryLink = undefined;
    }
  }

  flush(maxCallbacks?: number): number {
    if (this.disposed || this.flushing) return 0;
    this.flushing = true;
    this.frame++;
    const cutoff = this.sequence;
    for (const channel of this.budgeted) channel.beginFrame();
    let count = 0;
    while (this.callbacks.first !== undefined && (maxCallbacks === undefined || count < maxCallbacks)) {
      const ticket = this.callbacks.first.value;
      if (ticket.sequence > cutoff) break;
      ticket.owner.deliver(ticket.id);
      count++;
    }
    // 只访问本帧到期桶。预算不足或无人轮询的 ready 值也有确定的寿命。
    const due = this.expirations.get(this.frame);
    if (due !== undefined) {
      while (due.first !== undefined) {
        const ticket = due.first.value;
        ticket.owner.discard(ticket.id);
      }
    }
    this.flushing = false;
    return count;
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const channel of this.channels) channel.discardAll();
    this.channels.clear();
  }
}

class Channel<TReq, TRes> implements AsyncChannel<TReq, TRes>, TicketOwner {
  private readonly slots = new Map<number, Slot<TReq, TRes>>();
  private readonly queue = new Queue<{ readonly slot: Slot<TReq, TRes>; readonly req: TReq }>();
  private readonly background = new Queue<{ readonly slot: Slot<TReq, TRes>; readonly req: TReq }>();
  private readonly maxBackground: number;
  private readonly maxStarts?: number;
  private readonly keepCallbacks: boolean;
  private starts = 0;
  private backgroundRunning = 0;
  private readonly concurrency: number;
  private readonly capacity: number;
  private readonly retention: number;
  private readonly release?: (value: TRes) => void;
  private outstanding = 0;
  private running = 0;
  private pumping = false;

  constructor(private readonly hub: Hub, private readonly startHostTask: Executor<TReq, TRes>, opts?: AsyncChannelOptions<TRes>) {
    this.concurrency = opts?.maxConcurrency ?? 8;
    this.maxBackground = opts?.maxBackground ?? this.concurrency;
    this.maxStarts = opts?.maxStartsPerFlush;
    this.keepCallbacks = opts?.keepCallbacks === true;
    this.capacity = opts?.maxOutstanding ?? 256;
    this.retention = opts?.maxReadyRetainFrames ?? 60;
    this.release = opts?.releaseValue;
  }

  submit(req: TReq, onDone?: (res: AsyncResult<TRes>) => void, priority?: TaskPriority): TaskId<TRes> | undefined {
    if (this.hub.disposed || this.outstanding >= this.capacity) return undefined;
    const id = this.hub.allocateId() as TaskId<TRes>;
    const slot: Slot<TReq, TRes> = { id, owner: this, background: priority === "background", state: "queued", onDone, sequence: 0, expiresAt: 0 };
    this.slots.set(id, slot);
    this.outstanding++;
    slot.pending = (slot.background ? this.background : this.queue).append({ slot, req });
    this.pump();
    return id;
  }

  promote(tid: TaskId<TRes>): void {
    const slot = this.slots.get(tid);
    if (slot === undefined || !slot.background || slot.pending === undefined) return;
    this.background.remove(slot.pending);
    slot.background = false;
    slot.pending = this.queue.append(slot.pending.value);
    this.pump();
  }

  beginFrame(): void {
    this.starts = this.maxStarts!;
    this.pump();
  }

  private pump(): void {
    if (this.pumping || this.hub.disposed) return;
    this.pumping = true;
    while (this.running < this.concurrency && !this.hub.disposed && (this.maxStarts === undefined || this.starts > 0)) {
      const queue = this.queue.first !== undefined ? this.queue : this.background;
      const pending = queue.first;
      if (pending === undefined || (queue === this.background && this.backgroundRunning >= this.maxBackground)) break;
      queue.remove(pending);
      if (this.maxStarts !== undefined) this.starts--;
      if (queue === this.background) this.backgroundRunning++;
      const { slot, req } = pending.value;
      slot.pending = undefined;
      slot.state = "running";
      this.running++;
      this.start(slot, req);
    }
    this.pumping = false;
  }

  private start(slot: Slot<TReq, TRes>, req: TReq): void {
    let settled = false;
    const settle = (result: AsyncResult<TRes>) => {
      if (settled) return;
      settled = true;
      this.running--;
      if (slot.background) this.backgroundRunning--;
      this.outstanding--;
      if (slot.state === "missing" || this.hub.disposed) {
        this.releaseResult(result);
      } else {
        slot.state = "ready";
        slot.result = result;
        this.hub.retain(slot, this.keepCallbacks && slot.onDone !== undefined ? undefined : this.retention, slot.onDone !== undefined);
      }
      this.pump();
    };
    try {
      this.startHostTask(req, settle);
    } catch (cause) {
      settle({ ok: false, error: errorText(cause) });
    }
  }

  getStatus(tid: TaskId<TRes>): TaskStatus {
    if (this.hub.disposed) return "missing";
    return this.slots.get(tid)?.state ?? "missing";
  }

  poll(tid: TaskId<TRes>): AsyncResult<TRes> | undefined {
    if (this.hub.disposed) return undefined;
    const slot = this.slots.get(tid);
    if (slot === undefined || slot.state !== "ready") return undefined;
    return this.take(slot);
  }

  private take(slot: Slot<TReq, TRes>): AsyncResult<TRes> {
    const result = slot.result!;
    this.hub.forget(slot);
    this.slots.delete(slot.id);
    slot.result = undefined;
    slot.onDone = undefined;
    slot.state = "missing";
    return result;
  }

  deliver(id: number): void {
    const slot = this.slots.get(id)!;
    const callback = slot.onDone!;
    const result = this.take(slot);
    notify(callback, result);
  }

  private releaseResult(result: AsyncResult<TRes>): void {
    if (result.ok && this.release !== undefined) notify(this.release, result.value);
  }

  cancel(tid: TaskId<TRes>): void {
    this.discard(tid);
  }

  discard(id: number): void {
    const slot = this.slots.get(id);
    if (slot === undefined) return;
    if (slot.state === "ready") {
      this.releaseResult(this.take(slot));
      return;
    }
    if (slot.pending !== undefined) {
      (slot.background ? this.background : this.queue).remove(slot.pending);
      slot.pending = undefined;
      this.outstanding--;
    }
    // running 的计数和成功值由真实结算方收回。
    this.slots.delete(id);
    slot.state = "missing";
    slot.onDone = undefined;
  }

  discardAll(): void {
    for (const [id] of this.slots) this.discard(id);
  }
}

export function createAsyncHub(): AsyncHub {
  return new Hub();
}
