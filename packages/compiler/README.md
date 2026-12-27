# @clock-p/compiler

语言服务使用 plugins 的 name 字段加载 @clock-p/compiler，optionalChain 设为 false 可仅启用容器诊断。构建使用 type 为 program 的物理 CJS 子入口。

Roblox 按 flatten、inline、原语、containers、rbxts-compat、optional-chain 排序。JS 使用 flatten 与原语，有宿主映射时加 node-platform。preset(program, config, {ts}) 返回 before 数组，透传同一个 TypeScript 模块。

受 rootDir 限制时用 /runtime-source 的 syncRuntime(target, project) 同步到独立编译目录，在 paths 中把三个作者子路径映射到同一目录并挂载产物。容器类型仍从 runtime/containers 解析。

[双端消费测试](tests/consumer.test.js) · [多模块计数](tests/container-rules.test.js)
