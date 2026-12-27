// @ts-check
"use strict";

/** @import * as TS from "typescript" */
/** @import * as Types from "../transform-types" */

const { getMathOperation } = require("@clock-p/platform-math/transform");
const path = require("node:path");
const {
  getSourceDefinitionKey,
  registerTsCompilerModule: registerSourceIdentityTsCompilerModule,
  resolveSourceDefinitionFromSymbol,
} = require("../source-identity.js");
const {
  registerTsCompilerModule: registerPublicAccessTsCompilerModule,
  resolvePublicImportProvenance,
} = require("../public-access.js");
const { runtimeRoot } = require("../runtime-source.js");

function normalizePath(filePath) {
  return filePath.replace(/\\/g, "/");
}

function escapeRegExp(text) {
  return text.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

function globToRegExp(pattern) {
  const normalized = normalizePath(pattern);
  let out = "^";

  for (let index = 0; index < normalized.length;) {
    const char = normalized[index];
    if (char === "*") {
      const next = normalized[index + 1];
      const afterNext = normalized[index + 2];
      if (next === "*" && afterNext === "/") {
        out += "(?:.*/)?";
        index += 3;
        continue;
      }
      if (next === "*") {
        out += ".*";
        index += 2;
        continue;
      }
      out += "[^/]*";
      index += 1;
      continue;
    }

    if (char === "?") {
      out += "[^/]";
      index += 1;
      continue;
    }

    out += escapeRegExp(char);
    index += 1;
  }

  out += "$";
  return new RegExp(out);
}

/** @param {Types.FlattenOptions} config */
function createFileMatcher(config) {
  const projectRoot = config !== undefined && typeof config.projectRoot === "string" && config.projectRoot.length > 0
    ? path.resolve(config.projectRoot)
    : process.cwd();
  const includePatterns = Array.isArray(config?.include) && config.include.length > 0 ? config.include : ["src/**/*", "packages/**/*"];
  const excludePatterns = ["**/node_modules/**", "**/*.d.ts"].concat(Array.isArray(config?.exclude) ? config.exclude : []);
  const includeMatchers = includePatterns.map(globToRegExp);
  const excludeMatchers = excludePatterns.map(globToRegExp);

  return (fileName) => {
    const relativePath = normalizePath(path.relative(projectRoot, path.resolve(fileName)));
    if (relativePath === ".." || relativePath.startsWith("../")) {
      return false;
    }
    if (excludeMatchers.some((matcher) => matcher.test(relativePath))) {
      return false;
    }
    return includeMatchers.some((matcher) => matcher.test(relativePath));
  };
}

/**
 * 绑定本次 Program 的编译器和缓存，按声明身份识别 marker、装饰器和成员。
 * @param {TS.Program | undefined} program
 * @param {Types.FlattenOptions | undefined} config
 * @param {Types.CompilerExtras | undefined} extras
 */
function createSymbols(program, config, extras) {
  const ts = /** @type {Types.CompilerModule} */ (extras !== undefined && extras.ts !== undefined ? extras.ts : require("typescript"));
  registerSourceIdentityTsCompilerModule(ts);
  registerPublicAccessTsCompilerModule(ts);
  const checker = program !== undefined && typeof program.getTypeChecker === "function" ? program.getTypeChecker() : undefined;
  const target = config !== undefined && typeof config.target === "string" ? config.target : "roblox";
  const matchesProject = createFileMatcher(config ?? {});
  /** @type {Map<TS.Symbol, Types.ClassInfo>} */
  const classInfoBySymbol = new Map();
  /** @type {Map<TS.Symbol, Types.ClassSurface>} */
  const classSurfaceBySymbol = new Map();
  /** @type {Map<TS.Symbol, Set<string>>} */
  const classFieldNamesBySymbol = new Map();
  /** @type {Map<TS.Symbol, Map<string, TS.PropertyDeclaration>>} */
  const classFieldMembersBySymbol = new Map();
  /** @type {Map<TS.MethodDeclaration, Types.MixinFactory>} */
  const mixinFactoryInfoByMethod = new Map();
  /** @type {Set<TS.ClassDeclaration>} */
  const validMixinLayerClassNodes = new Set();
  /** @type {WeakMap<TS.Node, TS.MethodDeclaration | typeof NO_FLATTEN_MIXIN_FACTORY_METHOD>} */
  const flattenMixinFactoryMethodByMemberAccess = new WeakMap();
  /** @type {WeakMap<TS.ClassDeclaration, { member: TS.ClassElement, memberName: string }[]>} */
  const flattenSuperMembersByClassNode = new WeakMap();
  const NO_FLATTEN_MIXIN_FACTORY_METHOD = Symbol("no-flatten-mixin-factory-method");
  const FLATTEN_CLASS_MODULE_SPECIFIER = "@clock-p/runtime/flatten-class";
  const FLATTEN_CLASS_DECORATOR_NAME = "FlattenClass";
  const FLATTEN_MIXIN_FACTORY_DECORATOR_NAME = "FlattenMixinFactory";
  const FLATTEN_CREATE_API_NAME = "FlattenCreate";
  const FLATTEN_EMPTY_OBJECT_NAME = "FlattenEmptyObject";
  const FLATTEN_CREATE_METHOD_NAME = "Create";
  const FLATTEN_INIT_METHOD_NAME = "Init";
  const FLATTEN_ASSERT_RUNTIME_HELPER_NAME = "__flatten_assert";
  const FLATTEN_INSTANCEOF_RUNTIME_HELPER_NAME = "__flatten_instanceof";
  const FLATTEN_IS_A_PROPERTY_NAME = "__flatten_is_a";
  const FLATTEN_CTOR_PROPERTY_NAME = "__flatten_ctor";
  const FLATTEN_INIT_DISPATCH_PROPERTY_NAME = "__flatten_init_dispatch";
  const FLATTEN_DEFAULT_VALUE_INIT_PROPERTY_NAME = "__flatten_init_default_value";
  const FLATTEN_OWN_DEFAULT_VALUE_INIT_PROPERTY_NAME = "__flatten_init_own_default_value";
  const FLATTEN_INHERITED_DEFAULT_VALUE_INIT_PREFIX = "__flatten_init_inherited_default_value_";
  const markerRoot = runtimeRoot(program);
  const markerFile = markerRoot && path.join(markerRoot, "flatten-class.ts");
  const fileMatcher = file => path.resolve(file) === markerFile || matchesProject(file);
  const canonicalInlineSourceKey = getSourceDefinitionKey({
    filePath: normalizePath(path.join(markerRoot, "inline.ts")),
    pathFromModuleRoot: ["inline"],
  });
  /** @type {{ flattenClassSymbol?: TS.Symbol, flattenMixinFactorySymbol?: TS.Symbol, flattenCreateSymbol?: TS.Symbol }} */
  let flattenApiSymbols;

  function getDecorators(node) {
    if (typeof ts.canHaveDecorators === "function" && typeof ts.getDecorators === "function" && ts.canHaveDecorators(node)) {
      return ts.getDecorators(node) ?? [];
    }
    return node.decorators ?? [];
  }

  /**
   * @template {TS.Node} T
   * @param {T} node
   * @returns {T}
   */
  function cloneNode(node) {
    return ts.factory.cloneNode(node);
  }

  /**
   * @template {TS.Node} T
   * @param {T} node
   * @returns {T}
   */
  function cloneNodePreservingOriginal(node) {
    return ts.setOriginalNode(ts.factory.cloneNode(node), node);
  }

  function markFlattenSyntheticLocal(node) {
    node.__bloxwebFlattenSyntheticLocal = true;
    return node;
  }

  function cloneNodeArray(nodes) {
    return nodes === undefined ? undefined : nodes.map((node) => cloneNode(node));
  }

  function formatNodeLocation(node) {
    const sourceFile = typeof node.getSourceFile === "function" ? node.getSourceFile() : undefined;
    if (sourceFile === undefined || typeof sourceFile.getLineAndCharacterOfPosition !== "function" || typeof sourceFile.fileName !== "string") {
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
  function throwFlattenClassError(node, message) {
    throw new Error("[FlattenClass] " + formatNodeLocation(node) + " " + message);
  }

  function getModifiersWithoutDecorators(node) {
    return node.modifiers === undefined
      ? undefined
      : node.modifiers.filter((modifier) => modifier.kind !== ts.SyntaxKind.Decorator && modifier.kind !== ts.SyntaxKind.OverrideKeyword);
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
        ? importDeclaration.moduleSpecifier.text
        : undefined;
    }
    if (ts.isImportClause(declaration) || ts.isNamespaceImport(declaration)) {
      const importDeclaration = declaration.parent.parent;
      return ts.isImportDeclaration(importDeclaration) && ts.isStringLiteral(importDeclaration.moduleSpecifier)
        ? importDeclaration.moduleSpecifier.text
        : undefined;
    }
    return undefined;
  }

  function isInlineDecoratorExpression(expression) {
    const targetExpression = ts.isCallExpression(expression) ? expression.expression : expression;
    if (checker === undefined) {
      return false;
    }
    const rawSymbol = checker.getSymbolAtLocation(targetExpression);
    const aliasedSymbol = getAliasedSymbol(rawSymbol);
    if (aliasedSymbol === undefined || aliasedSymbol.getName() !== "inline") {
      return false;
    }
    const rawDeclaration = rawSymbol !== undefined && rawSymbol.declarations !== undefined ? rawSymbol.declarations[0] : undefined;
    const importModuleSpecifier = getImportLikeModuleSpecifier(rawDeclaration);
    if (importModuleSpecifier !== undefined) {
      const provenance = resolvePublicImportProvenance(program, targetExpression.getSourceFile().fileName, importModuleSpecifier, "inline");
      return provenance !== undefined && provenance.sourceKey === canonicalInlineSourceKey;
    }
    try {
      const sourceDefinition = resolveSourceDefinitionFromSymbol(program, aliasedSymbol);
      return getSourceDefinitionKey(sourceDefinition) === canonicalInlineSourceKey;
    } catch {
      return false;
    }
  }

  function getModifiersPreservingInlineDecorators(node) {
    if (node.modifiers === undefined) {
      return undefined;
    }
    const kept = node.modifiers.filter((modifier) => {
      if (modifier.kind === ts.SyntaxKind.OverrideKeyword) {
        return false;
      }
      if (modifier.kind !== ts.SyntaxKind.Decorator) {
        return true;
      }
      return isInlineDecoratorExpression(modifier.expression);
    });
    return kept.length > 0 ? kept : undefined;
  }

  function isFlattenTransformMemberDecoratorExpression(expression) {
    return isInlineDecoratorExpression(expression) || isFlattenMixinFactoryDecoratorExpression(expression);
  }

  function getOrdinaryMemberDecorators(node) {
    return getDecorators(node).filter((decorator) => !isFlattenTransformMemberDecoratorExpression(decorator.expression));
  }

  function getModifiersPreservingOrdinaryDecorators(node) {
    if (node.modifiers === undefined) {
      return undefined;
    }
    const kept = node.modifiers.filter((modifier) => {
      if (modifier.kind === ts.SyntaxKind.OverrideKeyword) {
        return false;
      }
      if (modifier.kind !== ts.SyntaxKind.Decorator) {
        return true;
      }
      return !isFlattenTransformMemberDecoratorExpression(modifier.expression);
    });
    return kept.length > 0 ? kept : undefined;
  }

  function getDeclarePropertyModifiersPreservingOrdinaryDecorators(member) {
    const modifiers = [];
    let addedDeclare = false;
    function addDeclare() {
      if (!addedDeclare) {
        modifiers.push(ts.factory.createModifier(ts.SyntaxKind.DeclareKeyword));
        addedDeclare = true;
      }
    }
    if (member.modifiers !== undefined) {
      for (const modifier of member.modifiers) {
        if (modifier.kind === ts.SyntaxKind.Decorator) {
          if (!isFlattenTransformMemberDecoratorExpression(modifier.expression)) {
            modifiers.push(cloneNode(modifier));
          }
          continue;
        }
        addDeclare();
        if (
          modifier.kind === ts.SyntaxKind.StaticKeyword
          || modifier.kind === ts.SyntaxKind.OverrideKeyword
          || modifier.kind === ts.SyntaxKind.DeclareKeyword
        ) {
          continue;
        }
        modifiers.push(cloneNode(modifier));
      }
    }
    addDeclare();
    return modifiers;
  }

  function getMemberNameText(name) {
    if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
      return name.text;
    }
    return undefined;
  }

  function getStaticPropertyNameText(name) {
    const directName = getMemberNameText(name);
    if (directName !== undefined) {
      return directName;
    }
    if (ts.isComputedPropertyName(name)) {
      const expression = unwrapExpression(name.expression);
      if (ts.isStringLiteral(expression) || ts.isNumericLiteral(expression)) {
        return expression.text;
      }
    }
    return undefined;
  }

  function hasDeclareModifier(node) {
    return node.modifiers !== undefined && node.modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword);
  }

  function hasRuntimeTopLevelBindingNamed(sourceFile, bindingName) {
    function statementDeclaresRuntimeBinding(statement) {
      if (ts.isFunctionDeclaration(statement)) {
        return !hasDeclareModifier(statement) && statement.name !== undefined && statement.name.text === bindingName && statement.body !== undefined;
      }
      if (ts.isClassDeclaration(statement)) {
        return !hasDeclareModifier(statement) && statement.name !== undefined && statement.name.text === bindingName;
      }
      if (ts.isEnumDeclaration(statement)) {
        return !hasDeclareModifier(statement) && statement.name.text === bindingName;
      }
      if (ts.isVariableStatement(statement)) {
        return !hasDeclareModifier(statement) && statement.declarationList.declarations.some((declaration) => ts.isIdentifier(declaration.name) && declaration.name.text === bindingName);
      }
      if (ts.isImportDeclaration(statement) && statement.importClause !== undefined) {
        if (statement.importClause.isTypeOnly) {
          return false;
        }
        if (statement.importClause.name !== undefined && statement.importClause.name.text === bindingName) {
          return true;
        }
        const namedBindings = statement.importClause.namedBindings;
        if (namedBindings !== undefined) {
          if (ts.isNamespaceImport(namedBindings)) {
            return namedBindings.name.text === bindingName;
          }
          return namedBindings.elements.some((element) => !element.isTypeOnly && element.name.text === bindingName);
        }
      }
      return false;
    }

    return sourceFile.statements.some(statementDeclaresRuntimeBinding);
  }

  function unwrapExpression(node) {
    let current = node;
    while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isNonNullExpression(current) || ts.isSatisfiesExpression?.(current)) {
      current = current.expression;
    }
    return current;
  }

  function expressionContainsIdentifier(node, name) {
    let found = false;
    function visit(current) {
      if (found) {
        return;
      }
      if (ts.isIdentifier(current) && current.text === name) {
        found = true;
        return;
      }
      ts.forEachChild(current, visit);
    }
    visit(node);
    return found;
  }

  /**
   * @param {TS.Node} node
   * @returns {TS.Symbol | undefined}
   */
  function getImmediateResolvedSymbol(node) {
    if (checker === undefined) {
      return undefined;
    }
    let symbol = checker.getSymbolAtLocation(node);
    if (symbol === undefined && typeof ts.getOriginalNode === "function") {
      const originalNode = ts.getOriginalNode(node);
      if (originalNode !== undefined && originalNode !== node) {
        symbol = checker.getSymbolAtLocation(originalNode);
      }
    }
    if (symbol === undefined) {
      return undefined;
    }
    if ((symbol.flags & ts.SymbolFlags.Alias) !== 0) {
      symbol = checker.getAliasedSymbol(symbol);
    }
    return symbol;
  }

  /**
   * @param {TS.Node} node
   * @param {Set<TS.Declaration>} [seenDeclarations]
   * @returns {TS.Symbol | undefined}
   */
  function resolveValueSymbol(node, seenDeclarations = new Set()) {
    const current = unwrapExpression(node);
    const symbol = getImmediateResolvedSymbol(current);
    if (symbol === undefined) {
      return undefined;
    }

    const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
    if (declaration !== undefined && !seenDeclarations.has(declaration) && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
      const declarationList = declaration.parent;
      const isConstAlias = ts.isVariableDeclarationList(declarationList) && (declarationList.flags & ts.NodeFlags.Const) !== 0;
      if (isConstAlias) {
        seenDeclarations.add(declaration);
        const resolved = resolveValueSymbol(declaration.initializer, seenDeclarations);
        if (resolved !== undefined) {
          return resolved;
        }
      }
    }

    return symbol;
  }

  function getFlattenApiSymbols() {
    if (flattenApiSymbols !== undefined) {
      return flattenApiSymbols;
    }
    flattenApiSymbols = {
      flattenClassSymbol: undefined,
      flattenMixinFactorySymbol: undefined,
      flattenCreateSymbol: undefined,
    };
    if (checker === undefined || program === undefined) {
      return flattenApiSymbols;
    }

    function hasRequiredFlattenApiSymbols() {
      return flattenApiSymbols.flattenClassSymbol !== undefined
        && flattenApiSymbols.flattenCreateSymbol !== undefined
        && flattenApiSymbols.flattenMixinFactorySymbol !== undefined;
    }

    for (const sourceFile of program.getSourceFiles()) {
      for (const statement of sourceFile.statements) {
        if (ts.isImportDeclaration(statement) && statement.importClause !== undefined && statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === FLATTEN_CLASS_MODULE_SPECIFIER) {
          const namedBindings = statement.importClause.namedBindings;
          if (namedBindings !== undefined && ts.isNamedImports(namedBindings)) {
            for (const element of namedBindings.elements) {
              const importedName = element.propertyName !== undefined ? element.propertyName.text : element.name.text;
              const resolvedSymbol = getImmediateResolvedSymbol(element.name);
              if (importedName === FLATTEN_CLASS_DECORATOR_NAME) {
                flattenApiSymbols.flattenClassSymbol = resolvedSymbol;
              }
              if (importedName === FLATTEN_MIXIN_FACTORY_DECORATOR_NAME) {
                flattenApiSymbols.flattenMixinFactorySymbol = resolvedSymbol;
              }
              if (importedName === FLATTEN_CREATE_API_NAME) {
                flattenApiSymbols.flattenCreateSymbol = resolvedSymbol;
              }
            }
          }
          if (hasRequiredFlattenApiSymbols()) {
            return flattenApiSymbols;
          }
        }
        let moduleSpecifier;
        if ((ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier)) {
          moduleSpecifier = statement.moduleSpecifier;
        }
        if (moduleSpecifier === undefined || moduleSpecifier.text !== FLATTEN_CLASS_MODULE_SPECIFIER) {
          continue;
        }
        const moduleSymbol = checker.getSymbolAtLocation(moduleSpecifier);
        if (moduleSymbol === undefined) {
          continue;
        }
        for (const exportSymbol of checker.getExportsOfModule(moduleSymbol)) {
          const resolvedSymbol = (exportSymbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(exportSymbol) : exportSymbol;
          if (exportSymbol.getName() === FLATTEN_CLASS_DECORATOR_NAME) {
            flattenApiSymbols.flattenClassSymbol = resolvedSymbol;
          }
          if (exportSymbol.getName() === FLATTEN_MIXIN_FACTORY_DECORATOR_NAME) {
            flattenApiSymbols.flattenMixinFactorySymbol = resolvedSymbol;
          }
          if (exportSymbol.getName() === FLATTEN_CREATE_API_NAME) {
            flattenApiSymbols.flattenCreateSymbol = resolvedSymbol;
          }
        }
        if (hasRequiredFlattenApiSymbols()) {
          return flattenApiSymbols;
        }
      }
    }

    return flattenApiSymbols;
  }

  function resolveAliasedSymbol(symbol) {
    if (checker === undefined || symbol === undefined) {
      return symbol;
    }
    return (symbol.flags & ts.SymbolFlags.Alias) !== 0 ? checker.getAliasedSymbol(symbol) : symbol;
  }

  function symbolMatchesCanonical(symbol, canonicalSymbol) {
    if (symbol === undefined || canonicalSymbol === undefined) {
      return false;
    }
    const resolvedSymbol = resolveAliasedSymbol(symbol);
    const resolvedCanonicalSymbol = resolveAliasedSymbol(canonicalSymbol);
    return resolvedSymbol === resolvedCanonicalSymbol;
  }

  function isCanonicalFlattenClassSymbol(symbol) {
    return symbolMatchesCanonical(symbol, getFlattenApiSymbols().flattenClassSymbol);
  }

  function isCanonicalFlattenMixinFactorySymbol(symbol) {
    return symbolMatchesCanonical(symbol, getFlattenApiSymbols().flattenMixinFactorySymbol);
  }

  function isCanonicalFlattenCreateSymbol(symbol) {
    return symbolMatchesCanonical(symbol, getFlattenApiSymbols().flattenCreateSymbol);
  }

  function getImportOrExportModuleSpecifier(declaration) {
    if (ts.isImportSpecifier(declaration)) {
      return declaration.parent.parent.parent.moduleSpecifier;
    }
    if (ts.isExportSpecifier(declaration)) {
      return declaration.parent.parent.moduleSpecifier;
    }
    if (ts.isNamespaceExport(declaration)) {
      return declaration.parent.moduleSpecifier;
    }
    if (ts.isNamespaceImport(declaration)) {
      // 保留旧的三层父节点查找。该祖先在常规 TS 树上没有 moduleSpecifier。
      return /** @type {TS.Node & { moduleSpecifier?: TS.Expression }} */ (declaration.parent.parent.parent).moduleSpecifier;
    }
    return undefined;
  }

  function resolveModuleSymbol(moduleSpecifier) {
    if (checker === undefined || program === undefined || moduleSpecifier === undefined || !ts.isStringLiteral(moduleSpecifier)) {
      return undefined;
    }
    const directSymbol = checker.getSymbolAtLocation(moduleSpecifier);
    if (directSymbol !== undefined) {
      return directSymbol;
    }
    const containingFile = moduleSpecifier.getSourceFile();
    const compilerOptions = typeof program.getCompilerOptions === "function" ? program.getCompilerOptions() : undefined;
    const resolution = ts.resolveModuleName(moduleSpecifier.text, containingFile.fileName, compilerOptions ?? {}, ts.sys);
    const resolvedFileName = resolution.resolvedModule?.resolvedFileName;
    if (resolvedFileName === undefined) {
      return undefined;
    }
    const resolvedSourceFile = program.getSourceFile(resolvedFileName);
    return resolvedSourceFile !== undefined ? checker.getSymbolAtLocation(resolvedSourceFile) : undefined;
  }

  function isCanonicalFlattenApiReference(node, apiName) {
    const current = unwrapExpression(node);
    if (ts.isIdentifier(current)) {
      const directSymbol = checker !== undefined ? checker.getSymbolAtLocation(current) : undefined;
      if (apiName === FLATTEN_CLASS_DECORATOR_NAME) {
        return isCanonicalFlattenClassSymbol(directSymbol);
      }
      if (apiName === FLATTEN_MIXIN_FACTORY_DECORATOR_NAME) {
        return isCanonicalFlattenMixinFactorySymbol(directSymbol);
      }
      if (apiName === FLATTEN_CREATE_API_NAME) {
        return isCanonicalFlattenCreateSymbol(directSymbol);
      }
      return false;
    }
    if (!ts.isPropertyAccessExpression(current) || current.name.text !== apiName || !ts.isIdentifier(current.expression)) {
      return false;
    }
    const namespaceBinding = current.expression.text;
    const namespaceSymbol = checker !== undefined ? checker.getSymbolAtLocation(current.expression) : undefined;
    const sourceFile = current.getSourceFile();
    const canonicalProvenance = resolvePublicImportProvenance(program, sourceFile.fileName, FLATTEN_CLASS_MODULE_SPECIFIER, apiName);
    if (canonicalProvenance === undefined) {
      return false;
    }
    return sourceFile.statements.some((statement) => ts.isImportDeclaration(statement)
      && statement.importClause !== undefined
      && statement.importClause.namedBindings !== undefined
      && ts.isNamespaceImport(statement.importClause.namedBindings)
      && statement.importClause.namedBindings.name.text === namespaceBinding
      && namespaceSymbol !== undefined
      && checker.getSymbolAtLocation(statement.importClause.namedBindings.name) === namespaceSymbol
      && ts.isStringLiteral(statement.moduleSpecifier)
      && resolvePublicImportProvenance(program, sourceFile.fileName, statement.moduleSpecifier.text, apiName)?.sourceKey === canonicalProvenance.sourceKey);
  }

  function isFlattenDecoratorExpression(expression) {
    const targetExpression = ts.isCallExpression(expression) ? expression.expression : expression;
    return isCanonicalFlattenApiReference(targetExpression, FLATTEN_CLASS_DECORATOR_NAME);
  }

  function isFlattenMixinFactoryDecoratorExpression(expression) {
    const targetExpression = ts.isCallExpression(expression) ? expression.expression : expression;
    return isCanonicalFlattenApiReference(targetExpression, FLATTEN_MIXIN_FACTORY_DECORATOR_NAME);
  }

  function hasFlattenDecorator(node) {
    return getDecorators(node).some((decorator) => isFlattenDecoratorExpression(decorator.expression));
  }

  function hasFlattenMixinFactoryDecorator(node) {
    return getDecorators(node).some((decorator) => isFlattenMixinFactoryDecoratorExpression(decorator.expression));
  }

  function isTopLevelClassDeclaration(node) {
    const sourceFile = typeof node.getSourceFile === "function" ? node.getSourceFile() : undefined;
    return sourceFile !== undefined && sourceFile.statements.includes(node);
  }

  function isStaticMember(member) {
    return member.modifiers !== undefined && member.modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.StaticKeyword);
  }

  function hasOverrideModifier(member) {
    return member.modifiers !== undefined && member.modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.OverrideKeyword);
  }

  /**
   * @param {TS.ClassElement} member
   * @returns {member is TS.PropertyDeclaration}
   */
  function isSupportedInstanceProperty(member) {
    return ts.isPropertyDeclaration(member) && !isStaticMember(member) && !hasDeclareModifier(member);
  }

  function isInstancePropertyDeclaration(member) {
    return ts.isPropertyDeclaration(member) && !isStaticMember(member);
  }

  function isSupportedStaticMember(member) {
    return (ts.isPropertyDeclaration(member) || ts.isMethodDeclaration(member)) && isStaticMember(member);
  }

  function isSupportedInstanceMethod(member) {
    return ts.isMethodDeclaration(member) && !isStaticMember(member);
  }

  function containsSuperReference(node) {
    let found = false;
    function visit(current) {
      if (found) {
        return;
      }
      if (current.kind === ts.SyntaxKind.SuperKeyword) {
        found = true;
        return;
      }
      ts.forEachChild(current, visit);
    }
    visit(node);
    return found;
  }

  function containsThisReference(node) {
    let found = false;
    function visit(current) {
      if (found) {
        return;
      }
      if (current.kind === ts.SyntaxKind.ThisKeyword) {
        found = true;
        return;
      }
      ts.forEachChild(current, visit);
    }
    visit(node);
    return found;
  }

  function getClassSymbol(node) {
    if (node.name === undefined) {
      return undefined;
    }
    return getImmediateResolvedSymbol(node.name);
  }

  function getBaseExpression(node) {
    const extendsClause = node.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword);
    return extendsClause?.types[0]?.expression;
  }

  function getBaseClassDeclaration(node) {
    const baseExpression = getBaseExpression(node);
    if (baseExpression === undefined) {
      return undefined;
    }
    const symbol = resolveValueSymbol(baseExpression);
    return symbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
  }

  return {
    program, getMathOperation, ts, checker, target, classInfoBySymbol, classSurfaceBySymbol,
    classFieldNamesBySymbol, classFieldMembersBySymbol, mixinFactoryInfoByMethod, validMixinLayerClassNodes,
    flattenMixinFactoryMethodByMemberAccess, flattenSuperMembersByClassNode, NO_FLATTEN_MIXIN_FACTORY_METHOD,
    FLATTEN_CLASS_MODULE_SPECIFIER, FLATTEN_CREATE_API_NAME, FLATTEN_EMPTY_OBJECT_NAME,
    FLATTEN_CREATE_METHOD_NAME, FLATTEN_INIT_METHOD_NAME, FLATTEN_ASSERT_RUNTIME_HELPER_NAME,
    FLATTEN_INSTANCEOF_RUNTIME_HELPER_NAME, FLATTEN_IS_A_PROPERTY_NAME, FLATTEN_CTOR_PROPERTY_NAME,
    FLATTEN_INIT_DISPATCH_PROPERTY_NAME, FLATTEN_DEFAULT_VALUE_INIT_PROPERTY_NAME,
    FLATTEN_OWN_DEFAULT_VALUE_INIT_PROPERTY_NAME, FLATTEN_INHERITED_DEFAULT_VALUE_INIT_PREFIX, fileMatcher,
    getDecorators, cloneNode, cloneNodePreservingOriginal, markFlattenSyntheticLocal, cloneNodeArray,
    throwFlattenClassError, getModifiersWithoutDecorators, isInlineDecoratorExpression,
    getModifiersPreservingInlineDecorators, getOrdinaryMemberDecorators,
    getModifiersPreservingOrdinaryDecorators, getDeclarePropertyModifiersPreservingOrdinaryDecorators,
    getMemberNameText, getStaticPropertyNameText, hasDeclareModifier, hasRuntimeTopLevelBindingNamed,
    unwrapExpression, expressionContainsIdentifier, getImmediateResolvedSymbol, resolveValueSymbol,
    isCanonicalFlattenCreateSymbol, isCanonicalFlattenApiReference, isFlattenDecoratorExpression,
    isFlattenMixinFactoryDecoratorExpression, hasFlattenDecorator, hasFlattenMixinFactoryDecorator,
    isTopLevelClassDeclaration, isStaticMember, hasOverrideModifier, isSupportedInstanceProperty,
    isInstancePropertyDeclaration, isSupportedStaticMember, isSupportedInstanceMethod,
    containsSuperReference, containsThisReference, getClassSymbol, getBaseExpression,
  };
}

module.exports = createSymbols;
