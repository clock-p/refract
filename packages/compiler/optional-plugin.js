"use strict";

const { collectUnsupportedOptionalChains } = require("./optional-support.js");

const DIAGNOSTIC_CODE = 91001;
const DIAGNOSTIC_SOURCE = "ts-refract-optional-chain";

function createOptionalChainDiagnostic(ts, sourceFile, unsupported) {
  return {
    file: sourceFile,
    start: unsupported.questionDotToken.getStart(sourceFile, false),
    length: unsupported.questionDotToken.getWidth(sourceFile),
    category: ts.DiagnosticCategory.Error,
    code: DIAGNOSTIC_CODE,
    source: DIAGNOSTIC_SOURCE,
    messageText: unsupported.unsupportedMessage,
  };
}

function collectOptionalChainDiagnostics(ts, sourceFile) {
  return collectUnsupportedOptionalChains(ts, sourceFile).map((unsupported) => (
    createOptionalChainDiagnostic(ts, sourceFile, unsupported)
  ));
}

function init(modules) {
  const ts = modules.typescript;

  function create(info) {
    const languageService = info.languageService;
    const matches = require("./container-shared").createFileMatcher(info.config ?? {}, {
      projectRoot: info.project?.getCurrentDirectory?.() ?? process.cwd(),
    });
    const proxy = Object.create(null);

    for (const key of Object.keys(languageService)) {
      const value = languageService[key];
      proxy[key] = typeof value === "function" ? value.bind(languageService) : value;
    }

    proxy.getSemanticDiagnostics = (fileName) => {
      const baseDiagnostics = languageService.getSemanticDiagnostics(fileName);
      const program = languageService.getProgram();
      if (program === undefined) {
        return baseDiagnostics;
      }

      const sourceFile = program.getSourceFile(fileName);
      if (sourceFile === undefined || sourceFile.isDeclarationFile || (info.config && !matches(fileName))) {
        return baseDiagnostics;
      }
      return baseDiagnostics.concat(collectOptionalChainDiagnostics(ts, sourceFile));
    };

    return proxy;
  }

  return { create };
}

module.exports = init;
module.exports.DIAGNOSTIC_CODE = DIAGNOSTIC_CODE;
module.exports.DIAGNOSTIC_SOURCE = DIAGNOSTIC_SOURCE;
module.exports.collectOptionalChainDiagnostics = collectOptionalChainDiagnostics;
