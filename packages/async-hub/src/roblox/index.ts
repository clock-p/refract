import type { AsyncChannel, AsyncChannelOptions, AsyncHub } from "../shared/types.js";

export function createRobloxChannel<TReq, TRes>(
  hub: AsyncHub,
  run: (req: TReq) => TRes,
  opts?: AsyncChannelOptions<TRes>,
): AsyncChannel<TReq, TRes> {
  return hub.createChannel<TReq, TRes>((req, settle) => {
    task.spawn(() => {
      const [ok, value] = pcall(run, req);
      if (ok) settle({ ok: true, value });
      else settle({ ok: false, error: tostring(value) });
    });
  }, opts);
}
