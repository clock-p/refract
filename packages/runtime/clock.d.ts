/** 单调高分辨率时钟。宿主决定零点与精度，仅比较同一宿主内的时间差，用于帧预算与冷却间隔。 */
export declare namespace Clock {
    function nowSeconds(): number;
    function nowMs(): number;
}
