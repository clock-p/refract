// FlattenClass 装饰器本身不承担运行时语义；真正语义由 flatten-class-transform 在编译前接管。
export function FlattenClass<T extends abstract new (...args: never[]) => unknown>(target: T): T {
    return target;
}

@FlattenClass
export class FlattenEmptyObject {}

// FlattenMixinFactory 只作为 flatten-class-transform 的作者态 mixin method 标记。
// 未经 transform 处理时它不提供运行时 mixin 语义。
export function FlattenMixinFactory(...args: unknown[]): any {
    const descriptor = args[2];
    return descriptor !== undefined ? descriptor : args[0];
}

export function FlattenCreate<TInstance, TInit extends object>(
    _Class: abstract new (...args: never[]) => TInstance,
    _seed?: TInit,
): TInstance {
    throw "FlattenCreate must be compiled away by flatten-class-transform.";
}
