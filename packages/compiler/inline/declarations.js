// @ts-check
"use strict";

/** @import * as TS from "typescript" */
/** @import * as Types from "../transform-types" */

const { getMathOperation, lowerRobloxMathOperation, lowerRobloxMathType } = require("@clock-p/platform-math/transform");
const path = require("node:path");
const {
  getSourceDefinitionKey,
  registerTsCompilerModule: registerSourceIdentityTsCompilerModule,
  resolveSourceDefinition,
  resolveSourceDefinitionFromSymbol,
} = require("../source-identity.js");
const {
  getPackageBoundaryForFile,
  registerTsCompilerModule: registerPublicAccessTsCompilerModule,
  resolvePublicImportProvenance,
  resolveUniquePublicAccessPath,
} = require("../public-access.js");
const {
  createFreshAllocator: createSharedFreshAllocator,
  createNamespaceImportManager,
} = require("../import-manager.js");
const { runtimeRoot } = require("../runtime-source.js");

function normalizePath(filePath) {
  return filePath.replace(/\\/g, "/");
}

/**
 * 按作者源码身份索引声明，识别 marker 和调用点。索引只属于本次 Program。
 * @param {TS.Program} program
 * @param {Types.InlineExtras | undefined} extras
 */
function createDeclarations(program, extras) {
  const DEFAULT_MAX_INLINE_STATEMENTS = 10;
  const MIN_ALLOWED_INLINE_STATEMENTS = 1;
  const MAX_ALLOWED_INLINE_STATEMENTS = 200;
  const ts = /** @type {Types.CompilerModule} */ (extras !== undefined && extras.ts !== undefined ? extras.ts : require("typescript"));
  registerSourceIdentityTsCompilerModule(ts);
  registerPublicAccessTsCompilerModule(ts);
  const checker = program !== undefined && typeof program.getTypeChecker === "function" ? program.getTypeChecker() : undefined;
  if (checker === undefined) {
    throw new Error("[inline] inline transform requires a program type checker.");
  }
  /** @type {Map<string, TS.SourceFile>} */
  const sourceFileByName = new Map();
  /** @type {Map<string, Types.InlineInfo>} */
  const inlineInfoByKey = new Map();
  /** @type {Set<string>} */
  const inlineMethodNames = new Set();
  /** @type {Map<string, Types.InlineSummary>} */
  const inlineSummaryByKey = new Map();
  /** @type {Map<string, TS.Declaration>} */
  const sourceDeclarationByKey = new Map();
  /** @type {Map<string, Types.ParameterFacts[]>} */
  const inlineParameterFactsByKey = new Map();
  /** @type {WeakMap<TS.Node, boolean>} */
  const mayContainInlineCallByNode = new WeakMap();
  const markerRoot = runtimeRoot(program);
  const canonicalInlineSourceKey = getSourceDefinitionKey({
    filePath: normalizePath(path.join(markerRoot, "inline.ts")),
    pathFromModuleRoot: ["inline"],
  });
  const canonicalFlattenClassSourceKey = getSourceDefinitionKey({
    filePath: normalizePath(path.join(markerRoot, "flatten-class.ts")),
    pathFromModuleRoot: ["FlattenClass"],
  });
  for (const sourceFile of program.getSourceFiles()) {
    sourceFileByName.set(normalizePath(sourceFile.fileName), sourceFile);
  }

  function formatNodeLocation(node) {
    const sourceFile = typeof node.getSourceFile === "function" ? node.getSourceFile() : undefined;
    if (sourceFile === undefined) {
      return "<unknown>";
    }
    const position = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile, false));
    const relativePath = normalizePath(path.relative(process.cwd(), sourceFile.fileName));
    return relativePath + ":" + (position.line + 1) + ":" + (position.character + 1);
  }

  /**
   * @param {TS.Node} node
   * @param {string} message
   * @returns {never}
   */
  function throwInlineError(node, message) {
    throw new Error("[inline] " + formatNodeLocation(node) + " " + message);
  }

  function getDecorators(node) {
    if (typeof ts.canHaveDecorators === "function" && ts.canHaveDecorators(node)) {
      return ts.getDecorators(node) ?? [];
    }
    return node.decorators ?? [];
  }

  function getAliasedSymbol(symbol) {
    if (symbol !== undefined && (symbol.flags & ts.SymbolFlags.Alias) !== 0) {
      return checker.getAliasedSymbol(symbol);
    }
    return symbol;
  }

  function getImportLikeModuleSpecifier(declaration) {
    if (declaration === undefined) {
      return undefined;
    }
    if (ts.isImportSpecifier(declaration)) {
      const importDeclaration = declaration.parent.parent.parent;
      return ts.isImportDeclaration(importDeclaration) && ts.isStringLiteral(importDeclaration.moduleSpecifier)
        ? importDeclaration.moduleSpecifier
        : undefined;
    }
    if (ts.isImportClause(declaration) || ts.isNamespaceImport(declaration)) {
      const importDeclaration = declaration.parent.parent;
      return ts.isImportDeclaration(importDeclaration) && ts.isStringLiteral(importDeclaration.moduleSpecifier)
        ? importDeclaration.moduleSpecifier
        : undefined;
    }
    return undefined;
  }

  function createPackageModuleSpecifier(packageName, accessPath) {
    return accessPath === "." ? packageName : packageName + "/" + accessPath.slice(2);
  }

  function isCanonicalInlineMarkerExpression(expression) {
    const targetExpression = ts.isCallExpression(expression) ? expression.expression : expression;
    const rawSymbol = checker.getSymbolAtLocation(targetExpression);
    const aliasedSymbol = getAliasedSymbol(rawSymbol);
    if (aliasedSymbol === undefined || aliasedSymbol.getName() !== "inline") {
      return false;
    }
    const rawDeclaration = rawSymbol !== undefined && rawSymbol.declarations !== undefined ? rawSymbol.declarations[0] : undefined;
    const importModuleSpecifier = getImportLikeModuleSpecifier(rawDeclaration);
    if (importModuleSpecifier !== undefined) {
      const provenance = resolvePublicImportProvenance(program, targetExpression.getSourceFile().fileName, importModuleSpecifier.text, "inline");
      return provenance !== undefined && provenance.sourceKey === canonicalInlineSourceKey;
    }
    const sourceDefinition = tryResolveSourceDefinitionFromSymbol(aliasedSymbol);
    return sourceDefinition !== undefined && getSourceDefinitionKey(sourceDefinition) === canonicalInlineSourceKey;
  }

  function isInlineLikeDecoratorExpression(expression) {
    const targetExpression = ts.isCallExpression(expression) ? expression.expression : expression;
    const rawSymbol = checker.getSymbolAtLocation(targetExpression);
    const aliasedSymbol = getAliasedSymbol(rawSymbol);
    if (aliasedSymbol !== undefined && aliasedSymbol.getName() === "inline") {
      return true;
    }
    return ts.isIdentifier(targetExpression) && targetExpression.text === "inline";
  }

  function isFlattenClassDecoratorExpression(expression) {
    const targetExpression = ts.isCallExpression(expression) ? expression.expression : expression;
    const rawSymbol = checker.getSymbolAtLocation(targetExpression);
    const aliasedSymbol = getAliasedSymbol(rawSymbol);
    if (aliasedSymbol === undefined || aliasedSymbol.getName() !== "FlattenClass") {
      return false;
    }
    const rawDeclaration = rawSymbol !== undefined && rawSymbol.declarations !== undefined ? rawSymbol.declarations[0] : undefined;
    const importModuleSpecifier = getImportLikeModuleSpecifier(rawDeclaration);
    if (importModuleSpecifier !== undefined) {
      const provenance = resolvePublicImportProvenance(program, targetExpression.getSourceFile().fileName, importModuleSpecifier.text, "FlattenClass");
      return provenance !== undefined && provenance.sourceKey === canonicalFlattenClassSourceKey;
    }
    const sourceDefinition = tryResolveSourceDefinitionFromSymbol(aliasedSymbol);
    return sourceDefinition !== undefined && getSourceDefinitionKey(sourceDefinition) === canonicalFlattenClassSourceKey;
  }

  function classifyInlineDecorator(decorator) {
    if (isCanonicalInlineMarkerExpression(decorator.expression)) {
      return "canonical";
    }
    if (isInlineLikeDecoratorExpression(decorator.expression)) {
      return "invalid-inline";
    }
    return "other";
  }

  function hasInlineDecorator(node) {
    return getDecorators(node).some((decorator) => classifyInlineDecorator(decorator) === "canonical");
  }

  function getCanonicalInlineDecorator(node) {
    return getDecorators(node).find((decorator) => classifyInlineDecorator(decorator) === "canonical");
  }

  function getModifiersWithoutInlineDecorator(node) {
    const modifiers = node.modifiers;
    if (modifiers === undefined) {
      return undefined;
    }
    const nonDecoratorModifiers = modifiers.filter((modifier) => modifier.kind !== ts.SyntaxKind.Decorator);
    return nonDecoratorModifiers.length > 0 ? nonDecoratorModifiers : undefined;
  }

  function getCanonicalClassSymbol(identifier) {
    const raw = checker.getSymbolAtLocation(identifier);
    const symbol = getAliasedSymbol(raw);
    if (symbol === undefined) {
      return undefined;
    }
    if ((symbol.flags & ts.SymbolFlags.Class) === 0) {
      return undefined;
    }
    return symbol;
  }

  function isTopLevelClassDeclaration(node) {
    return ts.isClassDeclaration(node) && ts.isSourceFile(node.parent);
  }

  function isInlineMarkerSymbol(symbol) {
    const resolved = getAliasedSymbol(symbol);
    const sourceDefinition = resolved !== undefined ? tryResolveSourceDefinitionFromSymbol(resolved) : undefined;
    return resolved !== undefined && resolved.getName() === "inline" && sourceDefinition !== undefined && getSourceDefinitionKey(sourceDefinition) === canonicalInlineSourceKey;
  }

  function removeCanonicalInlineImport(node, factory) {
    const importClause = node.importClause;
    if (importClause === undefined || importClause.namedBindings === undefined) {
      return node;
    }
    if (ts.isNamespaceImport(importClause.namedBindings)) {
      return isInlineMarkerOnlyImport(node) ? undefined : node;
    }
    if (!ts.isNamedImports(importClause.namedBindings)) {
      return node;
    }
    const keptElements = importClause.namedBindings.elements.filter((element) => {
      const symbol = checker.getSymbolAtLocation(element.name);
      return !isInlineMarkerSymbol(symbol);
    });
    if (keptElements.length === importClause.namedBindings.elements.length) {
      return node;
    }
    const nextImportClause = keptElements.length > 0 || importClause.name !== undefined
      ? factory.updateImportClause(importClause, importClause.isTypeOnly, importClause.name, keptElements.length > 0 ? factory.updateNamedImports(importClause.namedBindings, keptElements) : undefined)
      : undefined;
    if (nextImportClause === undefined) {
      return undefined;
    }
    return factory.updateImportDeclaration(node, node.modifiers, nextImportClause, node.moduleSpecifier, node.assertClause);
  }

  function getMemberNameText(name) {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
      return name.text;
    }
    return undefined;
  }

  function isIdentifierParameter(parameter) {
    return ts.isIdentifier(parameter.name) && parameter.dotDotDotToken === undefined && parameter.initializer === undefined;
  }

  function isTopLevelConstVariableDeclaration(node) {
    if (!ts.isVariableDeclaration(node) || !ts.isIdentifier(node.name)) {
      return false;
    }
    const declarationList = node.parent;
    const statement = declarationList !== undefined ? declarationList.parent : undefined;
    return ts.isVariableDeclarationList(declarationList)
      && ts.isVariableStatement(statement)
      && ts.isSourceFile(statement.parent)
      && (declarationList.flags & ts.NodeFlags.Const) !== 0;
  }

  function hasExportModifier(node) {
    return node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword) === true;
  }

  function getExportedRuntimeDeclarationInfo(declaration) {
    if (declaration === undefined) {
      return undefined;
    }
    if (ts.isFunctionDeclaration(declaration) && declaration.name !== undefined && ts.isSourceFile(declaration.parent) && hasExportModifier(declaration) && !declaration.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
      return { sourceFile: declaration.getSourceFile(), exportName: declaration.name.text };
    }
    if ((ts.isClassDeclaration(declaration) || ts.isEnumDeclaration(declaration)) && declaration.name !== undefined && ts.isSourceFile(declaration.parent) && hasExportModifier(declaration) && !declaration.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)) {
      return { sourceFile: declaration.getSourceFile(), exportName: declaration.name.text };
    }
    if (isTopLevelConstVariableDeclaration(declaration)) {
      const statement = declaration.parent.parent;
      if (hasExportModifier(statement)) {
        return { sourceFile: declaration.getSourceFile(), exportName: declaration.name.text };
      }
    }
    const declarationName = (ts.isFunctionDeclaration(declaration)
      || ts.isClassDeclaration(declaration)
      || ts.isEnumDeclaration(declaration)
      || ts.isVariableDeclaration(declaration))
      && declaration.name !== undefined
      && ts.isIdentifier(declaration.name)
      ? declaration.name
      : undefined;
    if (declarationName === undefined) {
      return undefined;
    }
    const declarationSymbol = getAliasedSymbol(checker.getSymbolAtLocation(declarationName));
    if (declarationSymbol === undefined) {
      return undefined;
    }
    const namedExports = [];
    for (const statement of declaration.getSourceFile().statements) {
      if (!ts.isExportDeclaration(statement)
        || statement.moduleSpecifier !== undefined
        || statement.exportClause === undefined
        || !ts.isNamedExports(statement.exportClause)) {
        continue;
      }
      for (const element of statement.exportClause.elements) {
        const exportSymbol = getAliasedSymbol(checker.getSymbolAtLocation(element.name));
        if (exportSymbol === declarationSymbol) {
          namedExports.push(element.name.text);
        }
      }
    }
    const preferredExportName = namedExports.includes(declarationName.text)
      ? declarationName.text
      : namedExports.length === 1
        ? namedExports[0]
        : undefined;
    if (preferredExportName !== undefined) {
      return { sourceFile: declaration.getSourceFile(), exportName: preferredExportName };
    }
    return undefined;
  }

  function isStaticPropertyDeclaration(node) {
    return ts.isPropertyDeclaration(node) && node.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
  }

  function isStaticRuntimePropertyAccess(node) {
    if (!ts.isPropertyAccessExpression(node)) {
      return false;
    }
    const ownerSymbol = getCanonicalClassSymbol(node.expression);
    if (ownerSymbol === undefined) {
      return false;
    }
    const memberSymbol = checker.getSymbolAtLocation(node.name);
    const declaration = memberSymbol !== undefined && memberSymbol.declarations !== undefined ? memberSymbol.declarations[0] : undefined;
    return declaration !== undefined && isStaticPropertyDeclaration(declaration);
  }

  function isEnumMemberAccess(node) {
    if (!ts.isPropertyAccessExpression(node)) {
      return false;
    }
    const memberSymbol = checker.getSymbolAtLocation(node.name);
    const declaration = memberSymbol !== undefined && memberSymbol.declarations !== undefined ? memberSymbol.declarations[0] : undefined;
    return declaration !== undefined && ts.isEnumMember(declaration);
  }

  function isAllowedRuntimePropertyAccess(node) {
    return isStaticRuntimePropertyAccess(node) || isEnumMemberAccess(node);
  }

  function isStatementListContainer(node) {
    return ts.isBlock(node) || ts.isSourceFile(node) || ts.isCaseClause(node) || ts.isDefaultClause(node);
  }

  function getMethodQualifiedName(info) {
    return info.className + "." + info.methodName;
  }

  function tryResolveSourceDefinition(node) {
    try {
      return resolveSourceDefinition(program, node);
    } catch {
      return undefined;
    }
  }

  function tryResolveSourceDefinitionFromSymbol(symbol) {
    try {
      return resolveSourceDefinitionFromSymbol(program, symbol);
    } catch {
      return undefined;
    }
  }

  function getOriginalNodeIfDistinct(node) {
    if (typeof ts.getOriginalNode !== "function") {
      return undefined;
    }
    const original = ts.getOriginalNode(node);
    return original !== undefined && original !== node ? original : undefined;
  }

  function tryResolveSourceDefinitionWithOriginal(node) {
    const direct = tryResolveSourceDefinition(node);
    if (direct !== undefined) {
      return direct;
    }
    const original = getOriginalNodeIfDistinct(node);
    return original !== undefined ? tryResolveSourceDefinition(original) : undefined;
  }

  function isSynthesizedNode(node) {
    return node.pos < 0 || node.end < 0;
  }

  /**
   * @param {Types.Expansion["renameBySymbol"]} renameBySymbol
   * @param {Types.Expansion["renameByName"]} renameByName
   * @param {TS.Symbol | undefined} symbol
   * @param {string | undefined} nameText
   * @param {string | TS.Expression} value
   */
  function setRenameEntry(renameBySymbol, renameByName, symbol, nameText, value) {
    if (symbol === undefined) {
      if (nameText !== undefined) {
        renameByName.set(nameText, value);
      }
      return;
    }
    renameBySymbol.set(symbol, value);
    const aliased = getAliasedSymbol(symbol);
    if (aliased !== undefined) {
      renameBySymbol.set(aliased, value);
    }
    if (nameText !== undefined) {
      renameByName.set(nameText, value);
    }
  }

  /**
   * @param {Types.SourceDefinition} sourceDefinition
   * @returns {TS.Declaration | undefined}
   */
  function getSourceDeclaration(sourceDefinition) {
    const key = getSourceDefinitionKey(sourceDefinition);
    const cached = sourceDeclarationByKey.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const sourceFile = sourceFileByName.get(sourceDefinition.filePath) ?? program.getSourceFile(sourceDefinition.filePath);
    if (sourceFile === undefined) {
      throw new Error("[inline] missing source file for source definition: " + key);
    }
    const [rootName, memberName] = sourceDefinition.pathFromModuleRoot;
    for (const statement of sourceFile.statements) {
      if ((ts.isFunctionDeclaration(statement) || ts.isClassDeclaration(statement) || ts.isEnumDeclaration(statement))
        && statement.name !== undefined
        && ts.isIdentifier(statement.name)
        && statement.name.text === rootName) {
        if (memberName === undefined) {
          sourceDeclarationByKey.set(key, statement);
          return statement;
        }
        if (ts.isClassDeclaration(statement)) {
          for (const member of statement.members) {
            if ((ts.isMethodDeclaration(member) || ts.isPropertyDeclaration(member))
              && ts.isIdentifier(member.name)
              && member.name.text === memberName) {
              sourceDeclarationByKey.set(key, member);
              return member;
            }
          }
        }
        if (ts.isEnumDeclaration(statement)) {
          for (const member of statement.members) {
            if (ts.isIdentifier(member.name) && member.name.text === memberName) {
              sourceDeclarationByKey.set(key, member);
              return member;
            }
          }
        }
      }
      if (memberName === undefined && ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.name.text === rootName) {
            sourceDeclarationByKey.set(key, declaration);
            return declaration;
          }
        }
      }
    }
    throw new Error("[inline] missing source declaration for source definition: " + key);
  }

  function getInlineInfoBySourceDefinition(sourceDefinition) {
    return inlineInfoByKey.get(getSourceDefinitionKey(sourceDefinition));
  }

  function getInlineInfoByKey(key) {
    return inlineInfoByKey.get(key);
  }

  function getFunctionLikeOwner(node) {
    let current = node.parent;
    while (current !== undefined) {
      if (ts.isFunctionLike(current)) {
        return current;
      }
      current = current.parent;
    }
    return undefined;
  }

  function isDeclarationNameIdentifier(node) {
    const parent = node.parent;
    return (ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isFunctionDeclaration(parent) || ts.isClassDeclaration(parent) || ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent) || ts.isBindingElement(parent) || ts.isTypeAliasDeclaration(parent) || ts.isInterfaceDeclaration(parent)) && parent.name === node;
  }

  function collectInlineInfos() {
    for (const sourceFile of program.getSourceFiles()) {
      if (sourceFile.isDeclarationFile) {
        continue;
      }
      for (const statement of sourceFile.statements) {
        if (!ts.isClassDeclaration(statement)) {
          continue;
        }
        for (const member of statement.members) {
          if (!ts.isMethodDeclaration(member)) {
            continue;
          }
          const invalidInlineDecorator = getDecorators(member).find((decorator) => classifyInlineDecorator(decorator) === "invalid-inline");
          if (invalidInlineDecorator !== undefined) {
            throwInlineError(invalidInlineDecorator, "@inline marker must use the public @clock-p/runtime/inline export. Use `import { inline } from \"@clock-p/runtime/inline\"`.");
          }
          if (!hasInlineDecorator(member)) {
            continue;
          }
          const inlineDecorator = getCanonicalInlineDecorator(member);
          const inlineOptions = validateInlineDeclarationShape(statement, member, inlineDecorator);
          const classSourceDefinition = resolveSourceDefinition(program, statement.name);
          const methodSourceDefinition = resolveSourceDefinition(program, member.name);
          const key = getSourceDefinitionKey(methodSourceDefinition);
          inlineInfoByKey.set(key, {
            key,
            node: /** @type {Types.InlineMethod} */ (member),
            classNode: statement,
            classKey: getSourceDefinitionKey(classSourceDefinition),
            methodName: /** @type {TS.Identifier | TS.StringLiteral | TS.NumericLiteral} */ (member.name).text,
            className: statement.name.text,
            sourceFile,
            inlineCalls: [],
            inlineOptions,
          });
          inlineMethodNames.add(/** @type {TS.Identifier | TS.StringLiteral | TS.NumericLiteral} */ (member.name).text);
        }
      }
    }
  }

  function validateInlineDecoratorConfig(decorator) {
    if (decorator === undefined) {
      return { maxStatements: DEFAULT_MAX_INLINE_STATEMENTS };
    }
    const expression = decorator.expression;
    if (!ts.isCallExpression(expression)) {
      return { maxStatements: DEFAULT_MAX_INLINE_STATEMENTS };
    }
    if (expression.arguments.length === 0) {
      return { maxStatements: DEFAULT_MAX_INLINE_STATEMENTS };
    }
    if (expression.arguments.length !== 1) {
      throwInlineError(expression, "@inline(...) only supports a single options object with maxStatements.");
    }
    const optionsArgument = expression.arguments[0];
    if (!ts.isObjectLiteralExpression(optionsArgument)) {
      throwInlineError(optionsArgument, "@inline(...) only supports an object literal options argument.");
    }
    if (optionsArgument.properties.length !== 1) {
      throwInlineError(optionsArgument, "@inline(...) only supports the maxStatements option.");
    }
    const property = optionsArgument.properties[0];
    if (!ts.isPropertyAssignment(property) || property.name === undefined || getMemberNameText(property.name) !== "maxStatements") {
      throwInlineError(property, "@inline(...) only supports the maxStatements option.");
    }
    if (!ts.isIdentifier(property.name)) {
      throwInlineError(property.name, "@inline(...) only supports the identifier key maxStatements.");
    }
    if (!ts.isNumericLiteral(property.initializer)) {
      throwInlineError(property.initializer, "@inline({ maxStatements }) requires an integer numeric literal.");
    }
    const rawValue = Number(property.initializer.text);
    if (!Number.isInteger(rawValue)) {
      throwInlineError(property.initializer, "@inline({ maxStatements }) requires an integer numeric literal.");
    }
    if (rawValue < MIN_ALLOWED_INLINE_STATEMENTS || rawValue > MAX_ALLOWED_INLINE_STATEMENTS) {
      throwInlineError(property.initializer, "@inline({ maxStatements }) must be between 1 and 200.");
    }
    return { maxStatements: rawValue };
  }

  function validateInlineDeclarationShape(classNode, member, inlineDecorator) {
    if (!isTopLevelClassDeclaration(classNode) || classNode.name === undefined) {
      throwInlineError(member, "@inline only supports top-level named class static methods.");
    }
    if (member.body === undefined) {
      throwInlineError(member, "@inline method must declare a body.");
    }
    if (!member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)) {
      throwInlineError(member, "@inline only supports static methods.");
    }
    const classRuntimeDecorator = getDecorators(classNode).find((decorator) => !isFlattenClassDecoratorExpression(decorator.expression));
    if (classRuntimeDecorator !== undefined) {
      throwInlineError(classRuntimeDecorator, "@inline candidate classes cannot use runtime decorators.");
    }
    for (const classMember of classNode.members) {
      if (ts.isClassStaticBlockDeclaration(classMember)) {
        throwInlineError(classMember, "@inline candidate classes cannot use static blocks.");
      }
      const memberRuntimeDecorator = getDecorators(classMember).find((decorator) => classifyInlineDecorator(decorator) !== "canonical");
      if (memberRuntimeDecorator !== undefined) {
        throwInlineError(memberRuntimeDecorator, "@inline candidate classes cannot use runtime member decorators.");
      }
    }
    const memberNameText = getMemberNameText(member.name);
    const siblingOverloads = classNode.members.filter((candidate) => {
      return ts.isMethodDeclaration(candidate)
        && candidate !== member
        && candidate.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword)
        && getMemberNameText(candidate.name) === memberNameText;
    });
    if (siblingOverloads.length > 0) {
      throwInlineError(member, "@inline does not support overload authoring.");
    }
    if (member.asteriskToken !== undefined) {
      throwInlineError(member, "@inline does not support generators.");
    }
    if (member.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword)) {
      throwInlineError(member, "@inline does not support async methods.");
    }
    if (member.typeParameters !== undefined && member.typeParameters.length > 0) {
      throwInlineError(member, "@inline does not support type parameters.");
    }
    if (ts.isPrivateIdentifier(member.name)) {
      throwInlineError(member.name, "@inline does not support private identifiers.");
    }
    for (const parameter of member.parameters) {
      if (!isIdentifierParameter(parameter)) {
        throwInlineError(parameter, "@inline only supports identifier parameters without defaults, rest, or destructuring.");
      }
    }
    return validateInlineDecoratorConfig(inlineDecorator);
  }

  function isInlineMarkerOnlyImport(statement) {
    const clause = statement.importClause;
    if (clause === undefined || clause.isTypeOnly || clause.name !== undefined || clause.namedBindings === undefined) {
      return false;
    }
    if (ts.isNamespaceImport(clause.namedBindings)) {
      const namespaceBinding = clause.namedBindings.name;
      const namespaceSymbol = checker.getSymbolAtLocation(namespaceBinding);
      if (namespaceSymbol === undefined) {
        return false;
      }
      const resolvedNamespaceSymbol = getAliasedSymbol(namespaceSymbol) ?? namespaceSymbol;
      const provenance = resolvePublicImportProvenance(program, statement.getSourceFile().fileName, statement.moduleSpecifier.text, "inline");
      if (provenance === undefined || provenance.sourceKey !== canonicalInlineSourceKey) {
        return false;
      }
      let sawUsage = false;
      let validUsage = true;
      function visit(node) {
        if (!validUsage) {
          return;
        }
        if (ts.isIdentifier(node) && node !== namespaceBinding) {
          const nodeSymbol = checker.getSymbolAtLocation(node);
          const resolvedNodeSymbol = nodeSymbol !== undefined ? (getAliasedSymbol(nodeSymbol) ?? nodeSymbol) : undefined;
          if (nodeSymbol === namespaceSymbol || resolvedNodeSymbol === resolvedNamespaceSymbol) {
            sawUsage = true;
            const propertyAccess = ts.isPropertyAccessExpression(node.parent) && node.parent.expression === node ? node.parent : undefined;
            const decoratorExpression = propertyAccess !== undefined && propertyAccess.name.text === "inline"
              ? (ts.isCallExpression(propertyAccess.parent) && propertyAccess.parent.expression === propertyAccess ? propertyAccess.parent : propertyAccess)
              : undefined;
            const decorator = decoratorExpression !== undefined && ts.isDecorator(decoratorExpression.parent) && decoratorExpression.parent.expression === decoratorExpression
              ? decoratorExpression.parent
              : undefined;
            if (decorator === undefined) {
              validUsage = false;
              return;
            }
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(statement.getSourceFile());
      return sawUsage && validUsage;
    }
    if (!ts.isNamedImports(clause.namedBindings)) {
      return false;
    }
    if (clause.namedBindings.elements.length === 0) {
      return false;
    }
    return clause.namedBindings.elements.every((element) => {
      const symbol = checker.getSymbolAtLocation(element.name);
      return symbol !== undefined && isInlineMarkerSymbol(symbol);
    });
  }

  /**
   * @param {TS.CallExpression} callExpression
   * @returns {Types.InlineInfo | undefined}
   */
  function resolveInlineCallInfo(callExpression) {
    if (ts.isElementAccessExpression(callExpression.expression)) {
      const elementInlineInfo = resolveInlineInfoFromReference(callExpression.expression);
      if (elementInlineInfo !== undefined) {
        throwInlineError(callExpression.expression, "@inline external usage only supports direct ClassName.Method(...) calls; element access is forbidden.");
      }
      return undefined;
    }
    if (!ts.isPropertyAccessExpression(callExpression.expression)) {
      return undefined;
    }
    const inlineInfo = resolveInlineInfoFromReference(callExpression.expression);
    if (inlineInfo === undefined) {
      return undefined;
    }
    if (callExpression.questionDotToken !== undefined || callExpression.expression.questionDotToken !== undefined) {
      throwInlineError(callExpression, "@inline external usage does not support optional calls.");
    }
    const receiver = callExpression.expression.expression;
    if (!ts.isIdentifier(receiver)) {
      throwInlineError(callExpression.expression, "@inline external usage only supports direct ClassName.Method(...) calls to the declaring class symbol.");
    }
    const receiverSourceDefinition = tryResolveSourceDefinitionWithOriginal(receiver);
    if (receiverSourceDefinition === undefined) {
      throwInlineError(callExpression.expression, "@inline external usage only supports direct ClassName.Method(...) calls to the declaring class symbol.");
    } else if (getSourceDefinitionKey(receiverSourceDefinition) !== inlineInfo.classKey) {
      throwInlineError(callExpression.expression, "@inline external usage only supports direct ClassName.Method(...) calls to the declaring class symbol.");
    }
    return inlineInfo;
  }

  function resolveInlineInfoFromElementAccess(node) {
    if (node.argumentExpression === undefined || !ts.isStringLiteralLike(node.argumentExpression)) {
      return undefined;
    }
    const receiverType = checker.getTypeAtLocation(node.expression);
    const propertySymbol = receiverType.getProperty(node.argumentExpression.text);
    const sourceDefinition = propertySymbol !== undefined ? tryResolveSourceDefinitionFromSymbol(propertySymbol) : undefined;
    return sourceDefinition !== undefined ? getInlineInfoBySourceDefinition(sourceDefinition) : undefined;
  }

  function getPossibleInlineMethodName(node) {
    if (ts.isPropertyAccessExpression(node)) {
      return node.name.text;
    }
    if (ts.isElementAccessExpression(node)) {
      return node.argumentExpression !== undefined && ts.isStringLiteralLike(node.argumentExpression)
        ? node.argumentExpression.text
        : undefined;
    }
    if (ts.isQualifiedName(node)) {
      return node.right.text;
    }
    return undefined;
  }

  function resolveInlineInfoFromReference(node) {
    const methodName = getPossibleInlineMethodName(node);
    if (methodName === undefined || !inlineMethodNames.has(methodName)) {
      return undefined;
    }
    if (ts.isPropertyAccessExpression(node)) {
      const sourceDefinition = tryResolveSourceDefinition(node);
      return sourceDefinition !== undefined ? getInlineInfoBySourceDefinition(sourceDefinition) : undefined;
    }
    if (ts.isElementAccessExpression(node)) {
      return resolveInlineInfoFromElementAccess(node);
    }
    if (ts.isQualifiedName(node)) {
      const methodSymbol = checker.getSymbolAtLocation(node.right);
      const sourceDefinition = methodSymbol !== undefined ? tryResolveSourceDefinitionFromSymbol(methodSymbol) : undefined;
      return sourceDefinition !== undefined ? getInlineInfoBySourceDefinition(sourceDefinition) : undefined;
    }
    return undefined;
  }

  function mayContainInlineCall(node) {
    const cached = mayContainInlineCallByNode.get(node);
    if (cached !== undefined) {
      return cached;
    }
    if (ts.isCallExpression(node)) {
      const methodName = getPossibleInlineMethodName(node.expression);
      if (methodName !== undefined && inlineMethodNames.has(methodName)) {
        mayContainInlineCallByNode.set(node, true);
        return true;
      }
    }
    let result = false;
    ts.forEachChild(node, (child) => {
      if (!result && mayContainInlineCall(child)) {
        result = true;
      }
    });
    mayContainInlineCallByNode.set(node, result);
    return result;
  }

  return {
    program, path, normalizePath, getMathOperation, lowerRobloxMathOperation, lowerRobloxMathType,
    getSourceDefinitionKey, resolveSourceDefinition, resolveSourceDefinitionFromSymbol,
    getPackageBoundaryForFile, resolvePublicImportProvenance, resolveUniquePublicAccessPath,
    createSharedFreshAllocator, createNamespaceImportManager,
    DEFAULT_MAX_INLINE_STATEMENTS, ts, checker, sourceFileByName, inlineInfoByKey, inlineSummaryByKey,
    inlineParameterFactsByKey, formatNodeLocation, throwInlineError, getAliasedSymbol,
    createPackageModuleSpecifier, hasInlineDecorator, getModifiersWithoutInlineDecorator,
    removeCanonicalInlineImport, isTopLevelConstVariableDeclaration, getExportedRuntimeDeclarationInfo,
    isAllowedRuntimePropertyAccess, isStatementListContainer, getMethodQualifiedName,
    tryResolveSourceDefinition, tryResolveSourceDefinitionFromSymbol, getOriginalNodeIfDistinct,
    isSynthesizedNode, setRenameEntry, getSourceDeclaration, getInlineInfoByKey, getFunctionLikeOwner,
    isDeclarationNameIdentifier, resolveInlineCallInfo, resolveInlineInfoFromReference, mayContainInlineCall,
    collectInlineInfos,
  };
}

module.exports = createDeclarations;
