import type { AsyncChannel, AsyncChannelOptions, AsyncHub, AsyncResult } from "../shared/types.js";
import { errorText } from "../shared/notify.js";

export function createWebChannel<TReq, TRes>(
  hub: AsyncHub,
  run: (req: TReq) => Promise<TRes>,
  opts?: AsyncChannelOptions<TRes>,
): AsyncChannel<TReq, TRes> {
  return hub.createChannel<TReq, TRes>(async (req, settle) => {
    let result: AsyncResult<TRes>;
    try {
      result = { ok: true, value: await run(req) };
    } catch (cause) {
      result = { ok: false, error: errorText(cause) };
    }
    settle(result);
  }, opts);
}
