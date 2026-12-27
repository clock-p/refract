import type { Buffer } from "./index";

/** 跨平台 UTF-8 文本与字节存储原语。操作由目标编译器替换；普通 ASCII 键名继续直接使用 s.length。 */
export declare namespace Utf8 {
    /** 返回字符串编码为 UTF-8 后的字节数。Roblox 为 O(1)，Web 为 O(n) 无分配扫描。 */
    function byteLength(text: string): number;
    /** 将字符串编码为恰好字节长度的新 Buffer。热路径不做合法性校验。 */
    function encode(text: string): Buffer;
    /** 将整个 Buffer 按 UTF-8 解码为字符串。热路径不做合法性校验，保留 BOM。 */
    function decode(b: Buffer): string;
    /** 将 Buffer 指定字节区间 [offset, offset + count) 按 UTF-8 解码为字符串。热路径不做合法性校验，保留 BOM。 */
    function decode(b: Buffer, offset: number, count: number): string;
    /** 将字符串 UTF-8 字节写入 b[offset..]。调用方负责保证剩余空间足够；热路径不做合法性校验。 */
    function writeBuffer(b: Buffer, offset: number, text: string): void;
    /** 检查字符串是否为合法 Unicode/UTF-8 文本（冷路径）。 */
    function isValid(text: string): boolean;
    /** 返回字符串中的 Unicode 码点数；遇非法序列时返回 undefined（冷路径）。 */
    function codePointCount(text: string): number | undefined;
    /** 由一个或多个 Unicode 码点构造字符串。 */
    function fromCodePoint(...codePoints: number[]): string;
}
