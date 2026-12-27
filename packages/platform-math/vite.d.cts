import type * as ts from "typescript";

interface PlatformMathOptions {
    robloxCompat?: boolean;
    shared?(fileName: string): boolean;
    resolveType?(moduleName: string, containingFile: string): string | undefined;
    nativeAccess?: {
        globals?: Iterable<readonly [string, string]>;
        three?: Iterable<readonly [string, string]>;
        backend?(moduleName: string): string | undefined;
        typeAPI?(compiler: typeof ts, declaration: ts.Declaration, fileName: string): string | undefined;
    };
}

declare function platformMath(options?: PlatformMathOptions): {
    name: string;
    enforce: "pre";
    transform: {
        order: "pre";
        handler(code: string, id: string): {
            code: string;
            map: import("magic-string").SourceMap;
        } | undefined;
    };
};
export = platformMath;
