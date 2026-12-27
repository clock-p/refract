import type { Plugin } from "vite";

declare function platformPrimitives(options?: {
    robloxCompat?: boolean;
    shared?(fileName: string): boolean;
    importsOnly?(fileName: string): boolean;
    profiler?: boolean | { module: string };
    stripInfo?: boolean;
}): Plugin[];

export = platformPrimitives;
