# @clock-p/primitives

[查禁止项和替换写法](#共享源码速查表) · [选区、Vite 与双端改写](#选区和双端改写) · [跨文件检查与报错](#跨文件检查)

## 共享源码速查表

选入共享层的作者源码、Web JS 和声明文件遵守同一边界。单端依赖放在宿主绑定层，禁止通过类型、重导出、别名或索引绕过检查。逐项替换见[宿主 API 禁令](../platform-math/README.md#共享源码的宿主-api-禁令)。

| 看到的写法或报错 | 改法 |
| --- | --- |
| `跨端源码禁止导入单端模块`，例如从 `@clock-p/skeleton/web` 导入类型 | 共享代码从 `@clock-p/skeleton` 导入 `Bone`、`Skeleton`。Web 或 Roblox 绑定函数由各自宿主调用。`import type`、`export ... from`、`import("…")` 类型和字面量 `require` 都会检查。 |
| `Math.round`、原生向量、宿主 `Buffer`、`os.clock` | 从 `@clock-p/platform-math` 具名导入 `Math` 并明确取整方向。向量用 `/vec2` 或 `/vec3`，字节用 [Buffer 与 Utf8](../buffer/README.md#固定长度读写)，计时用 [Clock](../runtime/README.md#宿主原语)。 |
| `~x`、`x >> n`、`x >>= n` | 用 `(x ^ 0xffffffff) >>> 0`、`x >>> n`、`x >>>= n`。移位量 0 至 31，含第 31 位的结果显式 `>>> 0`。见 [u32](../platform-math/README.md#数值和位运算)。 |
| 数组、字符串 `.size()`，给 `.length` 赋值，或原生 Map / Set 读 `.size`、调 `.size()` | 数组、字符串只读 `.length`，保留内建类型。需要 O(1) 计数用 [CountedMap / CountedSet](../runtime/README.md#计数容器) 的只读 `.size`，不能用结构类型伪装。 |
| `PromiseLike`、宿主异步返回值、`task.wait()` | 把实际异步执行移入宿主，向共享层传[通道](../async-hub/README.md#创建与接线)，提交后用回调或轮询一次领取。把 `.then` 改成 `await` 仍违反共享层禁令。 |
| `roblox-compat`、不支持的 `?.`，或函数 `call` / `apply` / `bind` | 改用直接调用，保留接收对象和短路顺序。核对[可选链支持集](../compiler/README.md#optional-chain)与[正反例](tests/roblox-compat.test.cjs)。 |

**共享选区零异步。** 禁止 `async` 函数、方法和箭头，`await`、`for await`、`await using`、动态 `import()`，全局 `Promise`、`PromiseLike`、`PromiseConstructor` 的值与类型，包含宿主导出间接返回的 Promise。Roblox 的 `task`、`coroutine` 整个命名空间和全局 `wait`、`spawn`、`delay` 同样禁用。宿主驱动和平台适配文件可以用本端异步机制，负责把结果收口，不能把宿主类型带入共享签名。

## 选区和双端改写

按实际作者文件确定一份共享选区，Vite、源码同步和跨文件检查使用同一范围。宿主文件可参与类型解析，无需因此把它也选成共享作者文件。只传目录时注意不要混入宿主驱动。下列公开子路径见[包导出](package.json)。

- Web 用 [`@clock-p/primitives/vite`](vite.cjs)，传 `shared(fileName)` 谓词。省略谓词不会自动选中共享文件。先对匹配的作者源码做[导入检查](portable-imports.cjs)，再做单文件宿主、异步和 Roblox 兼容语法检查及原语降级。必须在类型擦除和生成后端导入前检查原文。`importsOnly(fileName)` 缩小单文件语法检查范围，不能放行单端导入。`robloxCompat` 默认开启。
- Roblox 用 [`@clock-p/primitives/transform`](transform.js) 的 program 入口。在同一个 Program 下依次改写数学、字节、骨骼、运行时原语。接入[编译预设](../compiler/README.md#编译预设)时只注入一次。`profiler`、`stripInfo` 的实参裁剪见[运行时合同](../runtime/README.md#宿主原语)。
- 源码同步可用 [`@clock-p/primitives/rewrite`](rewrite.cjs) 的 `rewriteSource(source, fileName, target, options)`，目标为 `"web"` 或 `"roblox"`，通过 `shared` 谓词或 `enforce` 指定检查范围。返回改写字符串，无改动时返回 `undefined`，保留原文。`postprocess` 会替换默认字节改写。原语降级本身不能代替作者导入检查，Roblox 目标也不会重复执行 Web 的整套兼容语法检查。

## 跨文件检查

在消费工程对实际共享目录执行 `check-shared --tsconfig tsconfig.json --mode full src`，示例假设 `src` 全部共享。`check-shared` 是包的 bin，程序入口是 [`@clock-p/primitives/check-shared`](check-shared.js) 的 `checkShared`。显式文件或目录决定选区，省略时取 tsconfig 文件列表。递归目录跳过 `node_modules`、`out` 和 `.ts-out`。空选区报错。

| 模式 | 阶段 |
| --- | --- |
| `basic` | 解析消费工程和插件，检查原始导入、宿主访问与 Roblox 兼容性，加载原语并在隔离输出目录调用真实 rbxtsc。保留已有插件，不自动补齐下面两层。 |
| `full` | 缺省补齐 [`@clock-p/compiler/containers`](../compiler/README.md#容器规则) 及其诊断、[`@clock-p/primitives/no-promise-chain-transform`](no-promise-chain-transform.js)。后者检查 Promise 链、动态成员和私有入口，不能替代共享层零异步检查。 |

- 未指定模式时，有已配置的构建插件或显式容器、Promise 变换时选 full，否则 basic。`--container-transform`、`--promise-transform` 指定对应工厂，`--container-plugin` 配套容器诊断。显式路径不会移除已有的不同插件，替换时同步整理配置，避免跑两遍。`--counted-runtime-module` 用于新补入的容器阶段。`--imports-only` 只能点名已选文件，跳过该文件的宿主和兼容预检，仍保留导入、已启用的容器诊断及编译。
- 成功核对返回的 `mode`、`files`、`enabled` 和 `disabled`。失败按 `file:line:col` 与原诊断先查导入、跨文件类型和速查表。出现 `invalid transformer factory`、`transformer ... not found` 或插件解析 warning，停止使用该产物，按[安装与插件顺序](../compiler/README.md#编译预设)及[唯一作者根](../compiler/README.md#作者源码)追查消费方的实际解析路径。
- 单文件通过仍可能漏掉其他文件返回的原生容器或 Promise。最终用同一代表输入对照真实 Web / Node 与 Luau 产物，不能只靠注入宿主函数的夹具。见[跨文件与缺插件用例](tests/check-shared.test.cjs)、[原语聚合与双端输出](tests/primitives.test.cjs)和[异步与兼容反例](tests/roblox-compat.test.cjs)。
