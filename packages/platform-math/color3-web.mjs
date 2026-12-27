export function create(r = 0, g = 0, b = 0) {
    return { R: r ?? 0, G: g ?? 0, B: b ?? 0 };
}

export function fromRGB(r = 0, g = 0, b = 0) {
    return create((r ?? 0) / 255, (g ?? 0) / 255, (b ?? 0) / 255);
}

export function fromHSV(h, s, v) {
    const sector = 6 * h;
    const low = v * (1 - s);
    if (h < 1 / 6) return create(v, v * (1 - s * (1 - sector)), low);
    if (h < 2 / 6) return create(v * (1 - s * (sector - 1)), v, low);
    if (h < 3 / 6) return create(low, v, v * (1 - s * (1 - (sector - 2))));
    if (h < 4 / 6) return create(low, v * (1 - s * (sector - 3)), v);
    if (h < 5 / 6) return create(v * (1 - s * (1 - (sector - 4))), low, v);
    return create(v, low, v * (1 - s * (sector - 5)));
}

export function fromHex(hex) {
    const digits = typeof hex === "string" ? hex.replace(/^#/, "") : "";
    if ((digits.length !== 3 && digits.length !== 6) || /[^0-9a-f]/i.test(digits)) {
        throw new Error("Unable to convert characters to hex value");
    }
    const full = digits.length === 3 ? digits.replace(/./g, digit => digit + digit) : digits;
    const rgb = Number.parseInt(full, 16);
    return fromRGB(rgb >>> 16, (rgb >>> 8) & 255, rgb & 255);
}

export const r = color => color.R;
export const g = color => color.G;
export const b = color => color.B;
export const equals = (a, b) => a.R === b.R && a.G === b.G && a.B === b.B;

export function lerp(a, b, alpha) {
    return create(a.R + (b.R - a.R) * alpha, a.G + (b.G - a.G) * alpha, a.B + (b.B - a.B) * alpha);
}

function clamp(channel) {
    return Math.max(0, Math.min(1, channel));
}

export function toHSV(color) {
    const r = clamp(color.R), g = clamp(color.G), b = clamp(color.B);
    const max = Math.max(r, g, b);
    const d = max - Math.min(r, g, b);
    if (d === 0) return [0, 0, max];
    let h;
    if (max === r) {
        h = ((g - b) / d) / 6;
        if (h < 0) h += 1;
    } else if (max === g) {
        h = (2 + (b - r) / d) / 6;
    } else {
        h = (4 + (r - g) / d) / 6;
    }
    return [h, d / max, max];
}

function hexByte(channel) {
    if (Number.isNaN(channel)) throw new Error("Unable to convert color to valid hex code");
    const byte = Math.floor(clamp(channel) * 255 + 0.5);
    return byte.toString(16).padStart(2, "0");
}

export function toHex(color) {
    return hexByte(color.R) + hexByte(color.G) + hexByte(color.B);
}
