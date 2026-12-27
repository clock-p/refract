# @clock-p/runtime

clock、profiler、json、log 为宿主原语。containers 提供 CountedMap、CountedSet。Roblox 端由编译器降为原生容器加 O(1) 计数，跨模块须使用同一 counted-runtime 实例。

flatten-class 与 inline 只从同名子路径导入。每个作者入口仅有一份 TS 实现，Node 与打包器读取 dist 的 CommonJS。FlattenCreate 必须在 emit 之前消除。

[宿主 API 禁令](../platform-math/README.md#共享源码的宿主-api-禁令)
