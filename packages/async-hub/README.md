# @clock-p/async-hub

每房间调用 createAsyncHub()。共享层创建通道与缓存，宿主通过 /web 或 /roblox 绑定。submit 返回任务 ID，满载或关闭返回 undefined。poll 首次领取后释放槽位，flush 在帧头派发就绪回调。取消在途任务后，宿主结算才释放执行槽。成功领取的值由调用方释放。

[共享接口](src/shared/index.ts)
