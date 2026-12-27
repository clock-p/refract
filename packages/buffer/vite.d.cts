declare function platformBuffer(): {
    name: string;
    enforce: "pre";
    transform(code: string, id: string): {
        code: string;
        map: import("magic-string").SourceMap;
    } | undefined;
};
export = platformBuffer;
