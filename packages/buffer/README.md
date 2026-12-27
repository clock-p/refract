# @clock-p/buffer

[字段宽度与位偏移](#固定长度读写) · [原始字节与文本](#字节串和-utf-8) · [拷贝与别名](#存储归属) · [宿主 API 禁令](../platform-math/README.md#共享源码的宿主-api-禁令)

## 固定长度读写

从 `@clock-p/buffer` 具名导入 `Buffer`，用[静态方法](index.d.ts)，写出显式参数，不能把数组展开成 Buffer 实参。`Buffer.create(6)` 创建 6 字节的定长存储，`Buffer.len(b)` 返回字节数。在偏移 0 写 `Buffer.writeU16(b, 0, tag)`，下一个 U32 从偏移 2 开始，按相同宽度、符号和偏移读回。调用方维护布局、游标、容量和复用时机。包内不会为写入自动扩容。

| 接口后缀 | 单次宽度与单位 |
| --- | --- |
| `read` / `write` 加 `I8`、`U8`、`I16`、`U16`、`I32`、`U32` | 有符号 I、无符号 U，各占 1、2、4 字节。多字节小端，零基字节偏移。 |
| `F32`、`F64` | 4、8 字节，按浮点宽度舍入。 |
| `VectorF32x2`、`VectorF32x3` | 连续 X、Y 或 X、Y、Z，共 8 或 12 字节。参数与返回见 `BufferVector`。 |
| `readBits(b, bitOffset, bitCount)`、`writeBits(b, bitOffset, bitCount, value)` | **偏移和长度都以位计**。从低位起，0 至 32 位，可跨字节，写入只修改窗口内的位。字节偏移 2 的第一位是位偏移 16。 |

读写前检查非负整数偏移和完整范围。位窗口的终点不能超过 `Buffer.len(b) * 8`。不要依赖越界时两端抛相同错误或写入可回滚。见[位窗口、重叠与越界测试](tests/web.test.mjs)和[双端降级](transform.cjs)。

## 字节串和 UTF-8

- `Buffer.fromString`、`toString`、`readString`、`writeString` 处理原始字节串。每个单元代表 0 至 255 的一个字节，可以包含零。`writeString(b, offset, bytes, count)` 写前 `count` 字节，省略时写全部。传入普通中文文本会在 Web 超出字节范围。
- 从 `@clock-p/buffer/utf8` 具名导入 [`Utf8`](utf8.d.ts)。`Utf8.encode(text)` 创建恰好容纳编码字节的新存储。复用存储时先用 `Utf8.byteLength(text)` 留足空间，再 `Utf8.writeBuffer(b, offset, text)`。`Utf8.decode(b)` 解码整个存储，`Utf8.decode(b, offset, count)` 只解码指定字节区间，保留 BOM。区间应包含完整码点。
- `Utf8.byteLength("中")` 是 3，`Utf8.codePointCount("中")` 是 1。普通 ASCII 键可读 `s.length`。Web 求 UTF-8 长度需扫描，Roblox 可直接取字节长度。热路径编解码不保证校验非法输入。字符串合法性用 `Utf8.isValid`，非法序列的 `codePointCount` 返回 `undefined`，从码点构造用 `Utf8.fromCodePoint`。见[文本往返与降级测试](tests/utf8.test.mjs)。

## 存储归属

赋值和传参共享同一份可变存储。要独立副本，先建目标再调 `Buffer.copy(target, targetOffset, source, sourceOffset?, count?)`。源偏移默认 0，长度默认取源剩余字节，同一存储的重叠区间可拷贝。`Buffer.fill(b, offset, byte, count?)` 省略长度时填至末尾。借用存储归还后不得继续读写。

[根导出](package.json)只提供类型，必须走[原语变换](../primitives/README.md#选区和双端改写)。共享签名不暴露原生 `buffer`、`DataView` 或 TypedArray。在 Web 传输边界，[`@clock-p/buffer/web`](web.d.ts) 的 `backingBytes(view)` 借出**整块底层存储**的别名，按 `view.byteOffset + 相对偏移` 定位并限制在 `view.byteLength` 内。直接发送整块存储可能夹带视图外字节。见[Web 实现](web.mjs)。
