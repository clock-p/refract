declare const counted: unique symbol;

export interface CountedMap<TKey extends {}, TValue extends {}> extends Iterable<[TKey, TValue]> {
    readonly [counted]: "map";
    readonly size: number;
    get(key: TKey): TValue | undefined;
    has(key: TKey): boolean;
    set(key: TKey, value: TValue): this;
    delete(key: TKey): boolean;
    clear(): void;
    forEach(callback: (value: TValue, key: TKey, map: this) => void): void;
}

export declare const CountedMap: {
    new <TKey extends {}, TValue extends {}>(entries?: readonly (readonly [TKey, TValue])[]): CountedMap<TKey, TValue>;
};

export interface CountedSet<TValue extends {}> extends Iterable<TValue> {
    readonly [counted]: "set";
    readonly size: number;
    has(value: TValue): boolean;
    add(value: TValue): this;
    delete(value: TValue): boolean;
    clear(): void;
    forEach(callback: (value: TValue, key: TValue, set: this) => void): void;
}

export declare const CountedSet: {
    new <TValue extends {}>(values?: readonly TValue[]): CountedSet<TValue>;
};
