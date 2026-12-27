# @clock-p/primitives

使用 @clock-p/primitives/vite 的 shared 谓词选择共享源码。Roblox 使用 @clock-p/primitives/transform。跨文件执行 check-shared --tsconfig tsconfig.json --mode full src，默认启用容器规则和 no-promise-chain-transform，显式替换使用 --container-transform、--promise-transform。

## 共享源码速查表

共享源码禁止导入宿主入口。使用无符号右移 >>>，反转用 (x ^ 0xffffffff) >>> 0。数组与字符串读 length，原生 Map/Set 禁读 size。需要计数时使用 runtime/containers。

[宿主 API 禁令](../platform-math/README.md#共享源码的宿主-api-禁令)
