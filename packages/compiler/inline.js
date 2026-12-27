// @ts-check
"use strict";

const createDeclarations = require("./inline/declarations.js");
const createBindings = require("./inline/bindings.js");
const createSummaries = require("./inline/summaries.js");
const createHosts = require("./inline/hosts.js");

/**
 * 先校验整个 Program，再为每个转换上下文建立一组展开器。
 * @param {import("typescript").Program} program
 * @param {{ target?: string } | undefined} config
 * @param {import("./transform-types").InlineExtras | undefined} extras
 * @returns {import("typescript").TransformerFactory<import("typescript").SourceFile>}
 */
function createInlineTransform(program, config, extras) {
  if (config?.target !== "roblox") {
    return () => (sourceFile) => sourceFile;
  }
  const declarations = createDeclarations(program, extras);
  const bindings = createBindings(declarations);
  const summaries = createSummaries(declarations, bindings);
  const { ts, checker, collectInlineInfos, inlineInfoByKey } = declarations;
  const { getAmbientGlobalInfo } = bindings;
  const { finalizeValidation } = summaries;

  collectInlineInfos();
  finalizeValidation();

  if (inlineInfoByKey.size === 0) {
    return () => (sourceFile) => sourceFile;
  }

  return (context) => {
    const pass = extras?.createPass?.({ ts, context, checker, getAmbientGlobalInfo });
    const { factory } = context;
    return createHosts(declarations, bindings, summaries, { context, factory, pass });
  };
}

/**
 * @param {{ program: import("typescript").Program, configSet?: { compilerModule?: typeof import("typescript") } }} compiler
 * @param {{ target?: string }} [opts]
 */
function tsJestFactory(compiler, opts) {
  const ts = compiler.configSet !== undefined ? compiler.configSet.compilerModule : undefined;
  return createInlineTransform(compiler.program, opts, { ts });
}

module.exports = createInlineTransform;
module.exports.createInlineTransform = createInlineTransform;
module.exports.factory = tsJestFactory;
module.exports.version = 1;
Object.defineProperty(module.exports, "name", {
  value: "ts-bloxweb-inline-transform",
});
