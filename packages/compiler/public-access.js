"use strict";

const fs = require("node:fs");
const path = require("node:path");
let ts = require("typescript");
const {
  getSourceDefinitionKey,
  normalizePath,
  resolveSourceDefinitionFromSymbol,
} = require("./source-identity.js");

const programStateCache = new WeakMap();

function registerTsCompilerModule(nextTs) {
  if (nextTs !== undefined) {
    ts = nextTs;
  }
}

function createPublicAccessError(message) {
  return new Error("[public-access] " + message);
}

function stripFileExtension(filePath) {
  return filePath.replace(/\.[^/.]+$/, "");
}

function getAccessPathForResolvedPackage(rawSpecifier, packageName) {
  if (rawSpecifier === packageName) {
    return ".";
  }
  const prefix = packageName + "/";
  if (!rawSpecifier.startsWith(prefix)) {
    return undefined;
  }
  return "./" + rawSpecifier.slice(prefix.length);
}

function getProgramState(program) {
  const cached = programStateCache.get(program);
  if (cached !== undefined) {
    return cached;
  }

  const sourceFileByName = new Map();
  for (const sourceFile of program.getSourceFiles()) {
    sourceFileByName.set(normalizePath(sourceFile.fileName), sourceFile);
  }

  const state = {
    program,
    checker: program.getTypeChecker(),
    sourceFiles: [...program.getSourceFiles()],
    sourceFileByName,
    packageBoundaryByFile: new Map(),
    owningPackageByFile: new Map(),
    packageStateByRoot: new Map(),
  };
  programStateCache.set(program, state);
  return state;
}

function findNearestPackageRoot(filePath) {
  let current = path.dirname(filePath);
  while (true) {
    const packageJsonPath = path.join(current, "package.json");
    if (fs.existsSync(packageJsonPath)) {
      return current;
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return undefined;
    }
    current = parent;
  }
}

function getOwningPackage(state, filePath) {
  const normalizedFilePath = normalizePath(filePath);
  const cached = state.owningPackageByFile.get(normalizedFilePath);
  if (cached !== undefined) {
    return cached === null ? undefined : cached;
  }

  const packageRoot = findNearestPackageRoot(normalizedFilePath);
  if (packageRoot === undefined) {
    state.owningPackageByFile.set(normalizedFilePath, null);
    return undefined;
  }

  const packageState = getPackageState(state, packageRoot);
  state.owningPackageByFile.set(normalizedFilePath, packageState);
  return packageState;
}

function getPackageBoundary(state, filePath) {
  const normalizedFilePath = normalizePath(filePath);
  const cached = state.packageBoundaryByFile.get(normalizedFilePath);
  if (cached !== undefined) {
    return cached === null ? undefined : cached;
  }

  const packageRoot = findNearestPackageRoot(normalizedFilePath);
  if (packageRoot === undefined) {
    state.packageBoundaryByFile.set(normalizedFilePath, null);
    return undefined;
  }

  const boundary = { rootPath: normalizePath(packageRoot) };
  state.packageBoundaryByFile.set(normalizedFilePath, boundary);
  return boundary;
}

function validateExportKey(exportKey) {
  if (exportKey !== "." && !exportKey.startsWith("./")) {
    throw createPublicAccessError(`package exports key ${JSON.stringify(exportKey)} must be "." or start with "./".`);
  }
  const wildcardCount = (exportKey.match(/\*/g) ?? []).length;
  if (wildcardCount > 1) {
    throw createPublicAccessError(`package exports key ${JSON.stringify(exportKey)} must use at most one "*" wildcard.`);
  }
}

function validateExportTarget(rawTarget, exportKey) {
  if (typeof rawTarget !== "string") {
    throw createPublicAccessError(`package exports target for ${JSON.stringify(exportKey)} must be a string.`);
  }
  if (!rawTarget.startsWith("./")) {
    throw createPublicAccessError(`package exports target for ${JSON.stringify(exportKey)} must stay inside the package.`);
  }
  const wildcardCount = (rawTarget.match(/\*/g) ?? []).length;
  if (wildcardCount > 1) {
    throw createPublicAccessError(`package exports target for ${JSON.stringify(exportKey)} must use at most one "*" wildcard.`);
  }
  return rawTarget;
}

