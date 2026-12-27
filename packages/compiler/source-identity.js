"use strict";

let ts = require("typescript");

const programStateCache = new WeakMap();

function registerTsCompilerModule(nextTs) {
  if (nextTs !== undefined) {
    ts = nextTs;
  }
}

function normalizePath(filePath) {
  return filePath.replace(/\\/g, "/");
}

function createSourceIdentityError(message) {
  return new Error("[source-identity] " + message);
}

function hasModifier(node, kind) {
  return node.modifiers?.some((modifier) => modifier.kind === kind) === true;
}

function hasDefaultModifier(node) {
  return hasModifier(node, ts.SyntaxKind.DefaultKeyword);
}

function hasStaticModifier(node) {
  return hasModifier(node, ts.SyntaxKind.StaticKeyword);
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
    compilerOptions: program.getCompilerOptions(),
    sourceFileByName,
    resolvedSourceFileCache: new Map(),
    sourceDefinitionCache: new WeakMap(),
    sourceFileExportCache: new WeakMap(),
  };
  programStateCache.set(program, state);
  return state;
}

function resolveSourceFile(program, containingFile, rawSpecifier) {
  const state = getProgramState(program);
  const cacheKey = normalizePath(containingFile) + "::" + rawSpecifier;
  const cached = state.resolvedSourceFileCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  const resolution = ts.resolveModuleName(rawSpecifier, containingFile, state.compilerOptions, ts.sys);
  const resolvedModule = resolution.resolvedModule;
  if (resolvedModule === undefined || resolvedModule.resolvedFileName === undefined) {
    throw createSourceIdentityError(`cannot resolve module ${JSON.stringify(rawSpecifier)} from ${normalizePath(containingFile)}.`);
  }

  const resolvedFileName = normalizePath(resolvedModule.resolvedFileName);
  const sourceFile = state.sourceFileByName.get(resolvedFileName) ?? program.getSourceFile(resolvedFileName);
  if (sourceFile === undefined) {
    throw createSourceIdentityError(`resolved module ${JSON.stringify(rawSpecifier)} from ${normalizePath(containingFile)} is not part of the current program: ${resolvedFileName}.`);
  }
  if (sourceFile.isDeclarationFile) {
    throw createSourceIdentityError(`resolved module ${JSON.stringify(rawSpecifier)} from ${normalizePath(containingFile)} points to a declaration file, not a source implementation file: ${normalizePath(sourceFile.fileName)}.`);
  }

  const resolved = { path: normalizePath(sourceFile.fileName) };
  state.resolvedSourceFileCache.set(cacheKey, resolved);
  return resolved;
}

function unwrapUseSite(node) {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isTypeAssertionExpression(current) || ts.isNonNullExpression(current) || (ts.isSatisfiesExpression !== undefined && ts.isSatisfiesExpression(current))) {
    current = current.expression;
  }
  return current;
}

function getRuntimeSymbolFromUseSite(checker, node) {
  const current = unwrapUseSite(node);
  if (ts.isIdentifier(current)) {
    return checker.getSymbolAtLocation(current);
  }
  if (ts.isPropertyAccessExpression(current)) {
    return checker.getSymbolAtLocation(current.name) ?? checker.getSymbolAtLocation(current);
  }
  if (ts.isElementAccessExpression(current)) {
    throw createSourceIdentityError("computed property access cannot be normalized to a supported source definition.");
  }
  throw createSourceIdentityError(`unsupported runtime use-site syntax: ${ts.SyntaxKind[current.kind]}.`);
}

function isTopLevelConstDeclaration(node) {
  if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) {
    return false;
  }
  const declarationList = node.parent;
  const statement = declarationList.parent;
  return ts.isVariableDeclarationList(declarationList)
    && ts.isVariableStatement(statement)
    && ts.isSourceFile(statement.parent)
     && (declarationList.flags & ts.NodeFlags.Const) !== 0;
}

function isSupportedSourceDeclarationNode(declaration) {
  return declaration !== undefined && (ts.isFunctionDeclaration(declaration)
    || ts.isClassDeclaration(declaration)
    || ts.isEnumDeclaration(declaration)
    || ts.isEnumMember(declaration)
    || isTopLevelConstDeclaration(declaration)
    || ts.isMethodDeclaration(declaration)
    || ts.isPropertyDeclaration(declaration));
}

