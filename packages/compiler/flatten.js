// @ts-check
"use strict";

const createSymbols = require("./flatten/symbols.js");
const createMixins = require("./flatten/mixins.js");
const createContracts = require("./flatten/contracts.js");
const createClasses = require("./flatten/classes.js");

/**
 * 两个目标共享分析和遍历顺序，每次调用单独建立缓存。
 * @param {import("typescript").Program | undefined} program
 * @param {import("./transform-types").FlattenOptions | undefined} config
 * @param {import("./transform-types").CompilerExtras | undefined} extras
 * @returns {import("typescript").TransformerFactory<import("typescript").SourceFile>}
 */
function createFlattenClassTransform(program, config, extras) {
  const symbols = createSymbols(program, config, extras);
  const mixins = createMixins(symbols);
  const contracts = createContracts(symbols, mixins);
  return createClasses(symbols, mixins, contracts);
}

/**
 * @param {{ program: import("typescript").Program, configSet?: { compilerModule?: typeof import("typescript") } }} compiler
 * @param {import("./transform-types").FlattenOptions} [opts]
 */
function tsJestFactory(compiler, opts) {
  const ts = compiler.configSet !== undefined ? compiler.configSet.compilerModule : undefined;
  return createFlattenClassTransform(compiler && compiler.program ? compiler.program : undefined, opts, { ts });
}

module.exports = createFlattenClassTransform;
module.exports.createFlattenClassTransform = createFlattenClassTransform;
module.exports.factory = tsJestFactory;
module.exports.version = 1;
