# @clock-p/async-hub

[创建与接线](#创建与接线) · [排队与提权](#提交和预算) · [领取与过期](#帧头派发和领取) · [取消与关闭](#取消和释放) · [合并加载与失效](#缓存和代际)

## 创建与接线

从 `@clock-p/async-hub` 具名导入 `createAsyncHub`、`createAsyncCache` 及[共享类型](src/shared/types.ts)。每个房间或独立场景各用一个 `createAsyncHub()`，由拥有该生命周期的宿主在帧头驱动并在结束时关闭。不要把 hub 或任务 ID 当成全局单例。共享层只消费通道和缓存，遵守[异步禁令](../primitives/README.md#共享源码速查表)。

- Web / Node 在宿主从 [`@clock-p/async-hub/web`](src/web/index.ts) 调 `createWebChannel(hub, run, opts)`，`run(req)` 返回 `Promise<TRes>`。Roblox 从 [`@clock-p/async-hub/roblox`](src/roblox/index.ts) 调 `createRobloxChannel(hub, run, opts)`，由宿主启动协程并用 `pcall` 保护返回 `TRes` 的函数。
- 自接宿主用 `hub.createChannel<TReq, TRes>(startHostTask, opts)`。执行器接收 `(req, settle)`，必须最终结算一次，成功交 `{ ok: true, value }`，失败交 `{ ok: false, error: string }`。启动时同步抛错归一为失败，两端适配器分别处理拒绝和 `pcall` 失败。只认首次结算，额外结果由产生方处理。自接执行器直接返回 Promise 不会自动结算。
- 根入口的 [`StartupTimer`](src/shared/startup.ts) 供启动阶段记时。`mark(label)` 记录相对同一毫秒原点的累计时间，`summary()` 汇总标记。并行阶段可能重叠，不能把这些数相加当作总耗时。

[公开导出](src/shared/index.ts) · [Web 异常与晚到测试](tests/web.test.mjs) · [品牌类型与 Luau 产物检查](tests/compile.test.mjs)

## 提交和预算

`channel.submit(req, onDone?, priority?)` 同步返回带结果类型的 `TaskId<TRes>`。把 ID 交回原通道，禁止用裸数字拼接。满载或关闭返回 `undefined`，请求未受理，不会有完成通知。受理后可能立即执行，甚至在 `submit` 返回前已结算。用 `getStatus(id)` 区分 `queued`、`running`、`ready` 和 `missing`。

| 通道选项 | 作用 |
| --- | --- |
| `maxOutstanding`，默认 256 | 限排队加在途总数。就绪即退出配额，在途软取消仍占用，零容量拒收。 |
| `maxConcurrency`，默认 8 | 同时执行上限，零并发只排队。 |
| `maxBackground`，默认同并发上限 | 限后台在途数。默认优先级 `urgent`，排在 `background` 前，同级先进先出。`promote(id)` 只把排队中的后台任务提到前台队尾，不抢占已启动任务。 |
| `maxStartsPerFlush`，默认不限 | 设定后到第一次 `flush` 才有启动额度，每次刷新重置。同步结算和帧间补位同样消耗额度。 |

不要混淆启动数、在途数和帧内回调数。执行器永不结算会一直占着在途配额。见[通道实现](src/shared/hub.ts)与[队列、预算、重入和关闭用例](tests/hub.test.mjs)。

## 帧头派发和领取

选择一种消费方式。传 `onDone` 时等帧头 `hub.flush(maxCallbacks?)`，不传时主动 `channel.poll(id)`。轮询未就绪、已取走或无效的任务都返回 `undefined`。就绪时返回完整 `AsyncResult`，即使成功值本身是 `undefined` 也可用 `ok` 判别。

- `flush` 按跨通道完成顺序派发，返回实际回调数。入口冻结截止序号，补启动、回调重入或本次刷新期间新完成的通知最早在下一次刷新派发。关闭或重入 `flush` 返回 0。`flush(0)` 仍会重置启动额度并处理到期。
- 首次领取先移除任务再交出结果。在回调前抢先 `poll` 会撤下待派发回调，回调内再 `poll` 也取不到第二份。回调或释放器抛错只终止这次调用，不重试、不追回所有权，后续回调继续。见[通知隔离](src/shared/notify.ts)。
- `maxReadyRetainFrames` 默认 60。若在刷新计数为 F 时就绪，保留 N 帧，未领的条目在第 F + N + 1 次刷新派发结束后过期。即使回调预算不足也会过期。`keepCallbacks: true` 仅让带回调的条目免于过期，仍可取消或关闭。单靠时间流逝不会推进帧计数。

## 取消和释放

| 调用 `channel.cancel(id)` 时 | 可观察结果 |
| --- | --- |
| 排队 | 撤单并归还配额，执行器不启动。 |
| 在途 | 立即变为 `missing` 并撤销通知。禁止强停宿主协程，实际结算才归还执行槽和总配额。 |
| 就绪 | 移除未领取的结果。已领取、已撤销或不存在的 ID 再取消无效。 |

通道用 `releaseValue` 回收过期、取消、关闭或晚到丢弃的**未领取成功值**。成功值一旦经轮询或回调交付，由接收方释放。接收方也要复核当前请求代次和持有者是否仍有效，过时即释放，不能等通道再收一次。

退出时撤订阅并清理独立缓存，再 `hub.dispose()`。关闭可重复，`disposed` 为真后排队和就绪任务清空，在途结算按晚到处理。关闭 hub 不会替缓存释放已领取的值。需要立即返回结果的宿主钩子不能依赖将来还有一帧。

## 缓存和代际

`createAsyncCache(channel, { retryCooldownMs, onEvict })` 用键直接作为通道请求。同一缓存、同一键、同一代的并发访问合为一次加载（singleflight）。未命中时走通道回调，宿主执行器完成后仍须由 `flush` 派发才写入缓存。[缓存实现](src/shared/cache.ts)与[缓存反例](tests/cache.test.mjs)覆盖同步重入、拒收、冷却、过期和跨代清理。

- `get(key)` 只查成功值。`getOrLoad(key)` 命中同步返回，未命中触发或合并请求并返回 `undefined`。成功的 `undefined` 也能缓存，需区分时用 `subscribeLoad(key, onReady, priority?)` 看 `ok`。
- 订阅返回幂等退订函数，只取消自身通知。命中、冷却期内的失败、提交遭拒都可能在订阅返回前同步通知。拒收报 `load rejected` 且可立即重试。真实失败按单调毫秒冷却，默认 1000 ms，到期后再访问才重拉。排队时可用 `promote(key)` 或追加 `urgent` 订阅提权。底层票据过期后，下次加载访问会带上仍有效的订阅重拉。
- `invalidate(key)` 递增旧条目的代次（epoch），撤下待通知订阅、取消旧请求、清除结果及冷却。`clear()` 对原有全部条目做同样处理。通知期间失效，剩余订阅也不再收到旧值。迟到成功和失败都不能覆盖新一代。
- 通道把值交给缓存后由缓存持有，读取者和订阅者借用同一份值，不能分别释放。带资源的值同时配好通道 `releaseValue` 和缓存 `onEvict`。前者管未交付的值，后者管被逐出的缓存值及已交给缓存回调却发现过代的成功值。
