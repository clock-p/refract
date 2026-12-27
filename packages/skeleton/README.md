# @clock-p/skeleton

共享层从根具名导入 Bone、Skeleton，以 CFrame 表示刚体姿态。宿主在加载阶段调用 /web 或 /roblox 绑定。骨名唯一，缺失返回 undefined，重名报错。仅支持正的统一尺度；整体缩放变化后重新写入带平移的偏移。

[声明](index.d.ts) · [宿主 API 禁令](../platform-math/README.md#共享源码的宿主-api-禁令)
