declare const TASK_ID_BRAND: unique symbol;

export type TaskId<TRes> = number & { readonly [TASK_ID_BRAND]: TRes };
export type AsyncResult<TRes> =
  | { readonly ok: true; readonly value: TRes }
  | { readonly ok: false; readonly error: string };
export type TaskPriority = "urgent" | "background";
export type TaskStatus = "queued" | "running" | "ready" | "missing";

export interface AsyncChannelOptions<TRes> {
  readonly maxConcurrency?: number;
  readonly maxBackground?: number;
  readonly maxStartsPerFlush?: number;
  readonly keepCallbacks?: boolean;
  readonly maxOutstanding?: number;
  readonly maxReadyRetainFrames?: number;
  readonly releaseValue?: (value: TRes) => void;
}

export interface AsyncChannel<TReq, TRes> {
  submit(req: TReq, onDone?: (res: AsyncResult<TRes>) => void, priority?: TaskPriority): TaskId<TRes> | undefined;
  promote(tid: TaskId<TRes>): void;
  poll(tid: TaskId<TRes>): AsyncResult<TRes> | undefined;
  getStatus(tid: TaskId<TRes>): TaskStatus;
  cancel(tid: TaskId<TRes>): void;
}

export interface AsyncHub {
  readonly disposed: boolean;
  createChannel<TReq, TRes>(
    startHostTask: (req: TReq, settle: (res: AsyncResult<TRes>) => void) => void,
    opts?: AsyncChannelOptions<TRes>,
  ): AsyncChannel<TReq, TRes>;
  flush(maxCallbacks?: number): number;
  dispose(): void;
}

export interface AsyncCacheOptions<TVal> {
  readonly retryCooldownMs?: number;
  readonly onEvict?: (value: TVal) => void;
}

export interface AsyncCache<TKey, TVal> {
  get(key: TKey): TVal | undefined;
  getOrLoad(key: TKey): TVal | undefined;
  subscribeLoad(key: TKey, onReady: (res: AsyncResult<TVal>) => void, priority?: TaskPriority): () => void;
  promote(key: TKey): void;
  invalidate(key: TKey): void;
  clear(): void;
}
