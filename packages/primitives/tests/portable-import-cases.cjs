// Run the same author syntax through both CLI modes and the real Vite transform.
const cases = [];
for (const name of ["@clock-p/roblox-world-runtime", "@roblox-motion/PlanarMotion", "@clock-p/world-runtime/roblox", "@clock-p/skeleton/roblox"]) {
    cases.push(`import { value } from "${name}"; export { value }`, `export type { Unit } from "${name}"`);
}
module.exports = [...cases,
    'import type { Action } from "@clock-p/roblox-input"',
    'import motion = require("@roblox-motion/PlanarMotion")',
    'require("@clock-p/scene/web")',
    'export * from "@clock-p/host-loop/node/transport"',
    'export type Backend = import("@clock-p/physics/rapier").Backend',
];
