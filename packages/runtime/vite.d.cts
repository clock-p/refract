declare function platformRuntime(options?: {
    /** Web 默认关闭，关闭时擦除采样语句及所有实参。 */
    profiler?: boolean | { module: string };
    /** 默认 false。开启时擦除 Log.info 及整个实参子树，包括嵌套告警与副作用。 */
    stripInfo?: boolean;
}): {
    name: string;
    enforce: "pre";
    transform(code: string, id: string): { code: string; map: import("magic-string").SourceMap } | undefined;
};
export = platformRuntime;
