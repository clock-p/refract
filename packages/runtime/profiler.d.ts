/** 调用方在同一执行流中配对 begin/end。关闭采样的构建擦除整条语句及 label。 */
export declare namespace Profiler {
    function begin(label: string): void;
    function end(): void;
}
