export declare function byteLength(text: string): number;
export declare function encode(text: string): DataView;
export declare function decode(b: DataView): string;
export declare function decode(b: DataView, offset: number, count: number): string;
export declare function writeBuffer(b: DataView, offset: number, text: string): void;
/** 在 out 内的指定区间写入完整码点，空间不足时返回 -1。 */
export declare function encodeIntoBytes(out: Uint8Array, offset: number, maxBytes: number, text: string): number;
export declare function isValid(text: string): boolean;
export declare function codePointCount(text: string): number | undefined;
export declare function fromCodePoint(...codePoints: number[]): string;