function collectExportTargets(rawTarget, exportKey) {
  if (typeof rawTarget === "string") {
    return [validateExportTarget(rawTarget, exportKey)];
  }
  if (rawTarget === null || typeof rawTarget !== "object" || Array.isArray(rawTarget)) {
    throw createPublicAccessError(`package exports target for ${JSON.stringify(exportKey)} must be a string or conditional object of string targets.`);
  }
  const targets = [];
  for (const conditionalTarget of Object.values(rawTarget)) {
    targets.push(...collectExportTargets(conditionalTarget, exportKey));
  }
  if (targets.length === 0) {
    throw createPublicAccessError(`package exports target for ${JSON.stringify(exportKey)} must not be an empty conditional object.`);
  }
  return [...new Set(targets)];
}

function createTargetMatcher(targetPattern) {
  const normalizedTarget = normalizePath(targetPattern);
  if (!normalizedTarget.includes("*")) {
    return undefined;
  }
  const [prefix, suffix] = normalizedTarget.split("*");
  return { prefix, suffix };
}

function matchWildcardTarget(relativePath, matcher) {
  if (!relativePath.startsWith(matcher.prefix) || !relativePath.endsWith(matcher.suffix)) {
    return undefined;
  }
  return relativePath.slice(matcher.prefix.length, relativePath.length - matcher.suffix.length);
}

function collectPackagePublicModules(state, packageRoot, exportsField) {
  const publicModuleByAccessPath = new Map();
  const packageFiles = state.sourceFiles.filter((sourceFile) => {
    return !sourceFile.isDeclarationFile && normalizePath(sourceFile.fileName).startsWith(normalizePath(packageRoot) + "/");
  });

  function addPublicModule(accessPath, moduleFilePath) {
    const existing = publicModuleByAccessPath.get(accessPath) ?? [];
    if (!existing.includes(moduleFilePath)) {
      existing.push(moduleFilePath);
      publicModuleByAccessPath.set(accessPath, existing);
    }
  }

  for (const [exportKey, rawTarget] of Object.entries(exportsField)) {
    validateExportKey(exportKey);
    const targets = collectExportTargets(rawTarget, exportKey);
    const keyWildcardCount = (exportKey.match(/\*/g) ?? []).length;
    for (const target of targets) {
      const targetWildcardCount = (target.match(/\*/g) ?? []).length;
      if (keyWildcardCount !== targetWildcardCount) {
        throw createPublicAccessError(`package exports entry ${JSON.stringify(exportKey)} must either be exact->exact or single-wildcard->single-wildcard.`);
      }

      if (keyWildcardCount === 0) {
        const normalizedTarget = normalizePath(target);
        const matchedSourceFiles = packageFiles.filter((sourceFile) => {
          const relativeWithExt = "./" + normalizePath(path.relative(packageRoot, sourceFile.fileName));
          const relativeWithoutExt = "./" + normalizePath(path.relative(packageRoot, stripFileExtension(sourceFile.fileName)));
          return normalizedTarget === relativeWithExt || normalizedTarget === relativeWithoutExt;
        });
        if (matchedSourceFiles.length > 1) {
          throw createPublicAccessError(`package exports entry ${JSON.stringify(exportKey)} target ${JSON.stringify(target)} matched multiple source files.`);
        }
        const matchedSourceFile = matchedSourceFiles[0];
        if (matchedSourceFile !== undefined) {
          addPublicModule(exportKey, normalizePath(matchedSourceFile.fileName));
        }
        continue;
      }

      const exportMatcher = createTargetMatcher(exportKey);
      const targetMatcher = createTargetMatcher(target);
      if (exportMatcher === undefined || targetMatcher === undefined) {
        throw createPublicAccessError(`package exports entry ${JSON.stringify(exportKey)} must use a single "*" wildcard on both sides.`);
      }
      for (const sourceFile of packageFiles) {
        const relativeWithoutExt = "./" + normalizePath(path.relative(packageRoot, stripFileExtension(sourceFile.fileName)));
        const relativeWithExt = "./" + normalizePath(path.relative(packageRoot, sourceFile.fileName));
        const wildcardValue = matchWildcardTarget(relativeWithoutExt, targetMatcher) ?? matchWildcardTarget(relativeWithExt, targetMatcher);
        if (wildcardValue === undefined) {
          continue;
        }
        const accessPath = exportMatcher.prefix + wildcardValue + exportMatcher.suffix;
        addPublicModule(accessPath, normalizePath(sourceFile.fileName));
      }
    }
  }

  return publicModuleByAccessPath;
}

