export const Json = Object.freeze({
    encode: value => JSON.stringify(value),
    decode: text => JSON.parse(text),
});
