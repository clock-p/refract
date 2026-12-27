# @clock-p/skeleton

[宿主绑定与释放](#绑定和释放) · [缺骨、重名与索引](#查骨和拓扑) · [空间与缩放](#姿态和缩放) · [宿主 API 禁令](../platform-math/README.md#共享源码的宿主-api-禁令)

## 绑定和释放

共享层从 `@clock-p/skeleton` 具名导入 [`Bone`、`Skeleton`](index.d.ts)，从 `@clock-p/platform-math/cframe` 导入 `CFrame`。根入口只提供类型，由[原语变换](../primitives/README.md#选区和双端改写)绑定操作。宿主加载完成后建立绑定，向共享层借出句柄。动作混合、播放时机、蒙皮对象和模型寿命由调用方管理。

| 宿主入口 | 加载与收尾 |
| --- | --- |
| [`@clock-p/skeleton/web`](web.d.ts) | `bindThreeSkeleton({ anchor, root, restPose: "current" })` 在当前局部姿态就是参考姿态时使用。也可给覆盖每根骨的参考姿态表，显式 `bones` 优先于遍历 `root`。`anchor` 是非骨的 Object3D，`studsPerUnit` 默认 1。已绑定骨不可再次绑定。结束时 `unbindThreeSkeleton(s)`，可重复解绑，旧绑定停止使用。 |
| [`@clock-p/skeleton/roblox`](src/roblox/index.ts) | `bindRobloxSkeleton(root, options?)` 接收 Model 或 BasePart，锚点默认取 root，根骨直接父级必须是 BasePart。可显式传 `bones`，默认遍历不穿透嵌套 Model，要穿透才设 `traverseNestedModels: true`。无对称的解绑函数，退出时移除持有的引用。 |

绑定集合必须包含每根骨的全部父骨，禁止重复传入同一根骨、在骨链内夹非骨节点或让锚点受已绑定骨驱动。绑定失败先检查层级与参考姿态。模型替换、改名或改拓扑后应重新绑定。先停止读写并丢弃旧索引、列表和借用句柄，借用者不能销毁宿主骨。见[Web 校验与解绑](web.mjs)及[边界用例](tests/skeleton.test.cjs)。

## 查骨和拓扑

`Skeleton.findBone(s, name)` 唯一命中才返回骨。未找到返回 `undefined`，**查询重名时抛错**，绑定成功不能证明名字唯一。有必需骨时在加载阶段逐个核对。句柄身份可用 `===`，禁止直接读写 `b.Transform`、`b.position`、`s.bones` 或解构底层对象。

- `getBones(s)` 与 `getParentIndices(s)` 是绑定期稳定的只读拓扑序，零基，父索引小于子索引。可有多根，`getRoots(s)` 中各根的父索引为 -1，`Bone.getParent(b)` 返回 `undefined`。
- `Skeleton.getBoneIndex(s, b)` 对外来骨返回 -1。`getChildren(s, b)` 返回借用的直接子骨列表，叶骨为空。查询子骨及骨架空间姿态时传外来骨会抛错。

## 姿态和缩放

- `Bone.getRestLocal(b)` 读相对直接父节点的参考姿态 R。`getPoseOffset` 读沿参考骨局部轴的偏移 D，`getPoseLocal` 读完整局部姿态 L，满足 `L = R * D`。写入都是覆盖。`Bone.setPoseOffset(b, CFrame.identity)` 或 `Bone.resetPose(b)` 恢复参考姿态。把同一个单位位姿传给 `setPoseLocal` 会把骨移到父原点。整副复位用 `Skeleton.resetPose(s)`。
- `Bone.getPoseWorld` 读世界姿态 W，`setPoseWorld` 按当前父姿态反算。`Skeleton.getAnchorWorld(s)` 读锚点 A，`getPoseInSkeleton(s, b)` 读 `A⁻¹ * W`，`setPoseInSkeleton` 写对应姿态。`getRestInSkeleton` 保留当前锚点、载体和尺度，按链上所有偏移归零求参考姿态。
- 平移统一用 stud。锚点与载体仅支持正均匀尺度，骨自身保持刚体，Web 骨使用单位尺度、零 pivot，不允许剪切或镜像。整体尺度变化后重新写入带平移的偏移，不能沿用先前尺度下的位移。见[双端读写降级](transform.cjs)。
