type InlineStaticMethod = (...args: never[]) => unknown;
type InlineDecorator = (..._args: unknown[]) => void;

export type InlineOptions = {
    maxStatements: number;
};

export function inline<TMethod extends InlineStaticMethod>(
    _target: object,
    _propertyKey: string | symbol,
    _descriptor: TypedPropertyDescriptor<TMethod>,
): void;
export function inline(): InlineDecorator;
export function inline(options: InlineOptions): InlineDecorator;
export function inline(
    _targetOrOptions?: object | InlineOptions,
    _propertyKey?: string | symbol,
    _descriptor?: TypedPropertyDescriptor<InlineStaticMethod>,
): InlineDecorator | void {
    // 运行时不承担语义；真正行为由 transform 在 emit 前擦除并接管。
    return undefined;
}