function getSupportedValueDeclaration(symbol) {
  if (symbol === undefined) {
    return undefined;
  }
  if (isSupportedSourceDeclarationNode(symbol.valueDeclaration)) {
    return symbol.valueDeclaration;
  }
  if (symbol.declarations === undefined) {
    return undefined;
  }
  return symbol.declarations.find((declaration) => isSupportedSourceDeclarationNode(declaration));
}

function getImportDeclarationFromSpecifier(declaration) {
  const importDeclaration = declaration.parent?.parent?.parent;
  if (!ts.isImportDeclaration(importDeclaration) || !ts.isStringLiteral(importDeclaration.moduleSpecifier)) {
    throw createSourceIdentityError("unsupported import declaration shape.");
  }
  return importDeclaration;
}

function getExportDeclarationFromSpecifier(declaration) {
  const exportDeclaration = declaration.parent?.parent;
  if (!ts.isExportDeclaration(exportDeclaration)) {
    throw createSourceIdentityError("unsupported export declaration shape.");
  }
  return exportDeclaration;
}

function getExportedBindingNameFromDeclaration(declaration) {
  if (declaration === undefined || declaration.name === undefined || !ts.isIdentifier(declaration.name)) {
    throw createSourceIdentityError("unsupported export declaration binding shape.");
  }
  if (declaration.propertyName !== undefined) {
    if (!ts.isIdentifier(declaration.propertyName)) {
      throw createSourceIdentityError("unsupported export declaration binding shape.");
    }
    return declaration.propertyName.text;
  }
  return declaration.name.text;
}

function getSourceFileExports(state, sourceFile) {
  const cached = state.sourceFileExportCache.get(sourceFile);
  if (cached !== undefined) {
    return cached;
  }

  const localBindings = new Map();
  const namedExports = new Map();
  let hasExportStar = false;

  for (const statement of sourceFile.statements) {
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined && ts.isIdentifier(statement.name)) {
      localBindings.set(statement.name.text, statement);
      if (hasModifier(statement, ts.SyntaxKind.ExportKeyword) && !hasDefaultModifier(statement)) {
        namedExports.set(statement.name.text, { kind: "local", localName: statement.name.text });
      }
      continue;
    }

    if (ts.isClassDeclaration(statement) && statement.name !== undefined && ts.isIdentifier(statement.name)) {
      localBindings.set(statement.name.text, statement);
      if (hasModifier(statement, ts.SyntaxKind.ExportKeyword) && !hasDefaultModifier(statement)) {
        namedExports.set(statement.name.text, { kind: "local", localName: statement.name.text });
      }
      continue;
    }

    if (ts.isEnumDeclaration(statement) && statement.name !== undefined && ts.isIdentifier(statement.name)) {
      localBindings.set(statement.name.text, statement);
      if (hasModifier(statement, ts.SyntaxKind.ExportKeyword) && !hasDefaultModifier(statement)) {
        namedExports.set(statement.name.text, { kind: "local", localName: statement.name.text });
      }
      continue;
    }

    if (ts.isVariableStatement(statement) && ts.isSourceFile(statement.parent)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) {
          localBindings.set(declaration.name.text, declaration);
          if (hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
            namedExports.set(declaration.name.text, { kind: "local", localName: declaration.name.text });
          }
        }
      }
      continue;
    }

    if (ts.isImportDeclaration(statement) && statement.importClause !== undefined) {
      if (!statement.importClause.isTypeOnly) {
        if (statement.importClause.name !== undefined) {
          localBindings.set(statement.importClause.name.text, statement.importClause);
        }
        const namedBindings = statement.importClause.namedBindings;
        if (namedBindings !== undefined) {
          if (ts.isNamespaceImport(namedBindings)) {
            localBindings.set(namedBindings.name.text, namedBindings);
          } else {
            for (const element of namedBindings.elements) {
              if (!element.isTypeOnly) {
                localBindings.set(element.name.text, element);
              }
            }
          }
        }
      }
      continue;
    }

    if (ts.isExportDeclaration(statement)) {
      if (statement.exportClause === undefined) {
        hasExportStar = true;
        continue;
      }
      if (!ts.isNamedExports(statement.exportClause)) {
        continue;
      }
      for (const element of statement.exportClause.elements) {
        const exportName = element.name.text;
        const localName = element.propertyName !== undefined ? element.propertyName.text : element.name.text;
        if (statement.moduleSpecifier !== undefined) {
          if (!ts.isStringLiteral(statement.moduleSpecifier)) {
            throw createSourceIdentityError("unsupported export declaration shape.");
          }
          namedExports.set(exportName, {
            kind: "reexport",
            importedName: localName,
            moduleSpecifier: statement.moduleSpecifier.text,
          });
        } else {
          namedExports.set(exportName, { kind: "local", localName });
        }
      }
      continue;
    }

    if (ts.isExportAssignment(statement)) {
      if (statement.exportClause !== undefined && statement.expression !== undefined && ts.isIdentifier(statement.expression)) {
        namedExports.set(statement.expression.text, { kind: "local", localName: statement.expression.text });
        continue;
      }
      namedExports.set("default", { kind: "unsupported-default" });
    }
  }

  const metadata = { localBindings, namedExports, hasExportStar };
  state.sourceFileExportCache.set(sourceFile, metadata);
  return metadata;
}

