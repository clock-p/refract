# Refract

共享 TypeScript 同时服务 Web、Node 与 Roblox。编译器依赖单一作者源码，禁止在包内另建 marker 或计数库副本。宿主实现留在绑定边界。只在这里定义通用原语和变换，领域规则和接入策略由调用方提供。

按任务直接读对应合同，涉及多项时一起读。新增公共能力前先核对现有公开入口，说清缺口和不能组合解决的原因。

| 任务 | 入口 |
| --- | --- |
| 写共享源码、查跨文件类型或单端误导入 | [primitives 速查表](packages/primitives/README.md#共享源码速查表) · [选区与检查](packages/primitives/README.md#跨文件检查) |
| 选数学、位运算、向量、位姿、颜色或随机流 | [platform-math 数值约定](packages/platform-math/README.md#数值和位运算) · [宿主 API 禁令](packages/platform-math/README.md#共享源码的宿主-api-禁令) |
| 读写定长字节、位字段与 UTF-8 | [buffer 宽度和偏移](packages/buffer/README.md#固定长度读写) · [文本](packages/buffer/README.md#字节串和-utf-8) |
| 绑定骨架、查骨、改姿态 | [skeleton 绑定与释放](packages/skeleton/README.md#绑定和释放) · [缩放](packages/skeleton/README.md#姿态和缩放) |
| 宿主异步执行、取消、缓存与过期 | [async-hub 接线](packages/async-hub/README.md#创建与接线) · [结果归属](packages/async-hub/README.md#取消和释放) · [缓存代际](packages/async-hub/README.md#缓存和代际) |
| 读时钟、采样、JSON、日志、计数与作者标记 | [runtime 宿主原语](packages/runtime/README.md#宿主原语) · [计数容器](packages/runtime/README.md#计数容器) · [唯一作者入口](packages/runtime/README.md#作者入口) |
| 接编译器、查产物或写类 | [compiler 预设](packages/compiler/README.md#编译预设) · [作者源码](packages/compiler/README.md#作者源码) · [FlattenClass](packages/compiler/README.md#flattenclass) · [Inline](packages/compiler/README.md#inline) · [可选链](packages/compiler/README.md#optional-chain) · [Roblox](packages/compiler/README.md#roblox-兼容) · [Node](packages/compiler/README.md#node-平台) |

在改动包内运行 `npm ci --install-links` 和 `npm test`。改动编译器或 runtime 时额外验证真实 rbxtsc 产物、Lune 字节与 JS 输出，插件解析 warning 视作失败。入口与顺序见[编译预设](packages/compiler/README.md#编译预设)。