function normalizePackageExportsMap(exportsField, packageName) {
  if (typeof exportsField === "string") {
    return { ".": exportsField };
  }
  if (exportsField === null || typeof exportsField !== "object" || Array.isArray(exportsField)) {
    throw createPublicAccessError(`package ${packageName} exports must be a string, conditional root, or subpath map.`);
  }
  const keys = Object.keys(exportsField);
  const subpathKeys = keys.filter((key) => key === "." || key.startsWith("./"));
  if (subpathKeys.length === keys.length) {
    return exportsField;
  }
  if (subpathKeys.length === 0) {
    return { ".": exportsField };
  }
  throw createPublicAccessError(`package ${packageName} exports cannot mix root conditions with subpath keys.`);
}

function getPackageState(state, packageRoot) {
  const normalizedRoot = normalizePath(packageRoot);
  const cached = state.packageStateByRoot.get(normalizedRoot);
  if (cached !== undefined) {
    return cached;
  }

  const packageJsonPath = path.join(normalizedRoot, "package.json");
  let packageJson;
  try {
    packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw createPublicAccessError(`cannot read package.json at ${normalizePath(packageJsonPath)}: ${message}`);
  }
  if (typeof packageJson.name !== "string" || packageJson.name.length === 0) {
    throw createPublicAccessError(`package at ${normalizedRoot} must declare a string name.`);
  }
  if (packageJson.exports === undefined || packageJson.exports === null) {
    throw createPublicAccessError(`package ${packageJson.name} must declare package exports for public access resolution.`);
  }
  const exportsMap = normalizePackageExportsMap(packageJson.exports, packageJson.name);

  const packageState = {
    rootPath: normalizedRoot,
    packageName: packageJson.name,
    publicModuleByAccessPath: collectPackagePublicModules(state, normalizedRoot, exportsMap),
    exportGraphByAccessPath: new Map(),
    candidatesBySourceKey: undefined,
  };
  state.packageStateByRoot.set(normalizedRoot, packageState);
  return packageState;
}

function getModuleSymbol(state, sourceFile) {
  return state.checker.getSymbolAtLocation(sourceFile) ?? sourceFile.symbol;
}

function getPublicModuleExportGraph(state, packageState, accessPath, moduleFilePath) {
  const cacheKey = accessPath + "\0" + moduleFilePath;
  const cached = packageState.exportGraphByAccessPath.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }
  const sourceFile = state.sourceFileByName.get(moduleFilePath) ?? state.program.getSourceFile(moduleFilePath);
  if (sourceFile === undefined) {
    throw createPublicAccessError(`public module ${moduleFilePath} is not part of the current program.`);
  }
  const moduleSymbol = getModuleSymbol(state, sourceFile);
  if (moduleSymbol === undefined) {
    throw createPublicAccessError(`cannot inspect public module exports for ${moduleFilePath}.`);
  }

  const exportsByName = new Map();
  const unsupportedRuntimeExportByName = new Map();
  for (const exportSymbol of state.checker.getExportsOfModule(moduleSymbol)) {
    if (exportSymbol.getName() === "default") {
      continue;
    }
    const resolvedSymbol = (exportSymbol.flags & ts.SymbolFlags.Alias) !== 0
      ? state.checker.getAliasedSymbol(exportSymbol)
      : exportSymbol;
    if (resolvedSymbol === undefined || (resolvedSymbol.flags & ts.SymbolFlags.Value) === 0) {
      continue;
    }
    let sourceDefinition;
    try {
      sourceDefinition = resolveSourceDefinitionFromSymbol(state.program, exportSymbol);
    } catch (error) {
      unsupportedRuntimeExportByName.set(exportSymbol.getName(), error);
      continue;
    }
    exportsByName.set(exportSymbol.getName(), {
      exportName: exportSymbol.getName(),
      sourceDefinition,
      sourceKey: getSourceDefinitionKey(sourceDefinition),
    });
  }

  const graph = {
    moduleFilePath,
    exportsByName,
    unsupportedRuntimeExportByName,
  };
  packageState.exportGraphByAccessPath.set(cacheKey, graph);
  return graph;
}

function getPublicModuleExportGraphs(state, packageState, accessPath) {
  const moduleFilePaths = packageState.publicModuleByAccessPath.get(accessPath);
  if (moduleFilePaths === undefined || moduleFilePaths.length === 0) {
    throw createPublicAccessError(`package ${packageState.packageName} does not expose public access path ${JSON.stringify(accessPath)}.`);
  }
  return moduleFilePaths.map((moduleFilePath) => getPublicModuleExportGraph(state, packageState, accessPath, moduleFilePath));
}

