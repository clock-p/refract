import { Clock } from "@clock-p/runtime/clock";

/** 启动冷路径。时间戳均相对同一毫秒原点，异步阶段可交叠。 */
export class StartupTimer {
  private readonly marks: string[] = [];

  constructor(private readonly originMs = Clock.nowMs()) {}

  mark(label: string) {
    const elapsed = Clock.nowMs() - this.originMs;
    this.marks.push(`${label}=${elapsed - elapsed % 1}`);
  }

  summary() {
    return this.marks.join(" ");
  }
}
