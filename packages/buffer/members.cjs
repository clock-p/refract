const numbers = {};
const formats = {
    I8: "Int8", U8: "Uint8", I16: "Int16", U16: "Uint16",
    I32: "Int32", U32: "Uint32", F32: "Float32", F64: "Float64",
};
for (const [format, method] of Object.entries(formats)) {
    numbers["read" + format] = "get" + method;
    numbers["write" + format] = "set" + method;
}
const vectors = new Set(["readVectorF32x2", "readVectorF32x3", "writeVectorF32x2", "writeVectorF32x3"]);
const members = new Set([...Object.keys(numbers), ...vectors,
    "create", "len", "fromString", "toString", "readString", "writeString", "readBits", "writeBits", "copy", "fill"]);
const utf8Members = new Set([
    "byteLength", "encode", "decode", "writeBuffer", "isValid", "codePointCount", "fromCodePoint",
]);
module.exports = { numbers, vectors, members, utf8Members };
