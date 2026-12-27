# @clock-p/runtime

本包[按子路径导出](package.json)，无根导出。[时钟、采样、JSON 与日志](#宿主原语) · [Map 与 Set 计数](#计数容器) · [类、内联和计数库的来源](#作者入口) · [宿主 API 禁令](../platform-math/README.md#共享源码的宿主-api-禁令)

## 宿主原语

在调用点从 `@clock-p/runtime` 对应子路径具名导入值，直接调用静态方法。禁止重导出、提取函数、可选调用或将命名空间传给其他函数。见[变换检查](transform.cjs)与[双端降级及裁剪用例](tests/runtime.test.mjs)。

| 子路径 | 用法与边界 |
| --- | --- |
| [`/clock`](clock.d.ts) | `Clock.nowSeconds()` 与 `Clock.nowMs()` 读取同一宿主的单调钟，用于计算间隔和预算。起点和精度取决于宿主。禁止跨宿主相减或作为日历时间。 |
| [`/profiler`](profiler.d.ts) | `Profiler.begin(label)` 和 `Profiler.end()` 在同一执行流配对，各写独立语句，标签为字符串。变换选项 `profiler` 在 Web 默认关、Roblox 默认开。Web 宿主可从 [`/profiler-web`](profiler-web.mjs) 用 `setProfilerHooks({ begin, end })` 安装回调，传 `undefined` 清除。 |
| [`/json`](json.d.ts) | `Json.encode(value)` 产生字符串，`Json.decode(text)` 返回 `unknown`。调用方检查输入和解码结果，比较递归值。互通范围为有限数、布尔、合法 Unicode 字符串、非空致密数组和字符串键纯对象。空表、空值、非有限数、稀疏数组、循环或非法文本遵循宿主行为。Roblox 的 `@inline` 方法禁止用 Json，模块私有的宿主服务缓存不能跨文件搬运。 |
| [`/log`](log.d.ts) | `Log.info(...args)`、`Log.warn(...args)` 最多展开一个末位数组或元组，其他三类原语不接受展开实参。`stripInfo` 默认关，开启后裁掉 info，独立 warn 保留。 |

变换先检查作者写法再裁剪。关闭采样会连标签一起擦除，裁掉 info 会连整个实参子树一起擦除，包括嵌套的 warn。不要在 `Log.info(advance())` 或 `Profiler.begin(nextLabel())` 中推进状态。直接在 Node 导入未变换的模块时实参仍会求值，不能据此判断发布产物的副作用。

## 计数容器

从 [`@clock-p/runtime/containers`](containers.d.ts) 具名导入 `CountedMap`、`CountedSet`。只在需要 O(1) 数量时用它们。普通 Map / Set 在 Luau 统计可能遍历，禁止读 `.size` 或调 `.size()`。数组、字符串的只读 `.length` 见[容器规则](../compiler/README.md#容器规则)。

- `new CountedMap<string, number>()` 或 `new CountedSet<number>()`，可传只读键值对数组或值数组。键和值必须排除空值。`m.set("a", 1).set("a", 2)` 后 `m.size` 为 1，重复 `add` 也不增加计数。`delete` 返回是否实际删除，只有删除成功才减一，`clear` 清零。可迭代或用 `forEach`，计数只读。
- 构造、写入、删除和计数都必须保留公开类型。先判空再用点访问，不要写 `m?.size`、`m["set"]`、`const { size } = m` 或把参数扩大成 `{ size: number }`。通过原生别名改容器会绕开维护计数的变换。
- [JS 入口](containers.mjs) 复用原生 Map 和 Set。Roblox 编译为原生容器和单独维护的 O(1) 计数。创建、修改、读取即便分属不同模块也要解析到**同一个** `counted-runtime` 实例，禁止直接改计数存储。见[类型与重复键测试](tests/containers.test.mjs)和[多模块产物检查](../compiler/tests/container-rules.test.js)。

## 作者入口

三个公开子路径各有唯一作者 `.ts`。`types` 和 `roblox` 条件指向该源码，默认条件让 Node 和打包器读取由同一源码生成的 `dist/*.js`（CommonJS）。同一 Program 只允许一个作者根，Roblox 产物也只挂载一份。`rootDir` 受限、假声明或重复根按[作者源码](../compiler/README.md#作者源码)处理。

| 入口 | 最小用法 |
| --- | --- |
| [`@clock-p/runtime/flatten-class`](flatten-class.ts) | 具名导入 `FlattenClass`、`FlattenCreate`。顶层类标 `@FlattenClass`，本类 `static Create(seed)` 只写 `return FlattenCreate(当前类, seed)`。`FlattenCreate` 必须在 emit 前消除，直接执行会抛错。`FlattenEmptyObject` 仅作空基类，参与继承时也必须进入编译。`FlattenMixinFactory` 只标受控工厂。判据见 [FlattenClass](../compiler/README.md#flattenclass)。 |
| [`@clock-p/runtime/inline`](inline.ts) | `inline` 标在合法静态方法上，调用写 `ClassName.method(args)`。仅 Roblox 展开，JS 标记不承担行为。预算、跨包和调用点见 [Inline](../compiler/README.md#inline)。 |
| [`@clock-p/runtime/counted-runtime`](counted-runtime.ts) | 供编译器生成的代码引用。手写容器用 `/containers`，不复制计数库，也不从标记模块自造同名导出。 |
