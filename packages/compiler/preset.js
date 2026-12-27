"use strict";

const flatten = require("./flatten");
const inline = require("./inline");
const containers = require("./containers");
const compat = require("./rbxts-compat");
const optional = require("./optional-chain");
const nodePlatform = require("./node-platform");

// 各层在同一个 Program 上构造，宿主提供原语和领域专属阶段。
module.exports = function createPreset(program, config, extras) {
  const { target, primitives = [], afterFlatten = [], afterContainers = [] } = config;
  const stages = [flatten, ...afterFlatten];
  if (target === "roblox") {
    stages.push(inline, ...primitives, containers, ...afterContainers, compat, optional);
  } else if (target === "js") {
    stages.push(...primitives);
    if (config.globalMembers || config.runtimeImportPath || config.runtimeModuleFile) stages.push(nodePlatform);
  } else {
    throw new Error("Choose compiler target js or roblox");
  }
  return stages.map(stage => stage(program, config, extras));
};
