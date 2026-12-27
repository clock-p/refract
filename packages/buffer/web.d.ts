import type { BufferVector } from "./index";

/** 整个底层存储的字节视图。传输边界使用 b.byteOffset 加相对偏移，并遵守 b.byteLength。 */
export declare function backingBytes(b: DataView): Uint8Array;
export declare function fromString(bytes: string): DataView;
export declare function toString(b: DataView): string;
export declare function readString(b: DataView, offset: number, count: number): string;
export declare function writeString(b: DataView, offset: number, bytes: string, count?: number): void;
export declare function readBits(b: DataView, bitOffset: number, bitCount: number): number;
export declare function writeBits(b: DataView, bitOffset: number, bitCount: number, value: number): void;
export declare function readVectorF32x2(b: DataView, offset: number): BufferVector;
export declare function readVectorF32x3(b: DataView, offset: number): BufferVector;
export declare function writeVectorF32x2(b: DataView, offset: number, v: BufferVector): void;
export declare function writeVectorF32x3(b: DataView, offset: number, v: BufferVector): void;
export declare function copy(target: DataView, targetOffset: number, source: DataView, sourceOffset?: number, count?: number): void;
export declare function fill(b: DataView, offset: number, value: number, count?: number): void;
