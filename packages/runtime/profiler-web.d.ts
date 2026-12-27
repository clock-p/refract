export function begin(label: string): void;
export function end(): void;
/** 宿主仅在没有活动 range 的帧边界切换。传入 undefined 恢复空操作。 */
export function setProfilerHooks(hooks: { begin(this: void, label: string): void; end(this: void): void } | undefined): void;
