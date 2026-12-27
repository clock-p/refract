function noop() {}
export let begin = noop;
export let end = noop;

export function setProfilerHooks(hooks) {
    if (hooks === undefined) {
        begin = end = noop;
        return;
    }
    const { begin: onBegin, end: onEnd } = hooks;
    if (typeof onBegin !== "function" || typeof onEnd !== "function") {
        throw new TypeError("setProfilerHooks requires begin and end functions");
    }
    begin = onBegin;
    end = onEnd;
}
