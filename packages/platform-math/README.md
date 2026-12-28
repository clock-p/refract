# @clock-p/platform-math

[取整与 u32](#数值和位运算) · [向量、位姿、颜色与随机流](#值和随机流) · [共享源码的宿主 API 禁令](#共享源码的宿主-api-禁令) · [跨文件检查](../primitives/README.md#跨文件检查)

## 数值和位运算

从 `@clock-p/platform-math` 具名导入 [`Math`](index.d.ts)，用 `Math.pi`、`Math.isfinite(x)` 等静态成员。编译器按绑定改写到目标宿主，不能把全局 `Math` 换个变量名，也不能用动态键索引导入的原语。见[标量变换](transform.cjs)与[边界测试](tests/scalar.test.cjs)。

- 两端及公共包均禁 `round`。例如 `-1.5` 最近整数且半数向上取 `-1`，写 `Math.floor(x + 0.5)`。向下取 `-2` 用 `Math.floor(x)`，向上取 `-1` 用 `Math.ceil(x)`，向零截断用 `Math.modf(x)[0]`。`-1.8` 向零是 `-1`，最近整数是 `-2`。
- 共享源码位运算只用 u32 子集 `&`、`|`、`^`、`<<`、`>>>` 和相应复合赋值。移位量必须是 0 至 31 的整数。禁 `~x`、`x >> n`、`x >>= n`，依次改用 `(x ^ 0xffffffff) >>> 0`、`x >>> n`、`x >>>= n`。凡涉及第 31 位的掩码或复合结果都显式用 `>>> 0` 收口，例如 `(1 << 31) >>> 0` 得 2147483648。不要依赖宿主对移位 32 的处理。见[操作符诊断与 Node、Lune 高位对照](../primitives/tests/primitives.test.cjs)。
- 原语统一核心语义，热路径不模拟两端 float32 / float64 尾差、舍入、NaN、负零及越界行为。调用方负责输入域、比较容差、精度、量化和逐位可复现要求。

## 值和随机流

下列入口均相对 `@clock-p/platform-math`。具名导入并用静态操作，向量、位姿和颜色按不可变值处理，不读底层对象属性。宿主表示由[空间原语变换](spatial-transform.cjs)选择。

| 入口 | 选择和反例 |
| --- | --- |
| [`/vec2`](vec2.d.ts)、[`/vec3`](vec3.d.ts) | `Vec2.create(x, y)`、`Vec3.create(x, y, z)` 构造向量。用 `Vec3.x(v)` 取分量，`Vec3.add(a, b)` 得新值。精确比较用 `equals`，容差比较用 `fuzzyEq`。 |
| [`/cframe`](cframe.d.ts) | `CFrame` 表示刚体位姿，右手系，+Y 向上、−Z 向前，空间平移统一为 stud，Web 在宿主边界按 `studsPerUnit` 换算。`CFrame.toWorldSpace(parent, local)` 组合位姿，`toObjectSpace` 反算。`pointToWorldSpace` 含平移，方向用 `vectorToWorldSpace`。欧拉角按弧度输入，旋转序用 `RotationOrder`。 |
| [`/color3`](color3.d.ts) | `Color3.create(1, 0, 0)` 与 `Color3.fromRGB(255, 0, 0)` 都表示 sRGB 红色。用 `Color3.r(c)` 等读取，`Color3.equals(a, b)` 按值比较，禁止比较对象身份。见[通道与格式测试](tests/color3.test.cjs)。 |
| [`/rng`](rng.d.ts) | `Rng.create(seed)` 创建独立可变流，省略种子取宿主熵。仅承诺同平台、同版本、同种子与调用顺序可复现。`Rng.clone(r)` 从当前位置复制，随后各自推进。句柄可用 `===`。`nextInteger` 在有符号 32 位整数范围内取闭区间，`nextNumber` 默认取 `[0, 1)`，显式范围左闭右开，端点相等返回该端点。两者都要求下界不大于上界，浮点区间宽度必须有限。`shuffle` 原地修改致密数组，禁止空洞或 `undefined`。见[种子与区间测试](tests/rng.test.cjs)。 |

### 确定性随机流

从同一入口导入 [`DeterministicRng`](src/rng.ts)。同一个整数状态按相同的调用顺序推进，JS 与 Luau 都使用 Park–Miller 序列。宿主流只需在开始新一轮时提供一个种子。

```ts
import { Rng, DeterministicRng } from "@clock-p/platform-math/rng";

const seed = Rng.nextInteger(Rng.create(), 1, DeterministicRng.MAX_STATE);
const stream = DeterministicRng.create(seed, 1597);
const value = DeterministicRng.nextNumber(stream);
const saved = DeterministicRng.getState(stream);
const resumed = DeterministicRng.fromState(saved);
```

- `create(seed, offset = 0)` 要求两个非负安全整数。初始状态是二者之和模 2147483646 再加 1。读档先校验状态为 1 到 `MAX_STATE` 的整数，调用 `fromState` 原样恢复。`clone` 复制当前位置。
- `nextNumber(r, min = 0, max = 1)` 按 `state / 2147483647` 缩放，默认范围为 (0, 1)。`nextInteger(r, min, max)` 接受包含两端、跨度为 1 到 2147483646 个值的整数区间，舍弃不足一组的尾部，可能推进多次。`shuffle` 原地打乱稠密数组。
- 直接保存整数的调用方可以用 `initialState` 初始化，用 `nextState` 每次推进一步，再用 `toNumber` 转换当前值。手动指定相邻小种子时，首次数值会很接近。做分布统计时从宿主流分散取种并记下样本。
- 包安装时由同一份 `src/rng.ts` 生成 JS 和声明。使用该类的 Roblox 工程将 `@clock-p/platform-math/rng` 映射到该源码，把 `src` 加入编译范围并挂载产物。`Rng` 仍直接降到宿主，单独使用它的工程无需挂载。见[序列和混合导入测试](tests/deterministic-rng.test.cjs)。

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
| 异步调度 | 全局 `task`、`coroutine`、旧式 `wait/spawn/delay` | 全局 `Promise` / `PromiseLike` / `PromiseConstructor`（含类型） | 两端禁异步函数、等待和动态导入 | [宿主驱动通道](../async-hub/README.md#创建与接线)并结算结果 |
| 采样 | `debug.profilebegin`、`debug.profileend` | — | `@clock-p/runtime/profiler-web`，含重导出 | `Profiler`（`@clock-p/runtime/profiler`） |
| JSON | `HttpService.JSONEncode`、`HttpService.JSONDecode` | 全局 `JSON` | 宿主方法取值、解构及索引类型 | `Json`（`@clock-p/runtime/json`） |
| 日志 | 全局 `print`、`warn` | 全局 `console` | 全局别名、解构及类型查询 | `Log`（`@clock-p/runtime/log`） |
| 骨骼与骨架 | 原生 `Bone`、全局 `Skeleton` | `three` 的 `Bone`、`Skeleton`（含 `THREE.Bone`、`THREE.Skeleton`） | `@clock-p/skeleton/{web,web-host,roblox}`（含 `.d.ts` 与三斜线引用）；`Bone` / `Skeleton` 裸成员访问（如 `b.Transform`、`b.position`、`s.bones`、`s.anchor`、`s.carriers`）／解构／索引访问类型 | `Bone`、`Skeleton`（`@clock-p/skeleton`）；宿主绑定 `bindRobloxSkeleton` / `bindThreeSkeleton` 仅放在各端宿主边界 |

检查覆盖全部间接和类型途径：包括 `globalThis` / `window` / `self` / `global` / `_G` / `THREE` 间接访问、别名、类型标注、类型导入、`/// <reference types="..." />` 三斜线引用、泛型约束、交叉类型、索引访问类型、静态索引、变量／参数／赋值解构与已识别底层值的裸成员访问。

单文件检查可能看不到别处声明的类型。核对[宿主访问识别](native-access.cjs)与[间接引用测试](tests/native-access.test.cjs)，再对选区运行[跨文件检查](../primitives/README.md#跨文件检查)。仅底层驱动与显式宿主适配文件可使用各端原生接口。