function resolveNamedExportFromSourceFile(state, sourceFile, exportName, seenFiles = new Set()) {
  const normalizedSourceFile = normalizePath(sourceFile.fileName);
  const seenKey = normalizedSourceFile + "::" + exportName;
  if (seenFiles.has(seenKey)) {
    throw createSourceIdentityError(`named export resolution cycle detected for ${exportName} in ${normalizedSourceFile}.`);
  }
  seenFiles.add(seenKey);

  const metadata = getSourceFileExports(state, sourceFile);
  const entry = metadata.namedExports.get(exportName);
  if (entry !== undefined) {
    if (entry.kind === "unsupported-default") {
      throw createSourceIdentityError("default export is not supported.");
    }
    if (entry.kind === "local") {
      const declaration = metadata.localBindings.get(entry.localName);
      if (declaration === undefined) {
        throw createSourceIdentityError(`missing local binding ${entry.localName} in ${normalizedSourceFile}.`);
      }
      if (ts.isImportSpecifier(declaration)) {
        const importDeclaration = getImportDeclarationFromSpecifier(declaration);
        const resolvedSource = resolveSourceFile(state.program, sourceFile.fileName, importDeclaration.moduleSpecifier.text);
        const targetSourceFile = state.sourceFileByName.get(resolvedSource.path) ?? state.program.getSourceFile(resolvedSource.path);
        if (targetSourceFile === undefined) {
          throw createSourceIdentityError(`resolved import target is not part of the current program: ${resolvedSource.path}.`);
        }
        const importedName = declaration.propertyName !== undefined ? declaration.propertyName.text : declaration.name.text;
        return resolveNamedExportFromSourceFile(state, targetSourceFile, importedName, seenFiles);
      }
      if (ts.isImportClause(declaration)) {
        throw createSourceIdentityError("default export is not supported.");
      }
      if (ts.isNamespaceImport(declaration)) {
        throw createSourceIdentityError("namespace import is not supported.");
      }
      return declaration;
    }
    const resolvedSource = resolveSourceFile(state.program, sourceFile.fileName, entry.moduleSpecifier);
    const targetSourceFile = state.sourceFileByName.get(resolvedSource.path) ?? state.program.getSourceFile(resolvedSource.path);
    if (targetSourceFile === undefined) {
      throw createSourceIdentityError(`resolved re-export target is not part of the current program: ${resolvedSource.path}.`);
    }
    return resolveNamedExportFromSourceFile(state, targetSourceFile, entry.importedName, seenFiles);
  }

  if (metadata.hasExportStar) {
    throw createSourceIdentityError(`export * is not supported while resolving ${exportName} from ${normalizedSourceFile}.`);
  }

  throw createSourceIdentityError(`cannot resolve named export ${exportName} from ${normalizedSourceFile}.`);
}

function ensureNamedTopLevelDeclaration(declaration, kindName) {
  if (declaration.name === undefined || !ts.isIdentifier(declaration.name) || !ts.isSourceFile(declaration.parent)) {
    throw createSourceIdentityError(`${kindName} must be a named top-level declaration.`);
  }
  if (hasDefaultModifier(declaration)) {
    throw createSourceIdentityError(`${kindName} default export is not supported.`);
  }
}

function ensureNamedStaticClassMember(declaration, memberKindName) {
  const classDeclaration = declaration.parent;
  if (!ts.isClassDeclaration(classDeclaration)) {
    throw createSourceIdentityError("object/property paths behind const or object literals are not supported.");
  }
  if (classDeclaration.name === undefined || !ts.isIdentifier(classDeclaration.name) || !ts.isSourceFile(classDeclaration.parent)) {
    throw createSourceIdentityError(`${memberKindName} must belong to a named top-level class declaration.`);
  }
  if (hasDefaultModifier(classDeclaration)) {
    throw createSourceIdentityError(`${memberKindName} on default-export class is not supported.`);
  }
  if (!hasStaticModifier(declaration)) {
    throw createSourceIdentityError(`${memberKindName} must be static.`);
  }
  if (!ts.isIdentifier(declaration.name)) {
    throw createSourceIdentityError(`${memberKindName} computed or private name is not supported.`);
  }
  return classDeclaration;
}

