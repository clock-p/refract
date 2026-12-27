import type { AsyncChannel, TaskId } from "@clock-p/async-hub";

declare const channel: AsyncChannel<string, boolean>;
declare const ticket: TaskId<boolean>;
declare const unrelated: TaskId<string>;
const numeric: number = ticket;
channel.poll(ticket);
// @ts-expect-error 裸整数缺少必选品牌。
channel.poll(numeric);
// @ts-expect-error 不同结果类型的句柄不可互用。
channel.cancel(unrelated);
