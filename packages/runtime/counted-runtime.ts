interface IMutableCountedSizeMap {
    set(key: object, value: number): void;
    get(key: object): number | undefined;
}

const countedMapSizeStore = new WeakMap<object, number>();
const countedSetSizeStore = new WeakMap<object, number>();

export const countedMapSizes: IMutableCountedSizeMap = {
    set(key: object, value: number): void {
        countedMapSizeStore.set(key, value);
    },
    get(key: object): number | undefined {
        return countedMapSizeStore.get(key);
    },
};

export const countedSetSizes: IMutableCountedSizeMap = {
    set(key: object, value: number): void {
        countedSetSizeStore.set(key, value);
    },
    get(key: object): number | undefined {
        return countedSetSizeStore.get(key);
    },
};

function setMapSize(map: Map<unknown, unknown>, size: number): void {
    const sizeMap = countedMapSizes as unknown as IMutableCountedSizeMap;
    sizeMap.set(map as unknown as object, size);
}

function setSetSize(set: Set<unknown>, size: number): void {
    const sizeMap = countedSetSizes as unknown as IMutableCountedSizeMap;
    sizeMap.set(set as unknown as object, size);
}

export function getCountedMapSize<TKey, TValue>(map: Map<TKey, TValue>): number {
    return countedMapSizes.get(map as unknown as object) ?? 0;
}

export function getCountedSetSize<TValue>(set: Set<TValue>): number {
    return countedSetSizes.get(set as unknown as object) ?? 0;
}

export function createCountedMap<TKey, TValue>(entries?: readonly (readonly [TKey, TValue])[]): Map<TKey, TValue> {
    const map = new Map<TKey, TValue>();
    let size = 0;

    if (entries !== undefined) {
        for (const [key, value] of entries) {
            if (!map.has(key)) {
                size += 1;
            }
            map.set(key, value);
        }
    }

    setMapSize(map as unknown as Map<unknown, unknown>, size);
    return map;
}

export function createCountedSet<TValue>(values?: readonly TValue[]): Set<TValue> {
    const set = new Set<TValue>();
    let size = 0;

    if (values !== undefined) {
        for (const value of values) {
            if (!set.has(value)) {
                size += 1;
            }
            set.add(value);
        }
    }

    setSetSize(set as unknown as Set<unknown>, size);
    return set;
}

export function countedMapSet<TKey, TValue>(map: Map<TKey, TValue>, key: TKey, value: TValue): void {
    if (!map.has(key)) {
        setMapSize(map as unknown as Map<unknown, unknown>, getCountedMapSize(map) + 1);
    }
    map.set(key, value);
}

export function countedMapDelete<TKey, TValue>(map: Map<TKey, TValue>, key: TKey): boolean {
    const deleted = map.delete(key);
    if (deleted) {
        setMapSize(map as unknown as Map<unknown, unknown>, getCountedMapSize(map) - 1);
    }
    return deleted;
}

export function countedMapClear<TKey, TValue>(map: Map<TKey, TValue>): void {
    map.clear();
    setMapSize(map as unknown as Map<unknown, unknown>, 0);
}

export function countedSetAdd<TValue>(set: Set<TValue>, value: TValue): void {
    if (!set.has(value)) {
        setSetSize(set as unknown as Set<unknown>, getCountedSetSize(set) + 1);
    }
    set.add(value);
}

export function countedSetClear<TValue>(set: Set<TValue>): void {
    set.clear();
    setSetSize(set as unknown as Set<unknown>, 0);
}
