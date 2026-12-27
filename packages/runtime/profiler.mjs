import { begin as webBegin, end as webEnd } from "./profiler-web.mjs";

export const Profiler = Object.freeze({
    begin(label) { webBegin(label); },
    end() { webEnd(); },
});
