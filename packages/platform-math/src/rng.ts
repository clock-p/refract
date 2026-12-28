import type { Rng as HostRng } from "../rng-host";

// 宿主流只提供类型，调用由原语变换降到各端。确定性流共用下方实现。
export type Rng = HostRng;
export declare const Rng: typeof HostRng;

/** Park–Miller。相同状态和调用顺序在 JS 与 Luau 上产生相同序列。 */
export class DeterministicRng {
    static readonly MAX_STATE = 2147483646;

    private constructor(private state: number) {}

    /** seed 和 offset 均为非负安全整数。分别取余后相加，避免高位种子丢失低位。 */
    static initialState(seed: number, offset = 0): number {
        const max = DeterministicRng.MAX_STATE;
        return 1 + ((seed % max + offset % max) % max);
    }

    /** 整数状态直接推进一步。最大乘积小于 2^53。 */
    static nextState(state: number): number {
        return (state * 16807) % 2147483647;
    }

    /** 把已推进的状态映射到 (0, 1)，不再消费随机数。 */
    static toNumber(state: number): number {
        return state / 2147483647;
    }

    static create(seed: number, offset = 0): DeterministicRng {
        return new DeterministicRng(DeterministicRng.initialState(seed, offset));
    }

    /** 恢复原状态，调用方先校验整数范围 1..MAX_STATE。 */
    static fromState(state: number): DeterministicRng {
        return new DeterministicRng(state);
    }

    static getState(rng: DeterministicRng): number {
        return rng.state;
    }

    static clone(rng: DeterministicRng): DeterministicRng {
        return new DeterministicRng(rng.state);
    }

    static nextNumber(rng: DeterministicRng, min = 0, max = 1): number {
        rng.state = DeterministicRng.nextState(rng.state);
        return min + (max - min) * DeterministicRng.toNumber(rng.state);
    }

    /** 闭区间。拒绝不够凑齐一组的尾部，避免取余偏差。 */
    static nextInteger(rng: DeterministicRng, min: number, max: number): number {
        const width = max - min + 1;
        const size = DeterministicRng.MAX_STATE;
        if (width < 1 || width > size) throw "DeterministicRng: invalid integer range";
        const limit = size - size % width;
        do {
            rng.state = DeterministicRng.nextState(rng.state);
        } while (rng.state > limit);
        return min + rng.state % width;
    }

    static shuffle<T>(rng: DeterministicRng, items: T[]) {
        for (let i = items.length - 1; i > 0; i--) {
            const j = DeterministicRng.nextInteger(rng, 0, i);
            const item = items[i];
            items[i] = items[j];
            items[j] = item;
        }
    }
}