function createSourceDefinitionFromDeclaration(declaration) {
  if (declaration.getSourceFile().isDeclarationFile) {
    throw createSourceIdentityError("declaration-only sources are not supported.");
  }
  if (ts.isFunctionDeclaration(declaration)) {
    ensureNamedTopLevelDeclaration(declaration, "function declaration");
    return {
      filePath: normalizePath(declaration.getSourceFile().fileName),
      pathFromModuleRoot: [declaration.name.text],
    };
  }
  if (ts.isClassDeclaration(declaration)) {
    ensureNamedTopLevelDeclaration(declaration, "class declaration");
    return {
      filePath: normalizePath(declaration.getSourceFile().fileName),
      pathFromModuleRoot: [declaration.name.text],
    };
  }
  if (ts.isEnumDeclaration(declaration)) {
    ensureNamedTopLevelDeclaration(declaration, "enum declaration");
    return {
      filePath: normalizePath(declaration.getSourceFile().fileName),
      pathFromModuleRoot: [declaration.name.text],
    };
  }
  if (ts.isEnumMember(declaration)) {
    const enumDeclaration = declaration.parent;
    if (!ts.isEnumDeclaration(enumDeclaration) || enumDeclaration.name === undefined || !ts.isIdentifier(enumDeclaration.name) || !ts.isSourceFile(enumDeclaration.parent)) {
      throw createSourceIdentityError("enum member must belong to a named top-level enum declaration.");
    }
    if (!ts.isIdentifier(declaration.name)) {
      throw createSourceIdentityError("computed enum member names are not supported.");
    }
    return {
      filePath: normalizePath(declaration.getSourceFile().fileName),
      pathFromModuleRoot: [enumDeclaration.name.text, declaration.name.text],
    };
  }
  if (isTopLevelConstDeclaration(declaration)) {
    const initializer = declaration.initializer !== undefined ? unwrapUseSite(declaration.initializer) : undefined;
    if (initializer !== undefined && (ts.isIdentifier(initializer) || ts.isPropertyAccessExpression(initializer) || ts.isElementAccessExpression(initializer))) {
      throw createSourceIdentityError("const alias chains across runtime values are not supported.");
    }
    return {
      filePath: normalizePath(declaration.getSourceFile().fileName),
      pathFromModuleRoot: [declaration.name.text],
    };
  }
  if (ts.isMethodDeclaration(declaration)) {
    const classDeclaration = ensureNamedStaticClassMember(declaration, "static method");
    return {
      filePath: normalizePath(declaration.getSourceFile().fileName),
      pathFromModuleRoot: [classDeclaration.name.text, declaration.name.text],
    };
  }
  if (ts.isPropertyDeclaration(declaration)) {
    const classDeclaration = ensureNamedStaticClassMember(declaration, "static property");
    return {
      filePath: normalizePath(declaration.getSourceFile().fileName),
      pathFromModuleRoot: [classDeclaration.name.text, declaration.name.text],
    };
  }
  if (ts.isExportAssignment(declaration)) {
    throw createSourceIdentityError("export assignment is not supported.");
  }
  throw createSourceIdentityError(`unsupported source declaration kind: ${ts.SyntaxKind[declaration.kind]}.`);
}

function getSourceDefinitionKey(sourceDefinition) {
  return sourceDefinition.filePath + "#" + sourceDefinition.pathFromModuleRoot.join(".");
}

