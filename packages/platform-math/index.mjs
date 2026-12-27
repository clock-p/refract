import members from "./members.cjs";
import * as helpers from "./web.mjs";

const values = {};
for (const key of members.helpers) values[key] = helpers[key];
for (const [key, name] of Object.entries(members.nativeMath)) values[key] = globalThis.Math[name];
for (const [key, name] of Object.entries(members.nativeNumber)) values[key] = Number[name];
export const Math = Object.freeze(values);
