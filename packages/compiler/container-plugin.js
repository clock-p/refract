"use strict";

const path = require("node:path");
const {
  countedUsageError,
  createFileMatcher,
  getContainerKindFromExpression,
  isArrayType,
  isStringType,
  isWriteAccess,
  makeSpanKey,
} = require("./container-shared");

const DIAGNOSTIC_SOURCE = "@clock-p/compiler/containers";
const DIAGNOSTIC_CODES = {
  arraySizeMethod: 92001,
  mapSetSizeAccess: 92002,
  arrayLengthWrite: 92003,
  stringSizeAccess: 92004,
};

const DIAGNOSTIC_MESSAGES = {
  arraySizeMethod: "禁止使用 Array.size()。请改为 .length，并通过 Roblox 编译链 transform 兼容。",
  mapSetSizeAccess: "禁止使用原生 Map/Set 的 size。roblox-ts 下它会退化为 O(n) 计数；如需稳定数量，请使用 CountedMap/CountedSet。",
  arrayLengthWrite: "当前只支持只读 .length。写访问不会被 Roblox transform 兼容，请改成显式容器操作。",
  stringSizeAccess: "禁止使用 String.size 或 String.size()。请改为 .length，并通过 Roblox 编译链 transform 兼容。",
};

function createDiagnostic(ts, sourceFile, node, code, messageText) {
  return {
    file: sourceFile,
    start: node.getStart(sourceFile, false),
    length: node.getWidth(sourceFile),
    category: ts.DiagnosticCategory.Error,
    code,
    source: DIAGNOSTIC_SOURCE,
    messageText,
  };
}

function getProjectDirectory(info) {
  const project = info.project;
  if (project !== undefined) {
    if (typeof project.getCurrentDirectory === "function") {
      return project.getCurrentDirectory();
    }

    if (typeof project.getProjectName === "function") {
      return path.dirname(project.getProjectName());
    }
  }

  return process.cwd();
}

function getProjectRoot(info) {
  const config = info.config ?? {};
  const projectDirectory = getProjectDirectory(info);
  if (typeof config.projectRoot === "string" && config.projectRoot.length > 0) {
    return path.resolve(projectDirectory, config.projectRoot);
  }

  return projectDirectory;
}

function collectContainerDiagnostics(ts, sourceFile, checker) {
  const diagnostics = [];
  const allowedLengthReads = new Set();

  function visit(node) {
    const message = countedUsageError(ts, checker, node);
    if (message) diagnostics.push(createDiagnostic(ts, sourceFile, node, 92005, message));
    if (ts.isPropertyAccessExpression(node)) {
      const propertyName = node.name.text;
      if (propertyName === "length") {
        const expressionType = checker.getTypeAtLocation(node.expression);
        if (isArrayType(ts, checker, expressionType) || isStringType(ts, checker, expressionType)) {
          if (isWriteAccess(ts, node)) {
            diagnostics.push(createDiagnostic(ts, sourceFile, node.name, DIAGNOSTIC_CODES.arrayLengthWrite, DIAGNOSTIC_MESSAGES.arrayLengthWrite));
          } else {
            allowedLengthReads.add(makeSpanKey(node.name.getStart(sourceFile, false), node.name.getWidth(sourceFile)));
          }
        }
      }

      if (propertyName === "size" && (!ts.isCallExpression(node.parent) || node.parent.expression !== node)) {
        const containerKind = getContainerKindFromExpression(ts, checker, node.expression);
        if (containerKind === "map" || containerKind === "set") {
          diagnostics.push(createDiagnostic(ts, sourceFile, node.name, DIAGNOSTIC_CODES.mapSetSizeAccess, DIAGNOSTIC_MESSAGES.mapSetSizeAccess));
        } else if (containerKind === "string") {
          diagnostics.push(createDiagnostic(ts, sourceFile, node.name, DIAGNOSTIC_CODES.stringSizeAccess, DIAGNOSTIC_MESSAGES.stringSizeAccess));
        }
      }
    }

    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === "size") {
      const containerKind = getContainerKindFromExpression(ts, checker, node.expression.expression);
      if (containerKind === "array") {
        diagnostics.push(createDiagnostic(ts, sourceFile, node.expression.name, DIAGNOSTIC_CODES.arraySizeMethod, DIAGNOSTIC_MESSAGES.arraySizeMethod));
      } else if (containerKind === "string") {
        diagnostics.push(createDiagnostic(ts, sourceFile, node.expression.name, DIAGNOSTIC_CODES.stringSizeAccess, DIAGNOSTIC_MESSAGES.stringSizeAccess));
      } else if (containerKind === "map" || containerKind === "set") {
        diagnostics.push(createDiagnostic(ts, sourceFile, node.expression.name, DIAGNOSTIC_CODES.mapSetSizeAccess, DIAGNOSTIC_MESSAGES.mapSetSizeAccess));
      }
    }

    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return { diagnostics, allowedLengthReads };
}

function shouldSuppressBaseDiagnostic(diagnostic, allowedLengthReads) {
  if (diagnostic.start === undefined || diagnostic.length === undefined) {
    return false;
  }

  if (diagnostic.code !== 2339 && diagnostic.code !== 2551) {
    return false;
  }

  return allowedLengthReads.has(makeSpanKey(diagnostic.start, diagnostic.length));
}

function init(modules) {
  const ts = modules.typescript;

  function create(info) {
    const languageService = info.languageService;
    const proxy = Object.create(null);

    for (const key of Object.keys(languageService)) {
      const value = languageService[key];
      proxy[key] = typeof value === "function" ? value.bind(languageService) : value;
    }

    const fileMatcher = createFileMatcher(info.config ?? {}, {
      projectRoot: getProjectRoot(info),
    });

    proxy.getSemanticDiagnostics = (fileName) => {
      const baseDiagnostics = languageService.getSemanticDiagnostics(fileName);
      const program = languageService.getProgram();
      if (program === undefined) {
        return baseDiagnostics;
      }

      const sourceFile = program.getSourceFile(fileName);
      if (sourceFile === undefined || sourceFile.isDeclarationFile || !fileMatcher(fileName)) {
        return baseDiagnostics;
      }

      const checker = program.getTypeChecker();
      const { diagnostics, allowedLengthReads } = collectContainerDiagnostics(ts, sourceFile, checker);
      const filteredDiagnostics = baseDiagnostics.filter((diagnostic) => !shouldSuppressBaseDiagnostic(diagnostic, allowedLengthReads));
      return filteredDiagnostics.concat(diagnostics);
    };

    return proxy;
  }

  return { create };
}

module.exports = init;
module.exports.DIAGNOSTIC_CODES = DIAGNOSTIC_CODES;
module.exports.DIAGNOSTIC_MESSAGES = DIAGNOSTIC_MESSAGES;
module.exports.collectContainerDiagnostics = collectContainerDiagnostics;