function resolveSourceDefinitionFromSymbolState(state, symbol) {
  let declaration;
  const primaryDeclaration = symbol.declarations !== undefined ? symbol.declarations[0] : undefined;
  if (primaryDeclaration !== undefined && ts.isImportSpecifier(primaryDeclaration)) {
    const importDeclaration = getImportDeclarationFromSpecifier(primaryDeclaration);
    const resolvedSource = resolveSourceFile(state.program, importDeclaration.getSourceFile().fileName, importDeclaration.moduleSpecifier.text);
    const sourceFile = state.sourceFileByName.get(resolvedSource.path) ?? state.program.getSourceFile(resolvedSource.path);
    if (sourceFile === undefined) {
      throw createSourceIdentityError(`resolved import target is not part of the current program: ${resolvedSource.path}.`);
    }
    const importedName = primaryDeclaration.propertyName !== undefined ? primaryDeclaration.propertyName.text : primaryDeclaration.name.text;
    declaration = resolveNamedExportFromSourceFile(state, sourceFile, importedName);
  } else if (primaryDeclaration !== undefined && ts.isExportSpecifier(primaryDeclaration)) {
    const exportDeclaration = getExportDeclarationFromSpecifier(primaryDeclaration);
    if (exportDeclaration.moduleSpecifier === undefined) {
      declaration = resolveNamedExportFromSourceFile(state, exportDeclaration.getSourceFile(), getExportedBindingNameFromDeclaration(primaryDeclaration));
    } else {
      if (!ts.isStringLiteral(exportDeclaration.moduleSpecifier)) {
        throw createSourceIdentityError("unsupported export declaration shape.");
      }
      const resolvedSource = resolveSourceFile(state.program, exportDeclaration.getSourceFile().fileName, exportDeclaration.moduleSpecifier.text);
      const sourceFile = state.sourceFileByName.get(resolvedSource.path) ?? state.program.getSourceFile(resolvedSource.path);
      if (sourceFile === undefined) {
        throw createSourceIdentityError(`resolved export target is not part of the current program: ${resolvedSource.path}.`);
      }
      const exportedName = getExportedBindingNameFromDeclaration(primaryDeclaration);
      declaration = resolveNamedExportFromSourceFile(state, sourceFile, exportedName);
    }
  } else if (primaryDeclaration !== undefined && primaryDeclaration.parent !== undefined && ts.isExportDeclaration(primaryDeclaration.parent)) {
    const exportDeclaration = primaryDeclaration.parent;
    if (exportDeclaration.moduleSpecifier === undefined) {
      declaration = resolveNamedExportFromSourceFile(state, exportDeclaration.getSourceFile(), getExportedBindingNameFromDeclaration(primaryDeclaration));
    } else {
      if (!ts.isStringLiteral(exportDeclaration.moduleSpecifier)) {
        throw createSourceIdentityError("unsupported export declaration shape.");
      }
      const resolvedSource = resolveSourceFile(state.program, exportDeclaration.getSourceFile().fileName, exportDeclaration.moduleSpecifier.text);
      const sourceFile = state.sourceFileByName.get(resolvedSource.path) ?? state.program.getSourceFile(resolvedSource.path);
      if (sourceFile === undefined) {
        throw createSourceIdentityError(`resolved export target is not part of the current program: ${resolvedSource.path}.`);
      }
      declaration = resolveNamedExportFromSourceFile(state, sourceFile, getExportedBindingNameFromDeclaration(primaryDeclaration));
    }
  } else if (primaryDeclaration !== undefined && ts.isImportClause(primaryDeclaration)) {
    throw createSourceIdentityError("default export is not supported.");
  } else if (primaryDeclaration !== undefined && ts.isNamespaceImport(primaryDeclaration)) {
    throw createSourceIdentityError("namespace import is not supported.");
  } else {
    declaration = getSupportedValueDeclaration(symbol);
  }
  if (declaration === undefined) {
    throw createSourceIdentityError(`cannot resolve a supported runtime source declaration for symbol ${JSON.stringify(symbol.getName())}.`);
  }

  const cached = state.sourceDefinitionCache.get(declaration);
  if (cached !== undefined) {
    return cached;
  }

  const resolved = createSourceDefinitionFromDeclaration(declaration);
  state.sourceDefinitionCache.set(declaration, resolved);
  return resolved;
}

function resolveSourceDefinition(program, useSite) {
  const state = getProgramState(program);
  const current = unwrapUseSite(useSite);
  const symbol = getRuntimeSymbolFromUseSite(state.checker, current);
  if (symbol === undefined) {
    throw createSourceIdentityError("cannot resolve a runtime value symbol from the use-site.");
  }
  return resolveSourceDefinitionFromSymbolState(state, symbol);
}

function resolveSourceDefinitionFromSymbol(program, symbol) {
  const state = getProgramState(program);
  if (symbol === undefined) {
    throw createSourceIdentityError("cannot resolve a runtime value symbol from the use-site.");
  }
  return resolveSourceDefinitionFromSymbolState(state, symbol);
}

module.exports = {
  getSourceDefinitionKey,
  normalizePath,
  registerTsCompilerModule,
  resolveSourceFile,
  resolveSourceDefinition,
  resolveSourceDefinitionFromSymbol,
};
