export const Clock = Object.freeze({
    nowSeconds: () => performance.now() * 0.001,
    nowMs: () => performance.now(),
});
