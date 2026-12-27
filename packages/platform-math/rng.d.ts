import type { Vec3 } from "./vec3";

/** 可变伪随机数流句柄。宿主类型由目标编译器替换，身份比较直接使用 ===。 */
declare const rngBrand: unique symbol;
export interface RngHost {}
export type Rng = RngHost extends { readonly random: infer R }
    ? R : { readonly [rngBrand]: true };

export declare namespace Rng {
    /** 创建独立随机流。省略 seed 时由宿主熵源初始化；提供 seed 时同平台同版本同顺序可复现。 */
    function create(): Rng;
    function create(seed: number): Rng;
    /** 返回闭区间 [min, max] 内的随机整数（调用方保证 min <= max 且在 32 位有符号整数范围内）。 */
    function nextInteger(rng: Rng, min: number, max: number): number;
    /** 返回半开区间 [0, 1) 内的随机数。 */
    function nextNumber(rng: Rng): number;
    /** 返回半开区间 [min, max) 内的随机数。调用方保证 min <= max 且 max - min 有限，端点相等时返回该端点。 */
    function nextNumber(rng: Rng, min: number, max: number): number;
    /** 返回单位球面上均匀分布的随机单位向量。 */
    function nextUnitVector(rng: Rng): Vec3;
    /** 对致密可变数组原地 Fisher-Yates 洗牌（禁止稀疏或含 undefined 元素）。 */
    function shuffle<T>(rng: Rng, items: T[]): void;
    /** 克隆随机流当前内部状态，原流与新流后续输出各自独立且序列一致。 */
    function clone(rng: Rng): Rng;
}