function getPublicCandidatesBySourceKey(state, packageState) {
  if (packageState.candidatesBySourceKey !== undefined) {
    return packageState.candidatesBySourceKey;
  }

  const candidatesBySourceKey = new Map();
  for (const accessPath of packageState.publicModuleByAccessPath.keys()) {
    for (const graph of getPublicModuleExportGraphs(state, packageState, accessPath)) {
      for (const exported of graph.exportsByName.values()) {
        const existing = candidatesBySourceKey.get(exported.sourceKey) ?? [];
        const duplicate = existing.find((candidate) => candidate.accessPath === accessPath && candidate.exportName === exported.exportName);
        if (duplicate === undefined) {
          existing.push({
            packageName: packageState.packageName,
            accessPath,
            exportName: exported.exportName,
            moduleFilePath: graph.moduleFilePath,
            moduleFilePaths: [graph.moduleFilePath],
          });
        } else if (!duplicate.moduleFilePaths.includes(graph.moduleFilePath)) {
          duplicate.moduleFilePaths.push(graph.moduleFilePath);
        }
        candidatesBySourceKey.set(exported.sourceKey, existing);
      }
    }
  }

  packageState.candidatesBySourceKey = candidatesBySourceKey;
  return candidatesBySourceKey;
}

function getPackageBoundaryForFile(program, filePath) {
  const state = getProgramState(program);
  return getPackageBoundary(state, filePath);
}

function resolveUniquePublicAccessPath(program, sourceDefinition) {
  const state = getProgramState(program);
  const packageState = getOwningPackage(state, sourceDefinition.filePath);
  if (packageState === undefined) {
    throw createPublicAccessError(`source ${sourceDefinition.filePath} does not belong to a package with public exports.`);
  }
  const candidates = getPublicCandidatesBySourceKey(state, packageState).get(getSourceDefinitionKey(sourceDefinition)) ?? [];
  if (candidates.length === 0) {
    throw createPublicAccessError(`source ${getSourceDefinitionKey(sourceDefinition)} has no public access path in package ${packageState.packageName}.`);
  }
  if (candidates.length > 1) {
    throw createPublicAccessError(`source ${getSourceDefinitionKey(sourceDefinition)} has multiple public access paths in package ${packageState.packageName}; inline import hauling requires exactly one.`);
  }
  return candidates[0];
}

function resolvePublicImportProvenance(program, containingFile, rawSpecifier, importName) {
  const state = getProgramState(program);
  if (rawSpecifier.startsWith(".") || rawSpecifier.startsWith("/")) {
    return undefined;
  }
  const sourceIdentity = require("./source-identity.js");
  const resolvedSource = sourceIdentity.resolveSourceFile(program, containingFile, rawSpecifier);
  const targetPackage = getOwningPackage(state, resolvedSource.path);
  if (targetPackage === undefined) {
    throw createPublicAccessError(`cannot locate package metadata for import ${JSON.stringify(rawSpecifier)}.`);
  }
  const resolvedModuleFilePath = normalizePath(resolvedSource.path);
  let accessPath = getAccessPathForResolvedPackage(rawSpecifier, targetPackage.packageName);
  if (accessPath === undefined) {
    const matchingAccessPaths = [...targetPackage.publicModuleByAccessPath.entries()]
      .filter(([, moduleFilePaths]) => moduleFilePaths.includes(resolvedModuleFilePath))
      .map(([candidateAccessPath]) => candidateAccessPath);
    if (matchingAccessPaths.length !== 1) {
      throw createPublicAccessError(`import alias ${JSON.stringify(rawSpecifier)} resolved into package ${targetPackage.packageName} but does not identify exactly one public access path.`);
    }
    accessPath = matchingAccessPaths[0];
  }
  const publicModuleFilePaths = targetPackage.publicModuleByAccessPath.get(accessPath) ?? [];
  if (!publicModuleFilePaths.includes(resolvedModuleFilePath)) {
    throw createPublicAccessError(`import ${JSON.stringify(rawSpecifier)} resolved to ${resolvedModuleFilePath}, which is not a target of public access path ${JSON.stringify(accessPath)}.`);
  }
  const graph = getPublicModuleExportGraph(state, targetPackage, accessPath, resolvedModuleFilePath);
  const unsupportedError = graph.unsupportedRuntimeExportByName.get(importName);
  if (unsupportedError !== undefined) {
    throw unsupportedError;
  }
  return graph.exportsByName.get(importName);
}

module.exports = {
  getPackageBoundaryForFile,
  registerTsCompilerModule,
  resolvePublicImportProvenance,
  resolveUniquePublicAccessPath,
};
