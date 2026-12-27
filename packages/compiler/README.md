# @clock-p/compiler

| 任务或报错 | 直达 |
| --- | --- |
| 接编辑器、构建、插件解析 warning | [编译预设](#编译预设) · [作者源码与 rootDir](#作者源码) |
| 长度、计数或 TS92001 至 TS92005 | [容器规则](#容器规则) |
| 写类、创建实例、初始化错位 | [FlattenClass](#flattenclass) · [Create 与 Init](#create-与-init) · [字段默认值](#字段默认值) · [调用父方法](#调用父方法) |
| 用工厂组合继承层 | [FlattenMixinFactory](#flattenmixinfactory) · [应用身份与装饰器](#应用身份与装饰器) |
| 消除静态调用、超预算或求值顺序改变 | [Inline](#inline) · [调用位置与求值](#调用位置与求值) · [展开预算](#展开预算) |
| 跨文件、跨包导入报错或名字被遮蔽 | [依赖和公开路径](#依赖和公开路径) · [全局值与词法作用域](#全局值与词法作用域) |
| 短路、接收对象、抛错、字符串或原型赋值 | [Optional chain](#optional-chain) · [Roblox 兼容](#roblox-兼容) |
| Node 数值循环和平台绑定 | [Node 平台](#node-平台) |

变换只负责把允许的作者写法编译为目标产物。对需改写的标记，无法保持合同就应编译失败，禁止保留普通调用、另写运行时兜底或让测试使用第二套语义。共享选区还须满足[共享源码速查表](../primitives/README.md#共享源码速查表)。某个变换能处理一种语法，不代表它通过了共享门禁。

## 编译预设

**编辑器。** TypeScript 语言服务的 `plugins` 项用 `name: "@clock-p/compiler"` 加载[根插件](index.js)，默认同时做容器和可选链诊断。`optionalChain: false` 只保留容器诊断，不能关闭构建期的语法约束。

**构建。** 用[已导出的 CJS 子入口](package.json)。在 rbxtsc 插件配置中，`transform` 指向消费工程能实际解析的物理文件，`type` 用 `"program"`，例如由消费方解析 `@clock-p/compiler/flatten` 得到 `flatten.js` 的路径。装饰器采用 `experimentalDecorators` 模式。每个阶段共用同一 TypeScript 实例和 Program。核对 `projectRoot`、`include`、`exclude` 与真正编译的文件，不能只核对入口文件。

直接组织 TypeScript 发射时，从 [`@clock-p/compiler/preset`](preset.js) 加载工厂，`preset(program, config, { ts })` 返回 `before` 数组。`config.target` 必须为下表之一。`afterFlatten`、`primitives`、`afterContainers` 都是宿主提供的变换工厂数组，默认空。已有完整编译链时不要叠加第二套。

| 目标 | 顺序与触发条件 |
| --- | --- |
| `"roblox"` | [flatten](flatten.js) → `afterFlatten` → [inline](inline.js) → `primitives` → [containers](containers.js) → `afterContainers` → [rbxts-compat](rbxts-compat.js) → [optional-chain](optional-chain.js)。单独装 `/inline` 也要指定 `target: "roblox"` 才展开。 |
| `"js"` | flatten → `afterFlatten` → `primitives` → 条件加载 [node-platform](node-platform.js)。只有配置了 `globalMembers`、`runtimeImportPath` 或 `runtimeModuleFile` 才追加最后一步。无 inline 和容器降级。 |

- 需要原语降级时显式接入 [`@clock-p/primitives/transform`](../primitives/transform.js)。预设原样传递配置，JS 链的宿主工厂须给原语传 `target: "web"`，不能把预设的 `"js"` 直接传给[数学变换](../platform-math/transform.cjs)。Roblox 先拍平再内联，才能识别改写后的 `static Init` 调用和跨文件引用，随后处理剩余原语与容器。
- 发现插件解析 warning 即判失败。先从消费工程核对安装、[作者源码](#作者源码)和工厂导出，再看顺序与选区。类型检查通过仍需核对真实 rbxtsc、Luau / Lune 和 JS 输出，不能只看编辑器或变换前的 TS。见[语言服务、作者根与 Node / Vite 消费用例](tests/consumer.test.js)、[多模块计数与 Lune 用例](tests/container-rules.test.js)和[原语对照](../primitives/tests/primitives.test.cjs)。

## 作者源码

[作者入口](../runtime/README.md#作者入口)只有 `@clock-p/runtime/flatten-class`、`@clock-p/runtime/inline`、`@clock-p/runtime/counted-runtime`。同一 Program 中它们必须归到一个公开的作者根和该根的真实 `.ts` 实现。检查消费方解析结果，不能用同名声明、重写的标记、打包后的 JS 或第二份计数库顶替。用到的 `FlattenEmptyObject`、整条基类和工厂链必须一起编译。

受 Roblox `rootDir` 限制时按以下顺序处理。

1. 编译前从 [`@clock-p/compiler/runtime-source`](runtime-source.js) 调 `syncRuntime(target, project)`。`project` 是解析已安装 runtime 的消费目录，省略取当前工作目录。`target` 选编译范围内专用目录，工具会写三个作者文件及其 `package.json`，不要指向工程根。
2. 在 `paths` 中把上面三个完整子路径分别映射到该目录的 `flatten-class.ts`、`inline.ts`、`counted-runtime.ts`，排除其他作者副本。`@clock-p/runtime/containers` 仍从已安装包解析公开类型。检查生成代码的 `countedRuntimeModule` 与映射是否一致。
3. 将产物挂载到唯一的共享模块目录，确认创建容器、跨模块写入和读取使用同一实例。检查 `FlattenCreate` 已消除，继承自空基类的实例也能在目标端创建。

`Expected public @clock-p/runtime author .ts implementation` 表示发现声明文件或导出目标不对。`Multiple @clock-p/runtime author roots` 表示同一 Program 混入不同目录。先修映射与选区再编译。相同文件内容不能消除重复根。若是 `multiple public access paths`，另查[公开导出歧义](#依赖和公开路径)。见[重复根、假声明和伪造标记反例](tests/consumer.test.js)。

## 容器规则

编译器按 TypeChecker 的内建类型和公开导入来源识别容器，默认覆盖 `src/**/*`、`packages/**/*`，可按 `projectRoot` 配置范围。见[文件匹配与类型判断](container-shared.js)、[语言服务](container-plugin.js)和[产物变换](containers.js)。

| 诊断 | 改法与验证 |
| --- | --- |
| 92001、92003、92004 | 数组和字符串只读 `.length`，不调用 `.size()`，不写长度。Roblox 会降低为原生长度并保持可选链。`ArrayLike`、只有 iterator 的结构和普通对象的同名字段没有此保证。修复来源类型，必要的断言留在底层，不手写 size 适配。 |
| 92002 | 原生 Map、Set 及只读变体禁 `.size` 和 `.size()`，在 Luau 统计会遍历。需要 O(1) 数量改用[计数容器](../runtime/README.md#计数容器)。同名自定义字段不据名字改写。 |
| 92005 | 保留 Counted 类型和直接构造、修改、只读 `.size`。不能让构造器作为值逃逸、把普通值断言成已登记容器、扩大成丢失计数操作的接口，或解构和对象展开容器。联合类型先收窄，禁可选修改和可选计数。索引形式仅支持字面量 `get`、`has`、`forEach` 的直接普通调用。 |

核对跨文件返回值、参数、数组项和 `forEach` 的第三个参数也保留类型。`satisfies` 可用于检查形状，前提是推断仍保留原类型。`countedRuntimeModule` 默认 `@clock-p/runtime/counted-runtime`。跨模块读数错误先查实例是否重复，再查写入是否绕过变换。见[正反例与最终产物](tests/container-rules.test.js)。

## FlattenClass

[类声明](#类和继承链) · [Create 与 Init](#create-与-init) · [字段默认值](#字段默认值) · [父方法](#调用父方法) · [工厂](#flattenmixinfactory) · [装饰器与产物](#应用身份与装饰器)

从 `@clock-p/runtime/flatten-class` 具名导入标记。拍平改变运行时布局，作者仍用真正的 TypeScript 继承。最小形状可对照[消费测试](tests/consumer.test.js)。

```ts
import { FlattenClass, FlattenCreate, FlattenEmptyObject } from "@clock-p/runtime/flatten-class"

@FlattenClass
class Item extends FlattenEmptyObject {
    value = 2
    static Create(seed: { value: number }) {
        return FlattenCreate(Item, seed)
    }
}

const item = Item.Create({ value: 7 })
```

这里 `item.value` 是 7，传入对象本身已成为实例。`FlattenEmptyObject` 只提供空基类，继承它不会自动得到其他领域能力。需要加初始化逻辑时改 `Init`，不要包装 `FlattenCreate`。

### 类和继承链

- `@FlattenClass` 只用于顶层具名类声明，唯一局部例外是[合法工厂内的层](#flattenmixinfactory)。有父类时必须是标记类或受支持的工厂应用。继承标记类的子类也必须标记。基类须能静态解析，整条链处在同一 Program 和变换范围内。
- 禁止类表达式、混用其他类装饰器、构造函数、访问器、`#private`、静态块、计算成员名和下述范围外的 `super`。整个继承视图中，实例字段和实例方法不能同名冲突。
- 保留成员名 `__flatten_is_a`、`__flatten_ctor`、`__flatten_init_dispatch`、`__flatten_init_default_value`、`__flatten_init_own_default_value` 以及前缀 `__flatten_init_inherited_default_value_`，禁止声明或依赖。遇合成名称冲突应改本地绑定。
- 保留 `extends`、`protected`、`override`、泛型约束及 `instanceof` 的类型窄化，不用伪造字段替代继承。运行时 JS 断开静态构造器继承，实例可见的成员和 Luau 类表成员都按拍平结果确定，不能依赖原型链或元表 `__index` 的父层查找兜底。弱类型反射和动态查找不在静态识别保证内。

[类检查](flatten/contracts.js) · [符号和选区](flatten/symbols.js) · [类与调用点变换](flatten/classes.js)

### Create 与 Init

| 时点 | 规则 |
| --- | --- |
| 编译时检查创建入口 | 可实例化类必须自有 `static Create(seed)` 方法，唯一参数为直接标识符，方法体只允许 `return FlattenCreate(当前类名, seed)`。禁止 `new`、继承静态 Create、属性形式、别名或命名空间中转、局部中转、包装及额外逻辑。残留 `FlattenCreate` 即编译失败。 |
| 编译时检查初始化入口 | `static Init(self)` 可省略。声明时只有一个直接标识符参数，不能可选、带默认值、解构或 rest，返回类型省略或写 `void`，不能用属性形式。两种方法本身允许仅供类型检查的类型参数，叠加内联时还要遵守 [Inline](#inline) 的限制。 |
| 运行时创建 | 直接复用 seed，只有签名允许且未提供 seed 时才新建空对象或表。在设置原型或元表前拒绝已是拍平实例的 seed。不能把 `Item.Create(seed)` 的结果再交给 `Item.Create`，也不能复用同一对象创建第二个实例。 |
| 运行时初始化 | 先补缺省字段，设置原型或元表后，从当前类向上选最近实际声明的 Init，存在时自动调用一次。不会把父子 Init 自动串起来。显式 `SomeClass.Init(instance)` 仍指该类的有效目标，链上找不到声明会报错。公开 Init 不参与静态继承。 |

遇到 `Create must be declared on the current class`，检查调用方指定的类是否自己声明了 Create。遇到 `Init call target must resolve to a declared Init`，检查显式调用指向的继承链，不能假设每个类都有 Init。

把需要无条件执行或依赖完整实例的逻辑写进 Init。它与默认值补齐彼此独立，不能用初始化器副作用替代。禁止依赖内联才能成立的创建或初始化行为。见[构造、重复种子与初始化](flatten/runtime.js)和[入口识别](flatten/contracts.js)。

### 字段默认值

1. 按拍平后的最终字段来源决定默认值，同名字段只补一次。父类 `x = 1`，子类只写 `declare x: number` 仍取 1。`declare` 仅描述类型，可留下装饰器声明壳，不形成运行时字段或别名。子类显式 `x = 2` 或 `x = undefined` 才替换父默认值来源，类型仍须兼容。
2. 简单值可落在原型或类表共享，包括字符串、数字、布尔、`undefined`、无插值模板以及带正负号的数字字面量。受支持的不可变数学常量与构造也可共享，例如 `Vec3.zero`、`Vec3.create(1, 2, 3)`、`CFrame.identity`、`Color3.create(1, 0, 0)`。宿主侧可识别 `new Vector3(...)`、`new CFrame(...)`、`new Color3(...)` 等形状，不能因此在共享选区使用宿主 API。
3. 其余初始化器仅在创建时发现 `seed.field === undefined` 才求值。数组、对象、`Rng.create(42)` 等可变值按实例补齐，已有值包括 0、`false` 和空字符串都会保留。实例字段初始化器禁用 `this`，可以引用原声明作用域的导入、顶层值、局部常量和函数。跨文件继承不改变引用来源。

[默认值分类](flatten/contracts.js) · [最终字段与补值](flatten/fields.js)

### 调用父方法

只有最终顶层标记类自己声明、显式写了 `override` 的非静态实例方法，才能在当前方法体内直接点调用同名 `super.method(args)`。应用全部工厂后，有效直接父层必须已具备同名实例方法。TypeScript 检查签名、可见性和实参，变换另查位置及父层目标。任一失败即编译报错。

允许常规类型参数、普通和展开实参，按源码顺序和次数求值。禁止跨箭头、嵌套函数或类调用，禁止不同名、读取函数值、动态索引、可选调用、赋值、`call`、`apply`、`bind`，静态成员、工厂局部层、Create 和 Init 都不能用 `super`。JS 保留实例 `super.method(...)`，Luau 直接把 `self` 传到有效父层，不为此按实例包装、按调用分配闭包或参数数组，也不复制父方法体。写两次就调用两次。见[父方法校验](flatten/contracts.js)。

### FlattenMixinFactory

`@FlattenMixinFactory` 单独标记顶层类中的一个静态工厂方法。持有者可以是普通辅助类或标记类。只在标记类的 `extends Mixins.withX(Base)` 中直接调用，基类必须可静态解析。禁止普通调用、取引用、赋值、解构或先保存结果再继承，例如 `const Parent = Mixins.withX(Base)` 后写 `extends Parent`。

一个工厂方法接收**一个直接标识符形式的基类参数**，可设默认值。只有提供了默认值才能写 `extends Mixins.withX()`。工厂体按下表从上到下书写，禁止额外分支、循环、提前返回或第二个类。

| 位置 | 允许的形状 |
| --- | --- |
| 层声明前 | 零或多条 `const` 直接标识符声明、具名函数声明。不得直接或间接引用基类参数或待返回的局部类值。 |
| 唯一局部层 | 一个具名 `@FlattenClass class Layer extends Base { … }`。基类可带括号、仅类型的断言或 `satisfies`。仅当工厂参数有默认值时，局部层才可改为直接继承另一个静态可解析的标记基类（intrinsic base）。 |
| 层声明后 | 零或多条表达式语句，可检查本次应用、读该层类值或写它的静态属性。不能追加声明或重绑 `Layer`。变换检查语句形状，不推断任意 API 的纯度。 |
| 最后 | `return Layer`，可带括号、仅类型的断言或 `satisfies`，必须返回刚声明的同一个类值。 |

局部层可写实例字段与方法、`declare` 字段、普通静态字段与方法。遵守[基本类禁令](#类和继承链)，另禁 `super`、`static Create`、`static Init`、方法和静态成员装饰器。只有普通实例字段可加装饰器。初始化逻辑放到最终类的 `static Init(self)`。

局部层的字段、方法与装饰器可用原文件导入、顶层值和工厂局部常量或函数。除 `extends Base` 外，只有普通静态字段初始化器能引用基类参数或局部层自身的运行时类值，例如为每次应用建立元数据。若实例要默认持有同一个局部常量，可用同名静态字段镜像，例如 `static meta = metadata` 和 `readonly meta = metadata`。见[工厂检查与局部捕获限制](flatten/mixins.js)。

### 应用身份与装饰器

- 每一次 `extends Mixins.withX(Base)` 都在编译期确定顺序，并在运行时得到独立的应用层类值。每次应用只求值一次，字段、方法、元数据和初始化共用本次结果。产物不能把原调用留成用户可见的动态基类，也不提供可直接调用的运行时工厂。工厂方法按普通静态成员规则保留，标记本身必须消除。
- 应用层有自己的身份、默认值和方法局部状态，不加入最终类的公开继承身份。不同应用不能意外共用可变局部状态。方法、字段初始化器和装饰表达式仍在原模块词法环境内创建，显式捕获的模块变量仍然共享。把成员复制到使用方再补导入会改变闭包语义。
- 顶层标记类的自有实例字段、实例方法、普通静态字段和静态方法可保留普通装饰器，交给后续编译阶段执行。字段装饰器可留在 `declare` 壳上，装饰先于默认值赋值，赋值可能覆盖或触发装饰器定义的属性行为。装饰器不参与拍平汇总，不能假设能看到全部继承字段。
- 局部层字段装饰器每次应用独立执行，目标是该应用层。按这一层为键保存到外部的元数据不会自动复制或继承到最终类。
- 参数装饰器禁止。普通装饰器不得修饰 Create、Init 或内部保留入口。标记类中 `@inline` 仅允许用于 `static Init`，一旦使用还须通过[内联候选类检查](#inline)，例如该类其他成员若带普通装饰器，不能同时内联 Init。

核对[应用层与闭包](flatten/classes.js)、[字段与别名](flatten/fields.js)及[运行时身份](flatten/runtime.js)。排查跨文件差异时，用同一工厂构造两个子类，分别检查局部对象不共享、模块常量仍共享、装饰次数和每个实例的默认值来源。

## Inline

[调用与求值](#调用位置与求值) · [预算](#展开预算) · [跨包依赖](#依赖和公开路径) · [全局值](#全局值与词法作用域) · [扩展阶段](#内联扩展)

`@inline` 仅用于 Roblox / Luau，在编译期消除受控的静态调用边界。Node 应用不装该变换，JS 中标记不承担行为。Node 可驱动编译结构测试，不能靠执行展开后的 JS 判定 Luau 语义。合法调用必须展开，不能失败后退回普通调用。

```ts
import { inline } from "@clock-p/runtime/inline"

class Bounds {
    @inline
    private static positive(x: number) {
        return x > 0 ? x : 0
    }

    @inline
    static remaining(total: number, used: number) {
        return Bounds.positive(total - used)
    }
}

const left = Bounds.remaining(9, 2)
```

- 仅从 `@clock-p/runtime/inline` 具名或命名空间导入标记。候选必须是顶层具名类中有实现体的静态方法。禁止实例方法、重载、`async`、生成器、方法类型参数、`#private`，参数只能用简单标识符，不带默认值、rest 或解构。候选类禁止静态块和运行时类或成员装饰器。类标记 `@FlattenClass` 是受支持的特例，此时只准内联静态 Init，不能改变 Create 的归属、Init 选择、继承或 `instanceof`。
- 只通过声明类直接点调用 `Bounds.remaining(a, b)`，接收者必须解析到原类符号。禁止经子类继承、局部别名、方括号、可选链、反射、`call` / `apply` / `bind` 调用，禁止读取、传递函数值或作 `typeof` 类型查询。`const f = Bounds.remaining` 已经非法。调用图不得成环。
- `public`、`private`、`protected` 静态方法都可标记。上例从合法的类内位置调用私有方法，在外部最终调用点完全展开。若仍有非公开成员残留，最终位置必须在其声明类的词法内部，子类也没有额外的 protected 例外。
- 声明形状在编译时检查。依赖能否带出、成员能否访问及展开成本按实际调用点裁决，不能因无关顶层语句、导入或未使用候选的依赖而拒绝整个模块。见[标记与声明](inline/declarations.js)、[调用图与依赖](inline/summaries.js)和[导出声明用例](tests/consumer.test.js)。

### 调用位置与求值

**方法体。** 可以使用 `for`、`for-in`、`for-of`、`while`、`do-while`、`switch`、无标签的 `break` / `continue` 和提前 `return`。多层提前返回也不能生成带标签的语句。共享门禁另禁 `for-in`。在共享方法里可用 `for (const n of values)` 遍历，遇到首个符合条件的值直接返回，末尾再处理空集合。局部变量使用标识符，禁 `this`、`super`、`arguments`、`new.target`、`import.meta`、`await`、`yield`、`var`、`try`、`with`、用户标签、内部函数或类和依赖值的类型查询。

允许直接调用顶层具名函数、其他合法内联静态方法、[受支持的全局调用](#全局值与词法作用域)，以及以当前参数或局部变量为根的普通点成员调用。受支持的全局调用结果还可以直接接一次点成员调用。成员符号、接收对象类型、被调类型和调用签名必须能确定，禁止 `any`、`unknown`、错误类型、可选调用、索引调用、提取方法值或改绑接收对象。不要把任意函数值或动态成员当成可展开依赖。

| 调用所在位置 | 允许范围与失败处理 |
| --- | --- |
| 多语句展开 | 可写 `return C.f(x)`、单声明 `const y = C.f(x)` 或 `let` 初始化、独立调用、普通赋值的直接右侧，以及算术或位运算复合赋值的直接右侧。`&&=`、`\|\|=`、`??=` 不在此列。 |
| 需要把嵌套调用提为语句 | 在单声明初始化、return、表达式语句和 if 条件中支持括号、纯类型外壳、普通一元和非短路二元表达式、条件表达式、`&&`、`\|\|`、`??` 及不带展开实参的直接函数调用参数。必须保留被调函数、各实参和分支顺序，短路跳过的分支不能提前执行。 |
| 成员调用参数、展开实参 | 需要跨参数冻结接收者和方法身份时，不自动提升。不要推迟 spread 的迭代，也不要给内联调用传 spread。必要时在原求值位置先写显式局部变量，不能任意把嵌套调用提到外面。 |
| 循环条件与更新、switch 的判断式及 case 表达式 | 仅能用不需临时量的纯表达式展开。`while (C.test(read()))` 若需暂存 `read()` 就不能展开。不能把每轮读取提到循环外，改在循环内按原时机读取并判断。 |

**求值次数。** 复杂实参从左到右各求值一次，调用与构造结果先暂存。`target[key()] += C.f(read())` 先确定目标、键和旧值，再求右侧。可能在求右侧时变化的绑定也要先固定，稳定局部变量可直接写。复合赋值始终先保留旧值。

纯表达式展开只接受单条 `return 表达式`。原始字面量、无副作用的 `void 0`、已捕获的临时量和不受后续实参改写的标识符可直接替换。只用一次的属性或索引读取还要求后续实参无副作用，且在方法体的首个副作用前读取，否则需要暂存。不支持在当前求值位置暂存时必须报错。见[调用位置与赋值](inline/hosts.js)、[语句展开](inline/statements.js)和[表达式展开](inline/expressions.js)。

### 展开预算

可写 `@inline`、`@inline()` 或 `@inline({ maxStatements: 40 })`。默认预算 10。唯一选项 `maxStatements` 使用标识符键和 1 至 200 的整数数字字面量，不能传变量。每处实际调用按最终展开的语句与声明片段计，包含实参暂存、方法体、嵌套展开、结果临时量及循环和 switch 的返回收尾。已直接替换为表达式的子调用不另算一份语句开销。调用方和被调方各守自己的预算。

遇 `statement/fragment limit`，检查该位置是否引入额外暂存或递归展开，缩小方法或在范围内明确预算。调高预算不豁免调用形式、循环依赖、公开路径和求值约束。见[选项检查](inline/declarations.js)与[片段计数](inline/statements.js)。

### 依赖和公开路径

先按真实源码定义识别依赖，再按**最终调用点**检查剩余运行时引用。不要用路径字符串、同名符号或公开别名相同推断实现相同。嵌套内联也须一路核对到最外层。

| 最终位置 | 条件 |
| --- | --- |
| 同文件 | 仍能解析到定义处原词法绑定。被参数、局部变量等遮蔽时报错。模块私有值只能留在满足此条件的位置，或在展开链中完全消失。 |
| 同包跨文件 | 必须从真实源模块具名导出，生成相对导入。不能带出闭包局部值、未导出的辅助函数或可变模块状态。 |
| 跨包 | 使用包的 `exports` 和具名公开来源。优先复用根调用或依赖原有的合法公开导入。最终文件实际解析同一说明符和导出名时仍须得到相同源码定义。 |

- 支持根字符串、根条件对象、子路径字符串和以字符串为叶子的子路径条件导出。根条件和子路径键不能混写。tsconfig 别名也要唯一指向合法公开入口。若无原公开来源，只允许直接指向定义模块的唯一公开路径，禁止为可见性新增会执行其他模块的汇总导出或包装层，也不能深导入包内源码。
- `must declare package exports`、`no public access path` 或 `multiple public access paths` 时，查包名、导出表、当前 Program 是否包含目标源文件和最终宿主的条件解析。出现 `different source identity` 时修正两个位置实际加载的模块。子路径和目标若使用通配符，每侧限一个 `*` 且须成对。不能靠新建同名文件或强制断言解决。
- 允许静态可追溯的顶层函数、常量和枚举等运行时依赖。拒绝只有声明的依赖、默认导入、无法静态确定的 `export *` 路径、`export =`、运行时值的局部别名链、计算出的运行时类成员和私有标识符。根接收者完全展开且无其他运行时引用后，原类或汇总模块的导入可以被发射器移除，不会补裸导入保留模块副作用。

[源码定义](source-identity.js) · [公开路径解析](public-access.js) · [最终调用点与访问权限](inline/expressions.js)

### 全局值与词法作用域

全局依赖必须是 TypeChecker 可见的运行时值，来自非外部模块的环境全局声明或 `declare global { … }` 扩充。外部模块局部 `declare`、导入别名和 UMD `export as namespace` 不符合。提供声明的宿主须保证同一编译目标的每个展开位置都看到同一运行时绑定。检查器只能证明词法身份。

- 允许直接读全局值、直接调用、直接构造、纯点属性读取链及单跳 `root.member(args)`。单跳调用必须保留接收者。读取的终值不能可调用或可构造，属性须有真实声明的符号，调用和构造须能解析签名。禁止依赖索引签名、动态键、`any`、`unknown` 或错误类型。
- 禁止索引、可选或间接调用、多跳接收者调用、标签模板、提取或传递函数值、以全局根或属性为赋值、更新、删除目标。禁止 `import.meta`。
- 全局值不通过补导入解决。嵌套依赖须在最外层重新解析到定义处的原始符号。参数、局部值、导入或模块绑定遮蔽时拒绝。唯一例外是 Roblox `buffer`。若函数参数等局部绑定遮蔽它，但模块作用域仍解析到同一全局值，变换可在模块级安全取别名。模块本身遮蔽仍失败。`undefined`、`NaN`、`Infinity`、`Math` 都不能仅凭名字放行。

| 禁用原因 | 名称 |
| --- | --- |
| 依赖模块、环境或当前位置 | `script`、`plugin`、`require`、`module`、`exports`、`__dirname`、`__filename`、`eval`、`getfenv`、`setfenv`、`load`、`loadstring`、`globalThis`、`window`、`self`、`global`、`_G`、`shared` |
| 观察调用栈或源码位置 | `debug.info`、`debug.traceback`、`Error.captureStackTrace`、`console.trace` |

保留受支持的 Luau 返回值和显式写入。普通 `throw`、`error`、`assert` 或 `new Error` 不因这两组限制一概禁用。不能依赖调用栈、源码位置或环境作为输入，也不保证 JS getter、模块求值副作用或内联体执行期间外部可变绑定的捕获行为。见[全局值检查](inline/bindings.js)和[最外层遮蔽检查](inline/expressions.js)。

### 内联扩展

宿主需要额外分析时，从 [`/inline`](inline.js) 的 `extras.createPass` 接入，使用同一 `ts`、转换上下文和 checker。仅在 Roblox 有内联候选时建立。按[扩展签名](transform-types.d.ts)选择回调，保留原节点的类型来源供后续 checker 和 rbxtsc 使用，不能靠全局名字猜来源。

| 回调 | 观察时点 |
| --- | --- |
| [`noteLoweredMath`](inline/expressions.js) | 数学原语在内联中降级后仍为调用表达式时。 |
| [`noteExpansion`](inline/statements.js) | 语句展开通过预算检查后，取得候选、展开语句和当前文件状态。 |
| [`afterMethod`](inline/hosts.js) | 方法体经过访问后接收并返回方法声明。 |
| [`finishSource`](inline/hosts.js) | 每个被处理源文件一次，在注入新导入之前接收语句与状态。返回替换语句，或返回 `undefined` 保持原结果。 |

## Optional chain

Roblox 在最后用 [`@clock-p/compiler/optional-chain`](optional-chain.js) 降级可选链，保留空值短路、实参求值和成员调用的接收对象。TS91001 或 `optional chain ... not supported` 先查[支持范围](optional-support.js)和[共享源码正反例](../primitives/tests/roblox-compat.test.cjs)。

| 形状 | 判断 |
| --- | --- |
| `obj?.value`、`obj?.[key()]`、`fn?.(arg())` | 缺少对象或函数时返回 `undefined`，跳过相应索引或实参计算。0、空字符串和 `false` 不能当成缺失。 |
| `obj?.method(arg())` | 检查对象。对象存在时仍是普通成员调用，不会额外容忍缺失的方法。 |
| `obj.method?.(arg())`、`obj?.method?.(arg())` | 前者仅检查方法，后者同时保护对象和方法。命中后保留原接收者，禁止拆出函数值来模拟。 |

拒绝含 `super`、私有字段、`delete obj?.x`、可选链作构造目标、标签模板或赋值目标的写法。普通调用返回值上可写 `getItem()?.x`。拒绝括号断链后的访问或调用，以及链内可选部分发生调用后再接操作，例如 `(obj?.x).y`、`(obj?.f)()`、`obj?.f().x`、`fn?.()()`。按原来要检查的对象和求值时机拆成显式判空与局部变量。未支持的形状必须编译报错，不能留给运行时兜底。内部辅助调用不需要手写或另装插件，验收看最终可执行的 Luau 与接收对象。

## Roblox 兼容

[`@clock-p/compiler/rbxts-compat`](rbxts-compat.js) 在同一 Program 的 checker 下处理选区内的受控语法。不要据此假设任意 JS 对象模型都可用。调用处避免遮蔽目标全局名。

| 作者写法 | Roblox 结果与限制 |
| --- | --- |
| `throw new Error(message)` | 抛出消息值，省略消息时为空字符串。不能依赖 JS Error 对象、堆栈或额外构造参数。 |
| `String(value)` | 单实参直接调用转为 `tostring(value)`。不承诺转换任意同名局部函数、`new String` 或多实参调用。 |
| `Class.prototype.foo = Other.prototype.foo` | 双侧原型成员直接赋值转为类表对应槽位赋值。不能据此推导整条原型链查找行为。共享选区仍禁手写原型访问。 |

扩展阶段可由宿主通过 `extras.createMacroVisitor` 提供。通用层不定义领域宏。新增兼容写法前先核对[共享语法规则](../platform-math/roblox-compat.cjs)并补真实 rbxtsc 产物用例。只有目标语句确实按预期运行，才可扩大支持范围。

## Node 平台

[`@clock-p/compiler/node-platform`](node-platform.js) 只用于 JS 产物，不加入 Roblox 链。单独加载或按[预设触发条件](#编译预设)启用。默认选择工程 `src/**/*`，其他目录显式指定 `include`。只处理能解析到环境全局声明的绑定，局部同名函数保持原样。

### 数值循环

`for (const i of $range(3, 1, -1))` 降成原生 JS 数值循环，依次得到 3、2、1，不需生成器或迭代器。`$range(start, finish, step?)` 参数从左到右各求值一次，默认步长 1，正负方向均含可达终点。方向不符时循环零次。

- 只处理 `for-of` 中直接调用全局 `$range`、以一个 `let` 或 `const` 标识符接收的形状。两个或三个实参，不支持解构、赋给已有变量、标签或 `for await`。
- 步长必须有限且非零。字面量 0 编译报错，动态步长在运行时检查，非法值抛错。`lowerRange: false` 关闭该项。单独设置 `lowerRange` 不会让预设自动加载本阶段。

### 模块映射

宿主用 `globalMembers` 把全局调用或其成员访问映射到模块局部的运行时成员。`arrayClearMember` 允许把类型可判定的数组或元组的无参 `items.clear()` 改为对指定成员传入数组。可选调用或带实参的数组清空会报错，不要假设对任意同名容器都生效。

发生映射时提供所有目标文件都能解析的稳定 `runtimeImportPath`，或用 `runtimeModuleFile` 指定相对 `projectRoot` 的源码文件，由变换为每个文件计算相对导入。两者同时提供时前者优先。缺失时报 `runtimeImportPath or runtimeModuleFile is required`。运行时实现由宿主提供，变换不会选择底层字节存储、游标或协议。检查 JS 输出中的本地模块引用、循环边界和局部同名绑定，确认 Roblox 产物没有引入 Node 运行时。
