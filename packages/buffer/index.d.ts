/** 固定字节存储。宿主类型由目标编译器替换。 */
declare const bufferBrand: unique symbol;
export interface BufferHost {}
export type Buffer = BufferHost extends { readonly storage: infer B } ? B : { readonly [bufferBrand]: true };
export type BufferVector = BufferHost extends { readonly vector: infer V } ? V
    : { readonly X: number; readonly Y: number; readonly Z: number };
export declare namespace Buffer {
    function create(size: number): Buffer;
    function len(b: Buffer): number;
    function fromString(bytes: string): Buffer;
    function toString(b: Buffer): string;
    function readString(b: Buffer, offset: number, count: number): string;
    function writeString(b: Buffer, offset: number, bytes: string, count?: number): void;
    function readBits(b: Buffer, bitOffset: number, bitCount: number): number;
    function writeBits(b: Buffer, bitOffset: number, bitCount: number, value: number): void;
    function readI8(b: Buffer, offset: number): number;
    function readU8(b: Buffer, offset: number): number;
    function readI16(b: Buffer, offset: number): number;
    function readU16(b: Buffer, offset: number): number;
    function readI32(b: Buffer, offset: number): number;
    function readU32(b: Buffer, offset: number): number;
    function readF32(b: Buffer, offset: number): number;
    function readF64(b: Buffer, offset: number): number;
    function writeI8(b: Buffer, offset: number, v: number): void;
    function writeU8(b: Buffer, offset: number, v: number): void;
    function writeI16(b: Buffer, offset: number, v: number): void;
    function writeU16(b: Buffer, offset: number, v: number): void;
    function writeI32(b: Buffer, offset: number, v: number): void;
    function writeU32(b: Buffer, offset: number, v: number): void;
    function writeF32(b: Buffer, offset: number, v: number): void;
    function writeF64(b: Buffer, offset: number, v: number): void;
    function readVectorF32x2(b: Buffer, offset: number): BufferVector;
    function readVectorF32x3(b: Buffer, offset: number): BufferVector;
    function writeVectorF32x2(b: Buffer, offset: number, v: BufferVector): void;
    function writeVectorF32x3(b: Buffer, offset: number, v: BufferVector): void;
    function copy(target: Buffer, targetOffset: number, source: Buffer, sourceOffset?: number, count?: number): void;
    function fill(b: Buffer, offset: number, value: number, count?: number): void;
}
