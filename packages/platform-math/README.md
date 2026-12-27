# @clock-p/platform-math

从根导入 Math，从 vec2、vec3、cframe、color3、rng 子路径导入值原语。宿主绑定由编译器完成。位运算使用 u32 子集，高位结果用 >>> 0 收口。随机流与浮点末位差异由业务决定精度。

## 共享源码的宿主 API 禁令

双栈工程选入共享源码门禁的 TS、Web JS 和类型声明禁止直接引用各端原生数学、向量／位姿、固定字节存储、骨骼、单调时钟、采样、JSON 和日志 API／类型，须统一改用公共包替换：

| 类别 | Roblox 侧禁用项 | Web / Node / Three.js 侧禁用项 | 禁用的后端入口与裸访问 | 公共替换者（导入入口） |
| --- | --- | --- | --- | --- |
| 标量数学 | `math` | 全局 `Math`、`MathUtils`、`Infinity`、`NaN`、`isNaN`、`isFinite`、`Number.{NaN,POSITIVE_INFINITY,NEGATIVE_INFINITY,isFinite,isNaN}`、`three` 的 `MathUtils` | `@clock-p/platform-math/web` | `Math`（`@clock-p/platform-math`） |
| 取整 | `math.round` | 全局 `Math.round` | 公共包的 `Math.round` | 最近整数且半数向上用 `Math.floor(x + 0.5)`，向下或向上用 `Math.floor(x)` 或 `Math.ceil(x)`。向零在共享源码用 `Math.modf(x)[0]`，Web 宿主可用 `Math.trunc(x)`。 |
| 二维向量 | `Vector2` | `three` 的 `Vector2` | `@clock-p/platform-math/{vec2-web,roblox}`；裸成员访问／解构／索引访问类型 | `Vec2`（`@clock-p/platform-math/vec2`） |
| 三维向量 | `vector`、`Vector3` | `three` 的 `Vector3` | `@clock-p/platform-math/{vec3-web,roblox}`；裸成员访问／解构／索引访问类型 | `Vec3`（`@clock-p/platform-math/vec3`） |
| 刚体位姿与旋转序 | `CFrame`、`Enum.RotationOrder` | 全局 `Matrix4`、`three` 的 `Matrix4` | `@clock-p/platform-math/{cframe-web,roblox}`；裸成员访问／解构／索引访问类型 | `CFrame`、`RotationOrder`（`@clock-p/platform-math/cframe`） |
| sRGB 颜色 | 原生 `Color3` | `THREE.Color`、`three` 的 `Color`、`three/src/math/Color.js` | `@clock-p/platform-math/color3-web`；裸成员、解构、索引与对象身份比较 | `Color3`（`@clock-p/platform-math/color3`） |
| 独立随机流 | 原生 `Random` | — | `@clock-p/platform-math/rng-web`；裸成员访问／解构／索引访问类型（句柄身份比较允许 `===`） | `Rng`（`@clock-p/platform-math/rng`） |
| 固定字节存储 | `buffer` | `Buffer`、`DataView`、`ArrayBuffer`、`SharedArrayBuffer`、`ArrayBufferLike`、`ArrayBufferView`、全部 TypedArray 及其 `*Constructor`、`node:buffer` / `buffer` 的 `Buffer` / `SlowBuffer` | `@clock-p/buffer/{web,web-host,roblox}`（含 `.d.ts` 与三斜线引用）；裸成员访问／解构／索引访问类型 | `Buffer`（`@clock-p/buffer`） |
| UTF-8 文本编解码 | 原生 `utf8` | `TextEncoder`、`TextDecoder`（含 `node:util` / `util`） | `@clock-p/buffer/utf8-web`（普通 ASCII 键名继续使用原生 `s.length`） | `Utf8`（`@clock-p/buffer/utf8`） |
| 单调时钟 | `os.clock`、全局 `tick` | `performance.now`，含 `node:perf_hooks` / `perf_hooks` 的来源 | 宿主别名、解构、宽键与索引类型 | `Clock.nowSeconds()`、`Clock.nowMs()`（`@clock-p/runtime/clock`） |
| 异步调度 | 全局 `task`、`coroutine`、旧式 `wait/spawn/delay` | 全局 `Promise` / `PromiseLike` （含类型） | 两端禁异步函数、等待和动态导入 | 存档重试、模型加载等异步操作由宿主驱动执行 |
| 采样 | `debug.profilebegin`、`debug.profileend` | — | `@clock-p/runtime/profiler-web`，含重导出 | `Profiler`（`@clock-p/runtime/profiler`） |
| JSON | `HttpService.JSONEncode`、`HttpService.JSONDecode` | 全局 `JSON` | 宿主方法取值、解构及索引类型 | `Json`（`@clock-p/runtime/json`） |
| 日志 | 全局 `print`、`warn` | 全局 `console` | 全局别名、解构及类型查询 | `Log`（`@clock-p/runtime/log`） |
| 骨骼与骨架 | 原生 `Bone`、全局 `Skeleton` | `three` 的 `Bone`、`Skeleton`（含 `THREE.Bone`、`THREE.Skeleton`） | `@clock-p/skeleton/{web,web-host,roblox}`（含 `.d.ts` 与三斜线引用）；`Bone` / `Skeleton` 裸成员访问（如 `b.Transform`、`b.position`、`s.bones`、`s.anchor`、`s.carriers`）／解构／索引访问类型 | `Bone`、`Skeleton`（`@clock-p/skeleton`）；宿主绑定 `bindRobloxSkeleton` / `bindThreeSkeleton` 仅放在各端宿主边界 |

检查覆盖全部间接和类型途径：包括 `globalThis` / `window` / `self` / `global` / `_G` / `THREE` 间接访问、别名、类型标注、类型导入、`/// <reference types="..." />` 三斜线引用、泛型约束、交叉类型、索引访问类型、静态索引、变量／参数／赋值解构与已识别底层值的裸成员访问。
