export declare namespace Json {
    /**
     * 调用方保证输入可 JSON 编码。两端按解码后的递归纯 JSON 值互通，包括有限数、布尔、
     * 有效 Unicode 字符串、非空致密数组和字符串键纯对象。编码直接交给宿主。
     * 顶层 undefined、函数、symbol、空表、null/nil、NaN/Infinity、稀疏数组、
     * 循环引用与异常类型遵循宿主语义。
     */
    function encode(value: unknown): string;
    function decode(text: string): unknown;
}
