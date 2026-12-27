"use strict";

const { getMathOperation } = require("@clock-p/platform-math/transform");
const path = require("node:path");
const {
  getSourceDefinitionKey,
  registerTsCompilerModule: registerSourceIdentityTsCompilerModule,
  resolveSourceDefinitionFromSymbol,
} = require("./source-identity.js");
const {
  registerTsCompilerModule: registerPublicAccessTsCompilerModule,
  resolvePublicImportProvenance,
} = require("./public-access.js");
const { runtimeRoot } = require("./runtime-source.js");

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

function createFlattenClassTransform(program, config, extras) {
  const ts = extras !== undefined && extras.ts !== undefined ? extras.ts : require("typescript");
  registerSourceIdentityTsCompilerModule(ts);
  registerPublicAccessTsCompilerModule(ts);
  const checker = program !== undefined && typeof program.getTypeChecker === "function" ? program.getTypeChecker() : undefined;
  const target = config !== undefined && typeof config.target === "string" ? config.target : "roblox";
  const matchesProject = createFileMatcher(config ?? {});
  const classInfoBySymbol = new Map();
  const classSurfaceBySymbol = new Map();
  const classFieldNamesBySymbol = new Map();
  const classFieldMembersBySymbol = new Map();
  const mixinFactoryInfoByMethod = new Map();
  const validMixinLayerClassNodes = new Set();
  const flattenMixinFactoryMethodByMemberAccess = new WeakMap();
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
  let flattenApiSymbols;
  let flattenMixinFactoryMethodNameIndex;
  let context;
  let needsFlattenAssertHelper = false;
  let needsFlattenInstanceofHelper = false;
  let needsFlattenEmptyObjectImport = false;

  function getDecorators(node) {
    if (typeof ts.canHaveDecorators === "function" && typeof ts.getDecorators === "function" && ts.canHaveDecorators(node)) {
      return ts.getDecorators(node) ?? [];
    }
    return node.decorators ?? [];
  }

  function cloneNode(node) {
    return ts.factory.cloneNode(node);
  }

  function cloneNodePreservingOriginal(node) {
    return ts.setOriginalNode(ts.factory.cloneNode(node), node);
  }

  function markFlattenSyntheticLocal(node) {
    node.__bloxwebFlattenSyntheticLocal = true;
    return node;
  }

  function markFlattenSyntheticLocalReferences(node, localName) {
    function visit(current) {
      if (ts.isIdentifier(current) && current.text === localName) {
        return markFlattenSyntheticLocal(current);
      }
      return ts.visitEachChild(current, visit, context);
    }
    return ts.visitNode(node, visit);
  }

  function cloneNodeArray(nodes) {
    return nodes === undefined ? undefined : nodes.map((node) => cloneNode(node));
  }

  function renameResolvedIdentifierReferences(node, fromSymbol, nextName) {
    function visitor(current) {
      if (ts.isIdentifier(current) && fromSymbol !== undefined) {
        const currentSymbol = getImmediateResolvedSymbol(current);
        if (currentSymbol !== undefined && currentSymbol === fromSymbol) {
          return ts.factory.createIdentifier(nextName);
        }
      }
      return ts.visitEachChild(current, visitor, context);
    }
    return ts.visitNode(node, visitor);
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

  function sanitizeNonFlattenClassMembers(members) {
    const nextMembers = [];
    for (const member of members) {
      if (ts.isMethodDeclaration(member) && hasFlattenMixinFactoryDecorator(member)) {
        getFlattenMixinFactoryInfo(member);
        nextMembers.push(sanitizeMethodDeclaration(member));
        continue;
      }
      nextMembers.push(ts.visitEachChild(member, visitNode, context));
    }
    return nextMembers;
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

  function getFlattenMixinFactoryMethodNameIndex() {
    if (flattenMixinFactoryMethodNameIndex !== undefined) {
      return flattenMixinFactoryMethodNameIndex;
    }
    if (program === undefined || typeof program.getSourceFiles !== "function") {
      return undefined;
    }

    const names = new Set();
    let hasUnknownName = false;
    for (const sourceFile of program.getSourceFiles()) {
      if (sourceFile.isDeclarationFile || !sourceFile.text.includes("@")) {
        continue;
      }
      function visit(node) {
        if (ts.isMethodDeclaration(node) && getDecorators(node).length > 0 && hasFlattenMixinFactoryDecorator(node)) {
          const methodName = node.name !== undefined ? getStaticPropertyNameText(node.name) : undefined;
          if (methodName === undefined) {
            hasUnknownName = true;
          } else {
            names.add(methodName);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(sourceFile);
    }
    flattenMixinFactoryMethodNameIndex = { names, hasUnknownName };
    return flattenMixinFactoryMethodNameIndex;
  }

  function mayReferenceFlattenMixinFactoryMethod(memberName) {
    const index = getFlattenMixinFactoryMethodNameIndex();
    if (index === undefined || index.hasUnknownName) {
      return true;
    }
    return memberName === undefined ? index.names.size > 0 : index.names.has(memberName);
  }

  function cacheFlattenMixinFactoryMemberAccessResult(expression, method) {
    flattenMixinFactoryMethodByMemberAccess.set(expression, method ?? NO_FLATTEN_MIXIN_FACTORY_METHOD);
    return method;
  }

  function getPropertyTypeNode(member) {
    if (member.type !== undefined) {
      return cloneNode(member.type);
    }
    if (checker === undefined) {
      return ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword);
    }
    const inferredType = checker.getTypeAtLocation(member);
    if (inferredType === undefined) {
      return ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword);
    }
    return checker.typeToTypeNode(inferredType, undefined, ts.NodeBuilderFlags.NoTruncation) ?? ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword);
  }

  function isFlattenPrimitiveLikeType(type) {
    if (type === undefined) {
      return false;
    }
    if ((type.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null)) !== 0) {
      return true;
    }
    if (type.isUnion?.()) {
      return type.types.every((member) => isFlattenPrimitiveLikeType(member));
    }
    return false;
  }

  function getInheritedPropertyTypeNode(member) {
    if (checker === undefined) {
      return ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword);
    }
    const inheritedType = checker.getTypeAtLocation(member);
    if (!isFlattenPrimitiveLikeType(inheritedType)) {
      return ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword);
    }
    return checker.typeToTypeNode(inheritedType, undefined, ts.NodeBuilderFlags.NoTruncation) ?? ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword);
  }

  function isSimpleValueInitializer(node) {
    if (node === undefined) {
      return false;
    }
    if (ts.isStringLiteral(node) || ts.isNumericLiteral(node)) {
      return true;
    }
    if (ts.isIdentifier(node) && node.text === "undefined") {
      return true;
    }
    switch (node.kind) {
      case ts.SyntaxKind.TrueKeyword:
      case ts.SyntaxKind.FalseKeyword:
      case ts.SyntaxKind.UndefinedKeyword:
        return true;
      default:
        break;
    }
    if (ts.isNoSubstitutionTemplateLiteral(node)) {
      return true;
    }
    if (ts.isPrefixUnaryExpression(node)
      && (node.operator === ts.SyntaxKind.PlusToken || node.operator === ts.SyntaxKind.MinusToken)
      && ts.isNumericLiteral(node.operand)) {
      return true;
    }
    return false;
  }

  function isSupportedNonValueInitializer(node) {
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.every((element) => ts.isExpression(element) && !ts.isSpreadElement(element) && isSupportedCtorInitializer(element));
    }
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.every((property) => {
        if (!ts.isPropertyAssignment(property) || property.name === undefined) {
          return false;
        }
        if (getMemberNameText(property.name) === undefined) {
          return false;
        }
        return isSupportedCtorInitializer(property.initializer);
      });
    }
    return false;
  }

  function isSupportedStaticMemberReadInitializer(node) {
    return ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && ts.isIdentifier(node.name);
  }

  function isRuntimeValueIdentifierInitializer(node) {
    return ts.isIdentifier(node) && node.text !== "undefined";
  }

  function getMatchingStaticRuntimeValueMirrorName(member, classNode) {
    if (!ts.isPropertyDeclaration(member) || member.name === undefined || member.initializer === undefined || !isRuntimeValueIdentifierInitializer(member.initializer)) {
      return undefined;
    }
    const memberName = getMemberNameText(member.name);
    if (memberName === undefined) {
      return undefined;
    }
    const initializerSymbol = getImmediateResolvedSymbol(member.initializer);
    for (const candidate of classNode.members) {
      if (!ts.isPropertyDeclaration(candidate) || !isStaticMember(candidate) || candidate.name === undefined || candidate.initializer === undefined) {
        continue;
      }
      if (getMemberNameText(candidate.name) !== memberName || !isRuntimeValueIdentifierInitializer(candidate.initializer)) {
        continue;
      }
      const candidateSymbol = getImmediateResolvedSymbol(candidate.initializer);
      if ((initializerSymbol !== undefined && candidateSymbol !== undefined && initializerSymbol === candidateSymbol) || member.initializer.text === candidate.initializer.text) {
        return memberName;
      }
    }
    return undefined;
  }

  function isSupportedRobloxScalarValueInitializer(node) {
    const operation = getMathOperation(ts, checker, node);
    if (operation?.api && !operation.api.handle) {
      return operation.kind === "constant" || (operation.key === "create"
        && node.arguments.every((argument) => isSupportedCtorInitializer(argument)));
    }
    if (ts.isNewExpression(node) && isSupportedConstructorExpression(node.expression)) {
      const ctorName = getConstructorExpressionText(node.expression);
      if (ctorName !== "Vector3" && ctorName !== "CFrame" && ctorName !== "Color3") {
        return false;
      }
      return (node.arguments ?? []).every((argument) => isSupportedCtorInitializer(argument));
    }
    if (!ts.isPropertyAccessExpression(node)) {
      return false;
    }
    return ts.isIdentifier(node.expression) && node.expression.text === "CFrame" && ts.isIdentifier(node.name) && node.name.text === "identity";
  }

  function isSupportedConstructorExpression(node) {
    if (ts.isIdentifier(node)) {
      return true;
    }
    if (ts.isPropertyAccessExpression(node)) {
      return isSupportedConstructorExpression(node.expression) && ts.isIdentifier(node.name);
    }
    return false;
  }

  function getConstructorExpressionText(node) {
    if (ts.isIdentifier(node)) {
      return node.text;
    }
    if (ts.isPropertyAccessExpression(node)) {
      const left = getConstructorExpressionText(node.expression);
      return left === undefined ? undefined : `${left}.${node.name.text}`;
    }
    return undefined;
  }

  function isSupportedNewExpressionInitializer(node) {
    if (!ts.isNewExpression(node) || !isSupportedConstructorExpression(node.expression)) {
      return false;
    }
    return (node.arguments ?? []).every((argument) => isSupportedCtorInitializer(argument));
  }

  function isSupportedCtorInitializer(node) {
    return isSimpleValueInitializer(node) || isSupportedRobloxScalarValueInitializer(node) || isSupportedNonValueInitializer(node) || isSupportedStaticMemberReadInitializer(node) || isSupportedNewExpressionInitializer(node);
  }

  function classifyInstanceInitializer(node) {
    if (node === undefined || isSimpleValueInitializer(node) || isSupportedRobloxScalarValueInitializer(node)) {
      return "value";
    }
    if (isSupportedNonValueInitializer(node) || isSupportedStaticMemberReadInitializer(node) || isSupportedNewExpressionInitializer(node)) {
      return "ctor";
    }
    return "unsupported";
  }

  function classifyInstanceFieldInitializer(member, classNode) {
    const kind = classifyInstanceInitializer(member.initializer);
    if (kind !== "unsupported") {
      return kind;
    }
    if (getMatchingStaticRuntimeValueMirrorName(member, classNode) !== undefined) {
      return "ctor";
    }
    return "ctor";
  }

  function createPropertySignatureNameFromText(memberName) {
    if (ts.isIdentifierText(memberName, ts.ScriptTarget.Latest)) {
      return ts.factory.createIdentifier(memberName);
    }
    return ts.factory.createStringLiteral(memberName);
  }

  function createRobloxPropertyAccessFromText(targetExpression, memberName) {
    const castExpression = ts.factory.createAsExpression(
      ts.factory.createAsExpression(cloneNode(targetExpression), ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)),
      ts.factory.createTypeLiteralNode([
        ts.factory.createPropertySignature(undefined, createPropertySignatureNameFromText(memberName), undefined, ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)),
      ]),
    );
    return createPropertyNameAccessFromText(castExpression, memberName);
  }

  function createRobloxPropertyAccessFromNode(targetExpression, name) {
    return createRobloxPropertyAccessFromText(targetExpression, getMemberNameText(name));
  }

  function createRobloxStaticMethodAccess(classExpression, memberName, optional) {
    const functionType = ts.factory.createFunctionTypeNode(
      undefined,
      [
        ts.factory.createParameterDeclaration(
          undefined,
          undefined,
          ts.factory.createIdentifier("self"),
          undefined,
          ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword),
          undefined,
        ),
      ],
      ts.factory.createKeywordTypeNode(ts.SyntaxKind.VoidKeyword),
    );
    const castExpression = ts.factory.createAsExpression(
      ts.factory.createAsExpression(cloneNode(classExpression), ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)),
      ts.factory.createTypeLiteralNode([
        ts.factory.createPropertySignature(
          undefined,
          createPropertySignatureNameFromText(memberName),
          optional ? ts.factory.createToken(ts.SyntaxKind.QuestionToken) : undefined,
          optional ? ts.factory.createUnionTypeNode([functionType, ts.factory.createKeywordTypeNode(ts.SyntaxKind.UndefinedKeyword)]) : functionType,
        ),
      ]),
    );
    return createPropertyNameAccessFromText(castExpression, memberName);
  }

  function createRobloxFunctionPropertyAccess(classExpression, memberName, parameters) {
    const functionType = ts.factory.createFunctionTypeNode(
      undefined,
      parameters,
      ts.factory.createKeywordTypeNode(ts.SyntaxKind.VoidKeyword),
    );
    const castExpression = ts.factory.createAsExpression(
      ts.factory.createAsExpression(cloneNode(classExpression), ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)),
      ts.factory.createTypeLiteralNode([
        ts.factory.createPropertySignature(
          undefined,
          createPropertySignatureNameFromText(memberName),
          undefined,
          functionType,
        ),
      ]),
    );
    return createPropertyNameAccessFromText(castExpression, memberName);
  }

  function createPropertyNameAccessFromNode(targetExpression, name) {
    if (ts.isIdentifier(name)) {
      return ts.factory.createPropertyAccessExpression(targetExpression, cloneNodePreservingOriginal(name));
    }
    if (ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
      return ts.factory.createElementAccessExpression(targetExpression, cloneNodePreservingOriginal(name));
    }
    throwFlattenClassError(name, "FlattenClass does not support computed property names.");
  }

  function createPropertyNameAccessFromText(targetExpression, memberName) {
    if (ts.isIdentifierText(memberName, ts.ScriptTarget.Latest)) {
      return ts.factory.createPropertyAccessExpression(targetExpression, ts.factory.createIdentifier(memberName));
    }
    return ts.factory.createElementAccessExpression(targetExpression, ts.factory.createStringLiteral(memberName));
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
      return declaration.parent.parent.parent.moduleSpecifier;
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

  function isValidMixinLayerClassNode(node) {
    if (validMixinLayerClassNodes.has(node)) {
      return true;
    }
    const originalNode = typeof ts.getOriginalNode === "function" ? ts.getOriginalNode(node) : node.original;
    return originalNode !== undefined && validMixinLayerClassNodes.has(originalNode);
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

  function isNestedSuperBoundary(node) {
    return ts.isFunctionLike(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node);
  }

  function validateFlattenSuperMember(member) {
    if (!containsSuperReference(member)) {
      return undefined;
    }
    if (!ts.isMethodDeclaration(member)) {
      throwFlattenClassError(member, "FlattenClass instance super only supports non-static override methods.");
    }
    if (isStaticMember(member)) {
      throwFlattenClassError(member, "FlattenClass instance super does not support static methods, static Create, or static Init.");
    }
    if (!hasOverrideModifier(member)) {
      throwFlattenClassError(member, "FlattenClass instance super requires an explicit override modifier.");
    }
    const memberName = member.name !== undefined ? getMemberNameText(member.name) : undefined;
    if (memberName === undefined) {
      throwFlattenClassError(member, "FlattenClass instance super requires a direct non-computed method name.");
    }
    if (member.body === undefined) {
      throwFlattenClassError(member, "FlattenClass instance super requires a method body.");
    }

    function visit(current, insideMethodBody, crossedNestedBoundary) {
      const nextInsideMethodBody = insideMethodBody || current === member.body;
      const nextCrossedNestedBoundary = crossedNestedBoundary
        || (nextInsideMethodBody && current !== member.body && isNestedSuperBoundary(current));
      if (current.kind === ts.SyntaxKind.SuperKeyword) {
        if (!nextInsideMethodBody) {
          throwFlattenClassError(current, "FlattenClass instance super calls must appear in the current override method body.");
        }
        if (nextCrossedNestedBoundary) {
          throwFlattenClassError(current, "FlattenClass instance super does not support nested function or class boundaries.");
        }
        const access = current.parent;
        const call = access?.parent;
        if (
          access === undefined
          || !ts.isPropertyAccessExpression(access)
          || access.expression !== current
          || access.questionDotToken !== undefined
          || call === undefined
          || !ts.isCallExpression(call)
          || call.expression !== access
          || call.questionDotToken !== undefined
        ) {
          throwFlattenClassError(current, "FlattenClass instance super only supports direct dot calls: super.sameMethod(...).");
        }
        if (access.name.text !== memberName) {
          throwFlattenClassError(access.name, "FlattenClass instance super must call the current override method: '" + memberName + "'.");
        }
        return;
      }
      ts.forEachChild(current, (child) => visit(child, nextInsideMethodBody, nextCrossedNestedBoundary));
    }

    visit(member, false, false);
    return memberName;
  }

  function getValidatedFlattenSuperMembers(node) {
    const cached = flattenSuperMembersByClassNode.get(node);
    if (cached !== undefined) {
      return cached;
    }
    const superMembers = [];
    for (const member of node.members) {
      const memberName = validateFlattenSuperMember(member);
      if (memberName !== undefined) {
        superMembers.push({ member, memberName });
      }
    }
    flattenSuperMembersByClassNode.set(node, superMembers);
    return superMembers;
  }

  function validateFlattenSuperTargets(node, info) {
    const superMembers = getValidatedFlattenSuperMembers(node);
    if (superMembers.length === 0) {
      return;
    }
    const baseInfo = info.baseInfo !== undefined && info.baseInfo.decorated ? info.baseInfo : undefined;
    if (baseInfo === undefined) {
      throwFlattenClassError(superMembers[0].member, "FlattenClass instance super requires an effective FlattenClass parent.");
    }
    const parentMethodNames = getClassSurface(baseInfo).instanceMethodNames;
    for (const { member, memberName } of superMembers) {
      if (!parentMethodNames.has(memberName)) {
        throwFlattenClassError(
          member.name ?? member,
          "FlattenClass instance super target must exist on the effective parent instance method surface: '" + memberName + "'.",
        );
      }
    }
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

  function validateDecoratedClassExpression(node) {
    if (hasFlattenDecorator(node)) {
      throwFlattenClassError(node, "FlattenClass does not support class expressions.");
    }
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

  function isNodeInside(node, ancestor) {
    for (let current = node; current !== undefined; current = current.parent) {
      if (current === ancestor) {
        return true;
      }
    }
    return false;
  }

  function isIdentifierDeclarationName(node) {
    const parent = node.parent;
    if (parent === undefined) {
      return false;
    }
    if ((ts.isClassDeclaration(parent) || ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isEnumDeclaration(parent)) && parent.name === node) {
      return true;
    }
    if (ts.isBindingElement(parent) && parent.name === node) {
      return true;
    }
    if ((ts.isImportSpecifier(parent) || ts.isNamespaceImport(parent) || ts.isImportClause(parent)) && parent.name === node) {
      return true;
    }
    return false;
  }

  function isIdentifierPropertyNameOnly(node) {
    const parent = node.parent;
    if (parent === undefined) {
      return false;
    }
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
      return true;
    }
    if (ts.isPropertyAssignment(parent) && parent.name === node) {
      return true;
    }
    if (ts.isMethodDeclaration(parent) && parent.name === node) {
      return true;
    }
    if (ts.isPropertyDeclaration(parent) && parent.name === node) {
      return true;
    }
    return false;
  }

  function isIdentifierInTypeOnlyPosition(node, boundary) {
    for (let current = node.parent; current !== undefined && current !== boundary; current = current.parent) {
      if (typeof ts.isTypeNode === "function" && ts.isTypeNode(current)) {
        return true;
      }
    }
    return false;
  }

  function findDisallowedMixinBaseOrSelfReference(node, method, mixinClass, options = {}) {
    const baseParameter = method.parameters[0];
    const baseSymbol = ts.isIdentifier(baseParameter.name) ? getImmediateResolvedSymbol(baseParameter.name) : undefined;
    const mixinClassSymbol = mixinClass.name !== undefined ? getImmediateResolvedSymbol(mixinClass.name) : undefined;
    const allowBaseReference = options.allowBaseReference === true;
    const allowMixinClassReference = options.allowMixinClassReference === true;
    let found;
    function visit(current) {
      if (found !== undefined) {
        return;
      }
      if (ts.isIdentifier(current) && !isIdentifierInTypeOnlyPosition(current, node) && !isIdentifierDeclarationName(current) && !isIdentifierPropertyNameOnly(current)) {
        const symbol = getImmediateResolvedSymbol(current);
        if (symbol !== undefined && ((!allowBaseReference && symbol === baseSymbol) || (!allowMixinClassReference && symbol === mixinClassSymbol))) {
          found = current;
          return;
        }
      }
      ts.forEachChild(current, visit);
    }
    visit(node);
    return found;
  }

  function isAssignmentOperatorKind(kind) {
    return kind === ts.SyntaxKind.EqualsToken
      || kind === ts.SyntaxKind.PlusEqualsToken
      || kind === ts.SyntaxKind.MinusEqualsToken
      || kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken
      || kind === ts.SyntaxKind.AsteriskEqualsToken
      || kind === ts.SyntaxKind.SlashEqualsToken
      || kind === ts.SyntaxKind.PercentEqualsToken
      || kind === ts.SyntaxKind.LessThanLessThanEqualsToken
      || kind === ts.SyntaxKind.GreaterThanGreaterThanEqualsToken
      || kind === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken
      || kind === ts.SyntaxKind.AmpersandEqualsToken
      || kind === ts.SyntaxKind.BarEqualsToken
      || kind === ts.SyntaxKind.CaretEqualsToken
      || kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken
      || kind === ts.SyntaxKind.BarBarEqualsToken
      || kind === ts.SyntaxKind.QuestionQuestionEqualsToken;
  }

  function findIdentifierWriteTarget(node, symbol) {
    let found;
    function visitTarget(current) {
      if (found !== undefined) {
        return;
      }
      const unwrapped = unwrapExpression(current);
      if (ts.isIdentifier(unwrapped)) {
        if (getImmediateResolvedSymbol(unwrapped) === symbol) {
          found = unwrapped;
        }
        return;
      }
      if (ts.isPropertyAccessExpression(unwrapped) || ts.isElementAccessExpression(unwrapped)) {
        return;
      }
      ts.forEachChild(unwrapped, visitTarget);
    }
    visitTarget(node);
    return found;
  }

  function findDisallowedMixinLayerRebind(node, mixinClass) {
    const mixinClassSymbol = mixinClass.name !== undefined ? getImmediateResolvedSymbol(mixinClass.name) : undefined;
    if (mixinClassSymbol === undefined) {
      return undefined;
    }
    let found;
    function visit(current) {
      if (found !== undefined) {
        return;
      }
      if (ts.isBinaryExpression(current) && isAssignmentOperatorKind(current.operatorToken.kind)) {
        found = findIdentifierWriteTarget(current.left, mixinClassSymbol);
        if (found !== undefined) {
          return;
        }
      }
      if ((ts.isPrefixUnaryExpression(current) || ts.isPostfixUnaryExpression(current))
        && (current.operator === ts.SyntaxKind.PlusPlusToken || current.operator === ts.SyntaxKind.MinusMinusToken)) {
        found = findIdentifierWriteTarget(current.operand, mixinClassSymbol);
        if (found !== undefined) {
          return;
        }
      }
      ts.forEachChild(current, visit);
    }
    visit(node);
    return found;
  }

  function validateFlattenMixinFactoryLocalDeclaration(statement) {
    if (ts.isFunctionDeclaration(statement)) {
      if (statement.name === undefined) {
        throwFlattenClassError(statement, "FlattenMixinFactory mixin method local function declarations must be named.");
      }
      return;
    }
    if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) {
      throwFlattenClassError(statement, "FlattenMixinFactory mixin method local declarations only support const variables and function declarations before the mixin layer class.");
    }
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) {
        throwFlattenClassError(declaration.name, "FlattenMixinFactory mixin method local const declarations must use direct identifiers.");
      }
    }
  }

  function validateMixinLayerClassMember(member, method, mixinClass) {
    if (ts.isConstructorDeclaration(member)) {
      throwFlattenClassError(member, "mixin layer class does not support constructors.");
    }
    if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member) || (ts.isAutoAccessorPropertyDeclaration !== undefined && ts.isAutoAccessorPropertyDeclaration(member))) {
      throwFlattenClassError(member, "mixin layer class does not support accessors.");
    }
    if (ts.isClassStaticBlockDeclaration?.(member)) {
      throwFlattenClassError(member, "mixin layer class does not support static blocks.");
    }
    if ((ts.isPropertyDeclaration(member) || ts.isMethodDeclaration(member)) && member.name !== undefined) {
      if (ts.isPrivateIdentifier(member.name)) {
        throwFlattenClassError(member.name, "mixin layer class does not support private identifiers.");
      }
      const memberName = getMemberNameText(member.name);
      if (memberName === undefined) {
        throwFlattenClassError(member.name, "mixin layer class does not support computed member names.");
      }
      if (memberName === FLATTEN_IS_A_PROPERTY_NAME || memberName === FLATTEN_CTOR_PROPERTY_NAME || memberName === FLATTEN_INIT_DISPATCH_PROPERTY_NAME || memberName === FLATTEN_DEFAULT_VALUE_INIT_PROPERTY_NAME || memberName === FLATTEN_OWN_DEFAULT_VALUE_INIT_PROPERTY_NAME || memberName.startsWith(FLATTEN_INHERITED_DEFAULT_VALUE_INIT_PREFIX)) {
        throwFlattenClassError(member.name, "mixin layer class reserves internal member names __flatten_is_a, __flatten_ctor, __flatten_init_dispatch, __flatten_init_default_value, and __flatten_init_own_default_value, plus the __flatten_init_inherited_default_value_ prefix.");
      }
      if (isStaticMember(member) && (memberName === FLATTEN_CREATE_METHOD_NAME || memberName === FLATTEN_INIT_METHOD_NAME)) {
        throwFlattenClassError(member.name, "mixin layer class does not support static Create or static Init.");
      }
    }
    const memberDecorators = getDecorators(member);
    if (memberDecorators.length > 0 && (!ts.isPropertyDeclaration(member) || isStaticMember(member))) {
      throwFlattenClassError(memberDecorators[0], "mixin layer class only supports ordinary decorators on instance fields.");
    }
    if (ts.isMethodDeclaration(member)) {
      for (const parameter of member.parameters) {
        const parameterDecorators = getDecorators(parameter);
        if (parameterDecorators.length > 0) {
          throwFlattenClassError(parameterDecorators[0], "FlattenClass does not support parameter decorators.");
        }
      }
    }
    if (containsSuperReference(member)) {
      throwFlattenClassError(member, "mixin layer class does not support super references.");
    }
    if (isSupportedInstanceProperty(member) && member.initializer !== undefined && containsThisReference(member.initializer)) {
      throwFlattenClassError(member.initializer, "mixin layer class does not support 'this' in instance field initializers.");
    }
    if (ts.isPropertyDeclaration(member) || ts.isMethodDeclaration(member)) {
      const allowStaticRuntimeInitializerReference = ts.isPropertyDeclaration(member) && isStaticMember(member) && member.initializer !== undefined;
      const disallowedReference = findDisallowedMixinBaseOrSelfReference(member, method, mixinClass, {
        allowBaseReference: allowStaticRuntimeInitializerReference,
        allowMixinClassReference: allowStaticRuntimeInitializerReference,
      });
      if (disallowedReference !== undefined) {
        throwFlattenClassError(disallowedReference, "mixin layer class members must not reference the mixin method base parameter or their own runtime class value.");
      }
    }
  }

  function getFlattenMixinFactoryMethodFromExpression(expression) {
    const current = unwrapExpression(expression);
    if (!ts.isPropertyAccessExpression(current) || checker === undefined) {
      return undefined;
    }
    const symbol = checker.getSymbolAtLocation(current.name);
    const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    if (declaration === undefined || !ts.isMethodDeclaration(declaration) || !hasFlattenMixinFactoryDecorator(declaration)) {
      return undefined;
    }
    return declaration;
  }

  function getFlattenMixinFactoryApplicationMethodFromExpression(expression) {
    const current = unwrapExpression(expression);
    if (!ts.isPropertyAccessExpression(current)) {
      return undefined;
    }
    const ownerSymbol = resolveValueSymbol(current.expression);
    const ownerClass = ownerSymbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    if (ownerClass === undefined) {
      throwFlattenClassError(current.expression, "FlattenMixinFactory calls in FlattenClass extends must use a statically resolvable class owner or const class alias.");
    }
    return getFlattenMixinFactoryMethodFromOwnerProperty(ownerClass, current.expression, current.name.text);
  }

  function getFlattenMixinFactoryMethodFromClassMember(classDeclaration, memberName) {
    if (memberName === undefined) {
      return undefined;
    }
    return classDeclaration.members.find((member) => ts.isMethodDeclaration(member)
      && isStaticMember(member)
      && member.name !== undefined
      && getMemberNameText(member.name) === memberName
      && hasFlattenMixinFactoryDecorator(member));
  }

  function getAnyFlattenMixinFactoryMethodFromClass(classDeclaration) {
    return classDeclaration.members.find((member) => ts.isMethodDeclaration(member)
      && isStaticMember(member)
      && hasFlattenMixinFactoryDecorator(member));
  }

  function getFlattenMixinFactoryMethodFromOwnerTypeProperty(ownerExpression, memberName) {
    if (checker === undefined) {
      return undefined;
    }
    const ownerType = checker.getTypeAtLocation(ownerExpression);
    const propertySymbol = ownerType.getProperty(memberName);
    const propertyDeclaration = propertySymbol?.valueDeclaration ?? propertySymbol?.declarations?.[0];
    return propertyDeclaration !== undefined && ts.isMethodDeclaration(propertyDeclaration) && hasFlattenMixinFactoryDecorator(propertyDeclaration) ? propertyDeclaration : undefined;
  }

  function getAnyFlattenMixinFactoryMethodFromOwnerType(ownerExpression) {
    if (checker === undefined) {
      return undefined;
    }
    const ownerType = checker.getTypeAtLocation(ownerExpression);
    for (const property of ownerType.getProperties()) {
      const propertyDeclaration = property.valueDeclaration ?? property.declarations?.[0];
      if (propertyDeclaration !== undefined && ts.isMethodDeclaration(propertyDeclaration) && hasFlattenMixinFactoryDecorator(propertyDeclaration)) {
        return propertyDeclaration;
      }
    }
    return undefined;
  }

  function getFlattenMixinFactoryMethodFromOwnerProperty(ownerClass, ownerExpression, memberName) {
    if (!mayReferenceFlattenMixinFactoryMethod(memberName)) {
      return undefined;
    }
    if (ownerClass !== undefined) {
      const directMethod = getFlattenMixinFactoryMethodFromClassMember(ownerClass, memberName);
      if (directMethod !== undefined) {
        return directMethod;
      }
    }
    return getFlattenMixinFactoryMethodFromOwnerTypeProperty(ownerExpression, memberName);
  }

  function getAnyFlattenMixinFactoryMethodFromOwner(ownerClass, ownerExpression) {
    if (!mayReferenceFlattenMixinFactoryMethod(undefined)) {
      return undefined;
    }
    return (ownerClass !== undefined ? getAnyFlattenMixinFactoryMethodFromClass(ownerClass) : undefined) ?? getAnyFlattenMixinFactoryMethodFromOwnerType(ownerExpression);
  }

  function getFlattenMixinFactoryMethodFromAnyMemberAccess(expression) {
    const current = unwrapExpression(expression);
    if (checker === undefined) {
      return undefined;
    }
    const cached = flattenMixinFactoryMethodByMemberAccess.get(current);
    if (cached !== undefined) {
      return cached === NO_FLATTEN_MIXIN_FACTORY_METHOD ? undefined : cached;
    }
    let ownerExpression;
    let memberName;
    if (ts.isPropertyAccessExpression(current)) {
      ownerExpression = current.expression;
      memberName = current.name.text;
    } else if (ts.isElementAccessExpression(current) && current.argumentExpression !== undefined) {
      ownerExpression = current.expression;
      const argument = unwrapExpression(current.argumentExpression);
      memberName = ts.isStringLiteral(argument) || ts.isNumericLiteral(argument) ? argument.text : undefined;
    } else {
      return undefined;
    }
    if (!mayReferenceFlattenMixinFactoryMethod(memberName)) {
      return cacheFlattenMixinFactoryMemberAccessResult(current, undefined);
    }
    const ownerSymbol = resolveValueSymbol(ownerExpression);
    const ownerClass = ownerSymbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    if (memberName !== undefined) {
      const method = getFlattenMixinFactoryMethodFromOwnerProperty(ownerClass, ownerExpression, memberName);
      if (method !== undefined) {
        return cacheFlattenMixinFactoryMemberAccessResult(current, method);
      }
    } else if (ts.isElementAccessExpression(current)) {
      return cacheFlattenMixinFactoryMemberAccessResult(current, getAnyFlattenMixinFactoryMethodFromOwner(ownerClass, ownerExpression));
    }
    if (ts.isPropertyAccessExpression(current)) {
      return cacheFlattenMixinFactoryMemberAccessResult(current, getFlattenMixinFactoryMethodFromExpression(current));
    }
    const symbol = checker.getSymbolAtLocation(current.argumentExpression) ?? checker.getSymbolAtLocation(current);
    const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    return cacheFlattenMixinFactoryMemberAccessResult(
      current,
      declaration !== undefined && ts.isMethodDeclaration(declaration) && hasFlattenMixinFactoryDecorator(declaration) ? declaration : undefined,
    );
  }

  function getFlattenMixinFactoryMethodFromBindingElement(element) {
    if (!ts.isObjectBindingPattern(element.parent)) {
      return undefined;
    }
    const declaration = element.parent.parent;
    if (!ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) {
      return undefined;
    }
    if (element.dotDotDotToken !== undefined) {
      if (!mayReferenceFlattenMixinFactoryMethod(undefined)) {
        return undefined;
      }
      const ownerSymbol = resolveValueSymbol(declaration.initializer);
      const ownerClass = ownerSymbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
      return getAnyFlattenMixinFactoryMethodFromOwner(ownerClass, declaration.initializer);
    }
    const propertyName = element.propertyName ?? element.name;
    const propertyNameText = getStaticPropertyNameText(propertyName);
    if (!mayReferenceFlattenMixinFactoryMethod(propertyNameText)) {
      return undefined;
    }
    const ownerSymbol = resolveValueSymbol(declaration.initializer);
    const ownerClass = ownerSymbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    if (propertyNameText === undefined) {
      return getAnyFlattenMixinFactoryMethodFromOwner(ownerClass, declaration.initializer);
    }
    return getFlattenMixinFactoryMethodFromOwnerProperty(ownerClass, declaration.initializer, propertyNameText);
  }

  function getFlattenMixinFactoryMethodFromAssignmentProperty(property) {
    const parent = property.parent;
    if (parent === undefined || !ts.isObjectLiteralExpression(parent)) {
      return undefined;
    }
    const parentExpression = parent.parent;
    if (parentExpression === undefined) {
      return undefined;
    }
    const assignment = ts.isParenthesizedExpression(parentExpression) ? parentExpression.parent : parentExpression;
    if (!ts.isBinaryExpression(assignment) || unwrapExpression(assignment.left) !== parent || assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
      return undefined;
    }
    if (ts.isSpreadAssignment(property)) {
      if (!mayReferenceFlattenMixinFactoryMethod(undefined)) {
        return undefined;
      }
      const ownerSymbol = resolveValueSymbol(assignment.right);
      const ownerClass = ownerSymbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
      return getAnyFlattenMixinFactoryMethodFromOwner(ownerClass, assignment.right);
    }
    if (!ts.isShorthandPropertyAssignment(property) && !ts.isPropertyAssignment(property)) {
      return undefined;
    }
    const propertyName = property.name;
    const propertyNameText = getStaticPropertyNameText(propertyName);
    if (!mayReferenceFlattenMixinFactoryMethod(propertyNameText)) {
      return undefined;
    }
    const ownerSymbol = resolveValueSymbol(assignment.right);
    const ownerClass = ownerSymbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    if (propertyNameText === undefined) {
      return getAnyFlattenMixinFactoryMethodFromOwner(ownerClass, assignment.right);
    }
    return getFlattenMixinFactoryMethodFromOwnerProperty(ownerClass, assignment.right, propertyNameText);
  }

  function getFlattenMixinFactoryInfo(method) {
    const cached = mixinFactoryInfoByMethod.get(method);
    if (cached !== undefined) {
      return cached;
    }
    const ownerClass = method.parent;
    if (!ts.isClassDeclaration(ownerClass) || !isTopLevelClassDeclaration(ownerClass)) {
      throwFlattenClassError(method, "FlattenMixinFactory only supports mixin methods on top-level class declarations.");
    }
    const methodDecorators = getDecorators(method);
    const nonMixinFactoryDecorators = methodDecorators.filter((decorator) => !isFlattenMixinFactoryDecoratorExpression(decorator.expression));
    if (nonMixinFactoryDecorators.length > 0) {
      throwFlattenClassError(nonMixinFactoryDecorators[0], "FlattenMixinFactory does not support mixing with other method decorators.");
    }
    if (!isStaticMember(method)) {
      throwFlattenClassError(method, "FlattenMixinFactory only supports static mixin methods.");
    }
    if (method.parameters.length !== 1) {
      throwFlattenClassError(method, "FlattenMixinFactory mixin method must declare exactly one base parameter.");
    }
    const parameter = method.parameters[0];
    const parameterDecorators = getDecorators(parameter);
    if (parameterDecorators.length > 0) {
      throwFlattenClassError(parameterDecorators[0], "FlattenClass does not support parameter decorators.");
    }
    if (!ts.isIdentifier(parameter.name)) {
      throwFlattenClassError(parameter.name, "FlattenMixinFactory mixin method base parameter must be a direct identifier.");
    }
    if (method.body === undefined) {
      throwFlattenClassError(method, "FlattenMixinFactory mixin method must have a method body.");
    }
    const statements = method.body.statements;
    if (statements.length < 2) {
      throwFlattenClassError(method.body, "FlattenMixinFactory mixin method body must contain local declarations, one local @FlattenClass layer class declaration, and one return statement.");
    }
    const classIndex = statements.findIndex((statement) => ts.isClassDeclaration(statement) && hasFlattenDecorator(statement));
    if (classIndex < 0) {
      throwFlattenClassError(method.body, "FlattenMixinFactory mixin method must declare exactly one named local @FlattenClass layer class.");
    }
    const classStatement = statements[classIndex];
    const returnStatement = statements[statements.length - 1];
    for (let index = 0; index < classIndex; index++) {
      const statement = statements[index];
      validateFlattenMixinFactoryLocalDeclaration(statement);
    }
    for (let index = classIndex + 1; index < statements.length - 1; index++) {
      const statement = statements[index];
      if (!ts.isExpressionStatement(statement)) {
        throwFlattenClassError(statement, "FlattenMixinFactory mixin method only supports expression statements after its mixin layer class declaration.");
      }
      const disallowedRebind = findDisallowedMixinLayerRebind(statement, classStatement);
      if (disallowedRebind !== undefined) {
        throwFlattenClassError(disallowedRebind, "FlattenMixinFactory mixin method expression statements must not rebind the mixin layer class.");
      }
    }
    if (statements.some((statement, index) => index !== classIndex && ts.isClassDeclaration(statement) && hasFlattenDecorator(statement))) {
      throwFlattenClassError(method.body, "FlattenMixinFactory mixin method must declare exactly one named local @FlattenClass layer class.");
    }
    if (!ts.isClassDeclaration(classStatement) || classStatement.name === undefined || !hasFlattenDecorator(classStatement)) {
      throwFlattenClassError(classStatement, "FlattenMixinFactory mixin method must declare a named local @FlattenClass layer class.");
    }
    const returnedExpression = returnStatement.expression !== undefined ? unwrapExpression(returnStatement.expression) : undefined;
    if (!ts.isReturnStatement(returnStatement) || returnedExpression === undefined || !ts.isIdentifier(returnedExpression) || returnedExpression.text !== classStatement.name.text) {
      throwFlattenClassError(returnStatement, "FlattenMixinFactory mixin method must directly return its mixin layer class.");
    }
    const baseExpression = getBaseExpression(classStatement);
    const unwrappedBaseExpression = baseExpression !== undefined ? unwrapExpression(baseExpression) : undefined;
    const extendsBaseParameter = unwrappedBaseExpression !== undefined
      && ts.isIdentifier(unwrappedBaseExpression)
      && unwrappedBaseExpression.text === parameter.name.text;
    if (!extendsBaseParameter) {
      const intrinsicBaseChain = baseExpression !== undefined ? getFlattenBaseChainFromExpression(baseExpression) : undefined;
      if (parameter.initializer === undefined || intrinsicBaseChain === undefined || intrinsicBaseChain.baseInfo === undefined || !intrinsicBaseChain.baseInfo.decorated) {
        throwFlattenClassError(classStatement, "mixin layer class must directly extend the mixin method base parameter, or extend a FlattenClass intrinsic base when the mixin method declares a default base.");
      }
    }
    const classDecorators = getDecorators(classStatement);
    const nonFlattenDecorators = classDecorators.filter((decorator) => !isFlattenDecoratorExpression(decorator.expression));
    if (nonFlattenDecorators.length > 0) {
      throwFlattenClassError(nonFlattenDecorators[0], "mixin layer class does not support mixing @FlattenClass with other class decorators.");
    }
    for (let index = 0; index < classIndex; index++) {
      const disallowedReference = findDisallowedMixinBaseOrSelfReference(statements[index], method, classStatement);
      if (disallowedReference !== undefined) {
        throwFlattenClassError(disallowedReference, "FlattenMixinFactory mixin method local declarations must not reference the mixin method base parameter or mixin layer runtime class value.");
      }
    }
    for (const member of classStatement.members) {
      validateMixinLayerClassMember(member, method, classStatement);
    }
    validMixinLayerClassNodes.add(classStatement);
    const info = { method, classNode: classStatement, parameterName: parameter.name.text };
    mixinFactoryInfoByMethod.set(method, info);
    return info;
  }

  function getFlattenBaseChainFromExpression(expression) {
    const current = unwrapExpression(expression);
    if (ts.isCallExpression(current)) {
      const method = getFlattenMixinFactoryApplicationMethodFromExpression(current.expression);
      if (method === undefined) {
        return undefined;
      }
      if (current.arguments.length > 1) {
        throwFlattenClassError(current, "FlattenMixinFactory calls in FlattenClass extends must pass at most one base argument.");
      }
      const mixinInfo = getFlattenMixinFactoryInfo(method);
      const parameter = method.parameters[0];
      const baseExpression = current.arguments[0] ?? parameter.initializer;
      if (baseExpression === undefined) {
        throwFlattenClassError(current, "FlattenMixinFactory calls in FlattenClass extends must pass a base argument unless the mixin method declares a default base.");
      }
      const baseChain = getFlattenBaseChainFromExpression(baseExpression);
      if (baseChain === undefined) {
        throwFlattenClassError(baseExpression, "FlattenMixinFactory base argument must resolve to a FlattenClass chain.");
      }
      return {
        baseInfo: baseChain.baseInfo,
        baseRuntimeExpression: baseChain.baseRuntimeExpression,
        mixinLayers: baseChain.mixinLayers.concat([{
          kind: "mixin",
          method,
          node: mixinInfo.classNode,
          factoryExpression: current.expression,
          typeArguments: current.typeArguments,
          usesDefaultBase: current.arguments.length === 0,
        }]),
      };
    }
    const symbol = resolveValueSymbol(current);
    const declaration = symbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    if (declaration === undefined) {
      return undefined;
    }
    const baseInfo = getClassInfo(declaration);
    return {
      baseInfo,
      baseRuntimeExpression: current,
      mixinLayers: [],
    };
  }

  function getClassInfo(node) {
    const symbol = getClassSymbol(node);
    if (symbol !== undefined) {
      const cached = classInfoBySymbol.get(symbol);
      if (cached !== undefined) {
        return cached;
      }
    }

    const originalDeclaration = symbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    const classNode = originalDeclaration ?? node;
    const baseExpression = getBaseExpression(classNode);
    const baseChain = baseExpression !== undefined ? getFlattenBaseChainFromExpression(baseExpression) : undefined;
    const info = {
      node,
      decorated: hasFlattenDecorator(classNode),
      baseExpression,
      baseRuntimeExpression: baseChain?.baseRuntimeExpression,
      baseDeclaration: baseChain?.baseInfo?.node,
      baseInfo: baseChain?.baseInfo,
      mixinLayers: baseChain?.mixinLayers ?? [],
    };

    if (symbol !== undefined) {
      classInfoBySymbol.set(symbol, info);
    }
    return info;
  }

  function getClassInfoFromExpression(node) {
    const symbol = resolveValueSymbol(node);
    if (symbol === undefined) {
      return undefined;
    }
    const declaration = symbol.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    return declaration !== undefined ? getClassInfo(declaration) : undefined;
  }

  function validateFlattenClassContract(info) {
    const node = info.node;
    if (!info.decorated) {
      if (info.mixinLayers.length > 0) {
        throwFlattenClassError(info.baseExpression ?? node, "mixin method calls are only supported directly inside FlattenClass extends clauses.");
      }
      if (info.baseInfo !== undefined && info.baseInfo.decorated) {
        throwFlattenClassError(node, "Class extending FlattenClass must also be decorated with @FlattenClass.");
      }
      return;
    }
    if (!isTopLevelClassDeclaration(node)) {
      throwFlattenClassError(node, "FlattenClass only supports top-level class declarations.");
    }
    if (node.name === undefined) {
      throwFlattenClassError(node, "FlattenClass only supports named class declarations.");
    }
    const nonFlattenDecorators = getDecorators(node).filter((decorator) => !isFlattenDecoratorExpression(decorator.expression));
    if (nonFlattenDecorators.length > 0) {
      throwFlattenClassError(nonFlattenDecorators[0], "FlattenClass does not support mixing with other class decorators.");
    }
    if (info.baseExpression !== undefined && (info.baseInfo === undefined || !info.baseInfo.decorated)) {
      throwFlattenClassError(info.baseExpression, "FlattenClass can only extend another FlattenClass.");
    }
    for (let currentBaseInfo = info.baseInfo; currentBaseInfo !== undefined && currentBaseInfo.decorated; currentBaseInfo = currentBaseInfo.baseInfo) {
      if (!fileMatcher(currentBaseInfo.node.getSourceFile().fileName)) {
        throwFlattenClassError(info.baseExpression ?? node, "FlattenClass base chain must be fully included in the transform include set.");
      }
    }
    for (const layer of info.mixinLayers) {
      if (!fileMatcher(layer.node.getSourceFile().fileName)) {
        throwFlattenClassError(layer.node, "FlattenClass mixin chain must be fully included in the transform include set.");
      }
    }
    validateInstanceFieldShadowSemantics(info);
    validateInstanceMemberNameConflicts(info);

    for (const member of node.members) {
      const memberDecorators = getDecorators(member);
      const ordinaryDecorators = getOrdinaryMemberDecorators(member);
      const inlineDecorators = memberDecorators.filter((decorator) => isInlineDecoratorExpression(decorator.expression));
      if (inlineDecorators.length > 0 && (!ts.isMethodDeclaration(member) || !isStaticMember(member) || member.name === undefined || getMemberNameText(member.name) !== FLATTEN_INIT_METHOD_NAME)) {
        throwFlattenClassError(inlineDecorators[0], "FlattenClass only allows @inline on static Init.");
      }
      const mixinFactoryDecorators = memberDecorators.filter((decorator) => isFlattenMixinFactoryDecoratorExpression(decorator.expression));
      if (mixinFactoryDecorators.length > 0) {
        if (!ts.isMethodDeclaration(member) || !isStaticMember(member)) {
          throwFlattenClassError(mixinFactoryDecorators[0], "FlattenMixinFactory only supports static mixin methods.");
        }
        getFlattenMixinFactoryInfo(member);
      }
      if (ts.isMethodDeclaration(member)) {
        for (const parameter of member.parameters) {
          const parameterDecorators = getDecorators(parameter);
          if (parameterDecorators.length > 0) {
            throwFlattenClassError(parameterDecorators[0], "FlattenClass does not support parameter decorators.");
          }
        }
      }
      if (ts.isConstructorDeclaration(member)) {
        throwFlattenClassError(member, "FlattenClass does not support constructors.");
      }
      if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member) || (ts.isAutoAccessorPropertyDeclaration !== undefined && ts.isAutoAccessorPropertyDeclaration(member))) {
        throwFlattenClassError(member, "FlattenClass does not support accessors.");
      }
      if (ts.isClassStaticBlockDeclaration?.(member)) {
        throwFlattenClassError(member, "FlattenClass does not support static blocks.");
      }
      if ((ts.isPropertyDeclaration(member) || ts.isMethodDeclaration(member)) && member.name !== undefined) {
        if (ts.isPrivateIdentifier(member.name)) {
          throwFlattenClassError(member.name, "FlattenClass does not support private identifiers.");
        }
        const memberName = getMemberNameText(member.name);
        if (memberName === undefined) {
          throwFlattenClassError(member.name, "FlattenClass does not support computed member names.");
        }
        if (memberName === FLATTEN_IS_A_PROPERTY_NAME || memberName === FLATTEN_CTOR_PROPERTY_NAME || memberName === FLATTEN_INIT_DISPATCH_PROPERTY_NAME || memberName === FLATTEN_DEFAULT_VALUE_INIT_PROPERTY_NAME || memberName === FLATTEN_OWN_DEFAULT_VALUE_INIT_PROPERTY_NAME || memberName.startsWith(FLATTEN_INHERITED_DEFAULT_VALUE_INIT_PREFIX)) {
          throwFlattenClassError(member.name, "FlattenClass reserves internal member names __flatten_is_a, __flatten_ctor, __flatten_init_dispatch, __flatten_init_default_value, and __flatten_init_own_default_value, plus the __flatten_init_inherited_default_value_ prefix.");
        }
        if (isStaticMember(member) && ordinaryDecorators.length > 0 && (memberName === FLATTEN_CREATE_METHOD_NAME || memberName === FLATTEN_INIT_METHOD_NAME)) {
          throwFlattenClassError(ordinaryDecorators[0], "FlattenClass does not support ordinary decorators on static Create or static Init.");
        }
      }
      if (isSupportedInstanceProperty(member) && member.initializer !== undefined && containsThisReference(member.initializer)) {
        throwFlattenClassError(member.initializer, "FlattenClass does not support 'this' in instance field initializers.");
      }
      if (ts.isMethodDeclaration(member) && isStaticMember(member) && member.name !== undefined && getMemberNameText(member.name) === FLATTEN_INIT_METHOD_NAME) {
        getSpecialFlattenInitMethod(member);
      }
    }
    getValidatedFlattenSuperMembers(node);
  }

  function getInfoCacheSymbol(info) {
    return info.synthetic ? undefined : getClassSymbol(info.node);
  }

  function getClassSurface(info) {
    const symbol = getInfoCacheSymbol(info);
    if (symbol !== undefined) {
      const cached = classSurfaceBySymbol.get(symbol);
      if (cached !== undefined) {
        return cached;
      }
    }

    const instanceMethodNames = new Set();
    const staticNames = new Set();
    if (info.baseInfo !== undefined && info.baseInfo.decorated) {
      const baseSurface = getClassSurface(info.baseInfo);
      for (const name of baseSurface.instanceMethodNames) {
        instanceMethodNames.add(name);
      }
      for (const name of baseSurface.staticNames) {
        staticNames.add(name);
      }
    }
    for (const layer of info.mixinLayers) {
      for (const member of layer.node.members) {
        if (isSupportedInstanceMethod(member) && member.name !== undefined) {
          instanceMethodNames.add(getMemberNameText(member.name));
        }
        if (isSupportedStaticMember(member) && member.name !== undefined) {
          const memberName = getMemberNameText(member.name);
          if (memberName === FLATTEN_INIT_METHOD_NAME || memberName === FLATTEN_CREATE_METHOD_NAME) {
            continue;
          }
          staticNames.add(memberName);
        }
      }
    }

    for (const member of info.node.members) {
      if (isSupportedInstanceMethod(member) && member.name !== undefined) {
        instanceMethodNames.add(getMemberNameText(member.name));
      }
      if (isSupportedStaticMember(member) && member.name !== undefined) {
        if (getMemberNameText(member.name) === FLATTEN_INIT_METHOD_NAME) {
          continue;
        }
        if (isSpecialFlattenCreateMethod(member, info.node)) {
          continue;
        }
        staticNames.add(getMemberNameText(member.name));
      }
    }

    const surface = { instanceMethodNames, staticNames };
    if (symbol !== undefined) {
      classSurfaceBySymbol.set(symbol, surface);
    }
    return surface;
  }

  function getFlattenedInstanceFieldMembers(info) {
    const symbol = getInfoCacheSymbol(info);
    if (symbol !== undefined) {
      const cached = classFieldMembersBySymbol.get(symbol);
      if (cached !== undefined) {
        return cached;
      }
    }

    const instanceFieldMembers = new Map();
    if (info.baseInfo !== undefined && info.baseInfo.decorated) {
      for (const [name, member] of getFlattenedInstanceFieldMembers(info.baseInfo)) {
        instanceFieldMembers.set(name, member);
      }
    }
    for (const layer of info.mixinLayers) {
      for (const member of layer.node.members) {
        if (isSupportedInstanceProperty(member) && member.name !== undefined) {
          const memberName = getMemberNameText(member.name);
          if (instanceFieldMembers.has(memberName)) {
            instanceFieldMembers.delete(memberName);
          }
          instanceFieldMembers.set(memberName, member);
        }
      }
    }
    for (const member of info.node.members) {
      if (isSupportedInstanceProperty(member) && member.name !== undefined) {
        const memberName = getMemberNameText(member.name);
        if (instanceFieldMembers.has(memberName)) {
          instanceFieldMembers.delete(memberName);
        }
        instanceFieldMembers.set(memberName, member);
      }
    }

    if (symbol !== undefined) {
      classFieldMembersBySymbol.set(symbol, instanceFieldMembers);
    }
    return instanceFieldMembers;
  }

  function getInstanceFieldNames(info) {
    const symbol = getClassSymbol(info.node);
    if (symbol !== undefined) {
      const cached = classFieldNamesBySymbol.get(symbol);
      if (cached !== undefined) {
        return cached;
      }
    }

    const instanceFieldNames = new Set(getFlattenedInstanceFieldMembers(info).keys());
    if (symbol !== undefined) {
      classFieldNamesBySymbol.set(symbol, instanceFieldNames);
    }
    return instanceFieldNames;
  }

  function validateInstanceMemberNameConflicts(info) {
    const seenMembers = new Map();
    const chain = [];
    for (let currentInfo = info; currentInfo !== undefined && currentInfo.decorated; currentInfo = currentInfo.baseInfo) {
      chain.unshift(currentInfo);
    }
    const layers = [];
    for (const chainInfo of chain) {
      for (const layer of chainInfo.mixinLayers) {
        layers.push(layer);
      }
      layers.push({ node: chainInfo.node });
    }
    for (const chainLayer of layers) {
      for (const member of chainLayer.node.members) {
        if ((!isSupportedInstanceProperty(member) && !isSupportedInstanceMethod(member)) || member.name === undefined) {
          continue;
        }
        const memberName = getMemberNameText(member.name);
        const memberKind = isSupportedInstanceProperty(member) ? "field" : "method";
        const previous = seenMembers.get(memberName);
        if (previous !== undefined && previous.kind !== memberKind) {
          throwFlattenClassError(
            member.name,
            "FlattenClass does not support instance field/method name conflicts across the closed inheritance view: '" + memberName + "'.",
          );
        }
        seenMembers.set(memberName, { kind: memberKind, member });
      }
    }
  }

  function validateInstanceFieldShadowSemantics(info) {
    const seenFieldNames = new Set();
    const chain = [];
    for (let currentInfo = info; currentInfo !== undefined && currentInfo.decorated; currentInfo = currentInfo.baseInfo) {
      chain.unshift(currentInfo);
    }
    const layers = [];
    for (const chainInfo of chain) {
      for (const layer of chainInfo.mixinLayers) {
        layers.push(layer.node);
      }
      layers.push(chainInfo.node);
    }
    for (const layerNode of layers) {
      const currentLayerFieldNames = new Set();
      for (const member of layerNode.members) {
        if (!ts.isPropertyDeclaration(member) || isStaticMember(member) || member.name === undefined) {
          continue;
        }
        const memberName = getMemberNameText(member.name);
        if (memberName === undefined) {
          continue;
        }
        const shadowsInheritedField = seenFieldNames.has(memberName);
        if (shadowsInheritedField && !hasDeclareModifier(member) && member.initializer === undefined) {
          throwFlattenClassError(
            member.name,
            "FlattenClass instance field shadowing requires declare or an explicit initializer: '" + memberName + "'.",
          );
        }
        currentLayerFieldNames.add(memberName);
      }
      for (const memberName of currentLayerFieldNames) {
        seenFieldNames.add(memberName);
      }
    }
  }

  function createDeclareInstancePropertyDeclaration(member, useAnyType = false) {
    const modifiers = getDeclarePropertyModifiersPreservingOrdinaryDecorators(member);
    return ts.setOriginalNode(
      ts.factory.updatePropertyDeclaration(
        cloneNode(member),
        modifiers,
        cloneNode(member.name),
        member.questionToken !== undefined ? cloneNode(member.questionToken) : undefined,
        useAnyType ? getInheritedPropertyTypeNode(member) : getPropertyTypeNode(member),
        undefined,
      ),
      member,
    );
  }

  function sanitizeMixinInstanceMethodDeclaration(member) {
    return sanitizeMethodDeclaration(member);
  }

  function createSyntheticFlattenConstructorDeclaration() {
    return ts.factory.createConstructorDeclaration(
      undefined,
      [],
      ts.factory.createBlock([
        ts.factory.createThrowStatement(createFlattenConstructorErrorExpression()),
      ], true),
    );
  }

  function createFlattenConstructorErrorExpression() {
    return target === "js"
      ? ts.factory.createNewExpression(ts.factory.createIdentifier("Error"), undefined, [ts.factory.createStringLiteral("FlattenClass instances must be created with a static Create(...) method.")])
      : ts.factory.createStringLiteral("FlattenClass instances must be created with a static Create(...) method.");
  }

  function createJsFlattenClassDeclaration(className) {
    return ts.factory.createVariableStatement(
      undefined,
      ts.factory.createVariableDeclarationList([
        ts.factory.createVariableDeclaration(
          cloneNode(className),
          undefined,
          undefined,
          ts.factory.createFunctionExpression(
            undefined,
            undefined,
            cloneNode(className),
            undefined,
            [],
            undefined,
            ts.factory.createBlock([
              ts.factory.createThrowStatement(createFlattenConstructorErrorExpression()),
            ], true),
          ),
        ),
      ], ts.NodeFlags.Const),
    );
  }

  function createRobloxFlattenClassDeclaration(className) {
    return [
      ts.factory.createVariableStatement(
        undefined,
        ts.factory.createVariableDeclarationList([
          ts.factory.createVariableDeclaration(
            cloneNode(className),
            undefined,
            undefined,
            ts.factory.createCallExpression(ts.factory.createIdentifier("setmetatable"), undefined, [
              ts.factory.createObjectLiteralExpression([], false),
              ts.factory.createObjectLiteralExpression([
                ts.factory.createPropertyAssignment(
                  ts.factory.createIdentifier("__tostring"),
                  ts.factory.createFunctionExpression(
                    undefined,
                    undefined,
                    undefined,
                    undefined,
                    [],
                    undefined,
                    ts.factory.createBlock([
                      ts.factory.createReturnStatement(ts.factory.createStringLiteral(className.text)),
                    ], true),
                  ),
                ),
              ], false),
            ]),
          ),
        ], ts.NodeFlags.Const),
      ),
      ts.factory.createExpressionStatement(
        ts.factory.createAssignment(
          createRobloxPropertyAccessFromText(cloneNode(className), "__index"),
          cloneNode(className),
        ),
      ),
    ];
  }

  function createFlattenClassDeclarationStatements(className) {
    return target === "js"
      ? [createJsFlattenClassDeclaration(className)]
      : createRobloxFlattenClassDeclaration(className);
  }

  function createInstanceStorageExpression(className) {
    return target === "js"
      ? ts.factory.createPropertyAccessExpression(cloneNode(className), ts.factory.createIdentifier("prototype"))
      : cloneNode(className);
  }

  function createBaseInstanceStorageExpression(baseExpression) {
    return target === "js"
      ? ts.factory.createPropertyAccessExpression(cloneNode(baseExpression), ts.factory.createIdentifier("prototype"))
      : cloneNode(baseExpression);
  }

  function createNamedAliasAssignment(targetExpression, sourceExpression, memberName) {
    if (target === "js") {
      return ts.factory.createExpressionStatement(
        ts.factory.createAssignment(
          createPropertyNameAccessFromText(targetExpression, memberName),
          createPropertyNameAccessFromText(sourceExpression, memberName),
        ),
      );
    }
    return ts.factory.createExpressionStatement(
      ts.factory.createAssignment(
        createRobloxPropertyAccessFromText(targetExpression, memberName),
        createRobloxPropertyAccessFromText(sourceExpression, memberName),
      ),
    );
  }

  function createOwnInstanceDefaultAssignment(className, member) {
    const initializerKind = classifyInstanceFieldInitializer(member, member.parent);
    if (initializerKind === "ctor") {
      return undefined;
    }
    const initializer = member.initializer !== undefined && initializerKind !== "ctor"
      ? ts.visitNode(cloneNode(member.initializer), visitNode)
      : ts.factory.createIdentifier("undefined");
    const targetExpression = createInstanceStorageExpression(className);
    return ts.factory.createExpressionStatement(
      ts.factory.createAssignment(
        target === "js" ? createPropertyNameAccessFromNode(targetExpression, member.name) : createRobloxPropertyAccessFromNode(targetExpression, member.name),
        initializer,
      ),
    );
  }

  function createSelfPropertyAccess(targetExpression, memberName) {
    return target === "js"
      ? createPropertyNameAccessFromText(targetExpression, memberName)
      : createRobloxPropertyAccessFromText(targetExpression, memberName);
  }

  function getFlattenInfoChainEntries(info, classRuntimeExpression) {
    const chain = [];
    for (
      let currentInfo = info, currentRuntimeExpression = classRuntimeExpression;
      currentInfo !== undefined && currentInfo.decorated;
      currentRuntimeExpression = currentInfo.baseRuntimeExpression, currentInfo = currentInfo.baseInfo
    ) {
      chain.unshift({ info: currentInfo, runtimeExpression: currentRuntimeExpression });
    }
    return chain;
  }

  function createEffectiveMixinApplicationBaseInfo(info, classRuntimeExpression) {
    let currentBaseInfo = info.baseInfo;
    let currentBaseRuntimeExpression = info.baseRuntimeExpression;
    for (const layer of info.mixinLayers) {
      const layerInfo = createMixinApplicationLayerInfo(layer, currentBaseInfo, currentBaseRuntimeExpression);
      currentBaseInfo = layerInfo;
      currentBaseRuntimeExpression = classRuntimeExpression;
    }
    return { baseInfo: currentBaseInfo, baseRuntimeExpression: currentBaseRuntimeExpression };
  }

  function collectFlattenedCtorFieldEntries(entriesByMemberName, info, classRuntimeExpression, syntheticOwnerRuntimeExpression) {
    if (info === undefined || !info.decorated) {
      return;
    }

    if (info.materializedInFactory === true) {
      // intrinsic layer 的完整默认值由声明模块初始化，跨文件只委托当前 layer。
      for (const entry of getFlattenedCtorFieldEntries({ ...info, materializedInFactory: false }, classRuntimeExpression)) {
        const memberName = getMemberNameText(entry.member.name);
        entriesByMemberName.set(memberName, { ...entry, ownerClassNode: info.node, ownerRuntimeExpression: classRuntimeExpression, ownerHelperName: undefined });
      }
      return;
    }

    if (info.mixinLayers.length !== 0 && info.baseInfo !== undefined && info.baseRuntimeExpression !== undefined) {
      const effectiveBase = createEffectiveMixinApplicationBaseInfo(info, classRuntimeExpression);
      collectFlattenedCtorFieldEntries(entriesByMemberName, effectiveBase.baseInfo, effectiveBase.baseRuntimeExpression, classRuntimeExpression);
      collectCtorFieldEntriesFromClassNode(entriesByMemberName, info.node, classRuntimeExpression);
      return;
    }

    for (const entry of getFlattenedCtorFieldEntries(info.baseInfo, info.baseRuntimeExpression)) {
      entriesByMemberName.set(getMemberNameText(entry.member.name), entry);
    }
    const ownerRuntimeExpression = info.synthetic === true && syntheticOwnerRuntimeExpression !== undefined
      ? syntheticOwnerRuntimeExpression
      : classRuntimeExpression;
    collectCtorFieldEntriesFromClassNode(entriesByMemberName, info.node, ownerRuntimeExpression);
  }

  function getRawFlattenedCtorFieldEntries(info, classRuntimeExpression) {
    const entriesByMemberName = new Map();
    collectFlattenedCtorFieldEntries(entriesByMemberName, info, classRuntimeExpression, undefined);
    return [...entriesByMemberName.values()];
  }

  function getInheritedDefaultHelperGroups(info, entries) {
    const groups = new Map();
    let nextIndex = 0;
    for (const entry of entries) {
      if (entry.ownerClassNode !== info.node && isTopLevelClassDeclaration(entry.ownerClassNode) && !groups.has(entry.ownerClassNode)) {
        groups.set(entry.ownerClassNode, { entry, name: FLATTEN_INHERITED_DEFAULT_VALUE_INIT_PREFIX + nextIndex++ });
      }
    }
    return groups;
  }

  function getFlattenedCtorFieldEntries(info, classRuntimeExpression) {
    const entries = getRawFlattenedCtorFieldEntries(info, classRuntimeExpression);
    if (info === undefined || info.synthetic === true) {
      return entries;
    }
    const groups = getInheritedDefaultHelperGroups(info, entries);
    // 只转发函数引用，不复制 initializer，也不增加每次 Create 的调用层数。
    return entries.map((entry) => {
      const group = groups.get(entry.ownerClassNode);
      return group === undefined ? entry : { ...entry, ownerRuntimeExpression: classRuntimeExpression, ownerHelperName: group.name };
    });
  }

  function createInheritedDefaultHelperAliases(className, info) {
    if (info.synthetic === true) {
      return [];
    }
    const entries = getRawFlattenedCtorFieldEntries(info, className);
    return [...getInheritedDefaultHelperGroups(info, entries).values()].map(({ entry, name }) =>
      ts.factory.createExpressionStatement(ts.factory.createAssignment(
        createFlattenOwnDefaultValueInitPropertyAccess(cloneNode(className), name),
        createFlattenOwnDefaultValueInitPropertyAccess(cloneNode(entry.ownerRuntimeExpression), entry.ownerHelperName),
      )),
    );
  }

  function collectCtorFieldEntriesFromClassNode(entriesByMemberName, classNode, classRuntimeExpression) {
    for (const member of classNode.members) {
      if (!isSupportedInstanceProperty(member) || member.name === undefined) {
        continue;
      }
      const memberName = getMemberNameText(member.name);
      if (memberName === undefined) {
        continue;
      }
      if (classifyInstanceFieldInitializer(member, classNode) !== "ctor") {
        entriesByMemberName.delete(memberName);
        continue;
      }
      entriesByMemberName.delete(memberName);
      entriesByMemberName.set(memberName, { member, ownerClassNode: classNode, ownerRuntimeExpression: classRuntimeExpression });
    }
  }

  function getOwnCtorFieldEntries(classNode, classRuntimeExpression) {
    const entriesByMemberName = new Map();
    collectCtorFieldEntriesFromClassNode(entriesByMemberName, classNode, classRuntimeExpression);
    return [...entriesByMemberName.values()];
  }

  function getOwnCtorFieldEntryNames(classNode, classRuntimeExpression) {
    const names = [];
    for (const entry of getOwnCtorFieldEntries(classNode, classRuntimeExpression)) {
      const memberName = getMemberNameText(entry.member.name);
      if (memberName !== undefined) {
        names.push(memberName);
      }
    }
    return names;
  }

  function sameMemberNameSet(left, right) {
    if (left.length !== right.length) {
      return false;
    }
    const rightSet = new Set(right);
    for (const item of left) {
      if (!rightSet.has(item)) {
        return false;
      }
    }
    return true;
  }

  function createFlattenOwnDefaultValueInitAliasAssignment(className, classNode, entries) {
    if (entries.length === 0) {
      return undefined;
    }
    const firstEntry = entries[0];
    if (firstEntry.ownerClassNode === classNode || firstEntry.ownerRuntimeExpression === undefined) {
      return undefined;
    }
    for (const entry of entries) {
      if (entry.ownerClassNode !== firstEntry.ownerClassNode || entry.ownerRuntimeExpression === undefined) {
        return undefined;
      }
    }
    const selectedMemberNames = [];
    for (const entry of entries) {
      const memberName = getMemberNameText(entry.member.name);
      if (memberName === undefined) {
        return undefined;
      }
      selectedMemberNames.push(memberName);
    }
    const ownerMemberNames = getOwnCtorFieldEntryNames(firstEntry.ownerClassNode, firstEntry.ownerRuntimeExpression);
    if (!sameMemberNameSet(selectedMemberNames, ownerMemberNames)) {
      return undefined;
    }
    return ts.factory.createExpressionStatement(
      ts.factory.createAssignment(
        createFlattenOwnDefaultValueInitPropertyAccess(cloneNode(className)),
        createFlattenOwnDefaultValueInitPropertyAccess(cloneNode(firstEntry.ownerRuntimeExpression), firstEntry.ownerHelperName),
      ),
    );
  }

  function createDelegatedOwnDefaultValueInitStatement(valueName, fieldsName, entry) {
    const memberName = getMemberNameText(entry.member.name);
    if (memberName === undefined || entry.ownerRuntimeExpression === undefined) {
      return undefined;
    }
    return ts.factory.createIfStatement(
      createFieldSelectionCondition(fieldsName, memberName),
      ts.factory.createBlock([
        ts.factory.createExpressionStatement(
          ts.factory.createCallExpression(
            createFlattenOwnDefaultValueInitPropertyAccess(cloneNode(entry.ownerRuntimeExpression), entry.ownerHelperName),
            undefined,
            [cloneNode(valueName), createSelectedFieldMap([memberName])],
          ),
        ),
      ], true),
      undefined,
    );
  }

  function createDirectOwnDefaultValueInitStatement(valueName, fieldsName, entry) {
    const memberName = getMemberNameText(entry.member.name);
    if (memberName === undefined) {
      return undefined;
    }
    return ts.factory.createIfStatement(
      ts.factory.createBinaryExpression(
        createFieldSelectionCondition(fieldsName, memberName),
        ts.factory.createToken(ts.SyntaxKind.AmpersandAmpersandToken),
        ts.factory.createBinaryExpression(
          createSelfPropertyAccess(valueName, memberName),
          ts.factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
          ts.factory.createIdentifier("undefined"),
        ),
      ),
      ts.factory.createBlock([
        ts.factory.createExpressionStatement(
          ts.factory.createAssignment(
            createSelfPropertyAccess(valueName, memberName),
            createCtorFieldInitializer(entry),
          ),
        ),
      ], true),
      undefined,
    );
  }

  function createFlattenOwnDefaultValueInitAssignmentFromEntries(className, classNode, entries) {
    if (entries.length === 0) {
      return undefined;
    }
    const aliasAssignment = createFlattenOwnDefaultValueInitAliasAssignment(className, classNode, entries);
    if (aliasAssignment !== undefined) {
      return aliasAssignment;
    }
    const valueName = markFlattenSyntheticLocal(ts.factory.createIdentifier("value"));
    const fieldsName = markFlattenSyntheticLocal(ts.factory.createIdentifier("fields"));
    const parameters = [
      ts.factory.createParameterDeclaration(undefined, undefined, valueName, undefined, ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword), undefined),
      ts.factory.createParameterDeclaration(undefined, undefined, fieldsName, ts.factory.createToken(ts.SyntaxKind.QuestionToken), ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword), undefined),
    ];
    const bodyStatements = [];
    for (const entry of entries) {
      const statement = entry.ownerClassNode === classNode
        ? createDirectOwnDefaultValueInitStatement(valueName, fieldsName, entry)
        : createDelegatedOwnDefaultValueInitStatement(valueName, fieldsName, entry);
      if (statement !== undefined) {
        bodyStatements.push(statement);
      }
    }
    if (bodyStatements.length === 0) {
      return undefined;
    }
    return ts.factory.createExpressionStatement(
      ts.factory.createAssignment(
        createFlattenOwnDefaultValueInitPropertyAccess(cloneNode(className)),
        ts.factory.createFunctionExpression(undefined, undefined, undefined, undefined, parameters, undefined, ts.factory.createBlock(bodyStatements, true)),
      ),
    );
  }

  function createFlattenOwnDefaultValueInitAssignment(className, classNode, inheritedEntries = []) {
    const entriesByMemberName = new Map();
    for (const entry of inheritedEntries) {
      const memberName = getMemberNameText(entry.member.name);
      if (memberName === undefined) {
        continue;
      }
      entriesByMemberName.delete(memberName);
      entriesByMemberName.set(memberName, entry);
    }
    collectCtorFieldEntriesFromClassNode(entriesByMemberName, classNode, className);
    const entries = [...entriesByMemberName.values()];
    return createFlattenOwnDefaultValueInitAssignmentFromEntries(className, classNode, entries);
  }

  function createCtorFieldInitializer(entry) {
    const mirrorName = getMatchingStaticRuntimeValueMirrorName(entry.member, entry.ownerClassNode);
    if (mirrorName !== undefined && entry.ownerRuntimeExpression !== undefined) {
      const ownerExpression = cloneNode(entry.ownerRuntimeExpression);
      return target === "js"
        ? createPropertyNameAccessFromText(ownerExpression, mirrorName)
        : createRobloxPropertyAccessFromText(ownerExpression, mirrorName);
    }
    return ts.visitNode(cloneNode(entry.member.initializer), visitNode);
  }

  function createFlattenDefaultValueInitPropertyAccess(targetExpression) {
    return target === "js"
      ? createPropertyNameAccessFromText(targetExpression, FLATTEN_DEFAULT_VALUE_INIT_PROPERTY_NAME)
      : createRobloxFunctionPropertyAccess(targetExpression, FLATTEN_DEFAULT_VALUE_INIT_PROPERTY_NAME, [
        ts.factory.createParameterDeclaration(undefined, undefined, ts.factory.createIdentifier("value"), undefined, ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword), undefined),
      ]);
  }

  function createFlattenOwnDefaultValueInitPropertyAccess(targetExpression, helperName = FLATTEN_OWN_DEFAULT_VALUE_INIT_PROPERTY_NAME) {
    return target === "js"
      ? createPropertyNameAccessFromText(targetExpression, helperName)
      : createRobloxFunctionPropertyAccess(targetExpression, helperName, [
        ts.factory.createParameterDeclaration(undefined, undefined, ts.factory.createIdentifier("value"), undefined, ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword), undefined),
        ts.factory.createParameterDeclaration(undefined, undefined, ts.factory.createIdentifier("fields"), ts.factory.createToken(ts.SyntaxKind.QuestionToken), ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword), undefined),
      ]);
  }

  function createFieldSelectionAccess(fieldsName, memberName) {
    return target === "js"
      ? createPropertyNameAccessFromText(fieldsName, memberName)
      : createRobloxPropertyAccessFromText(fieldsName, memberName);
  }

  function createFieldSelectionCondition(fieldsName, memberName) {
    return ts.factory.createParenthesizedExpression(
      ts.factory.createBinaryExpression(
        ts.factory.createBinaryExpression(fieldsName, ts.factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken), ts.factory.createIdentifier("undefined")),
        ts.factory.createToken(ts.SyntaxKind.BarBarToken),
        ts.factory.createBinaryExpression(createFieldSelectionAccess(fieldsName, memberName), ts.factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken), ts.factory.createTrue()),
      ),
    );
  }

  function createSelectedFieldMap(memberNames) {
    return ts.factory.createObjectLiteralExpression(
      memberNames.map((memberName) => ts.factory.createPropertyAssignment(createPropertySignatureNameFromText(memberName), ts.factory.createTrue())),
      false,
    );
  }

  function createFlattenOwnDefaultValueInitCallStatements(selfName, info, classRuntimeExpression) {
    const entriesByOwner = new Map();
    for (const entry of getFlattenedCtorFieldEntries(info, classRuntimeExpression)) {
      const memberName = getMemberNameText(entry.member.name);
      if (memberName === undefined) {
        continue;
      }
      let group = entriesByOwner.get(entry.ownerClassNode);
      if (group === undefined) {
        group = { expression: entry.ownerRuntimeExpression, helperName: entry.ownerHelperName, memberNames: [] };
        entriesByOwner.set(entry.ownerClassNode, group);
      }
      group.memberNames.push(memberName);
    }
    const statements = [];
    for (const group of entriesByOwner.values()) {
      if (group.expression === undefined || group.memberNames.length === 0) {
        continue;
      }
      statements.push(ts.factory.createExpressionStatement(
        ts.factory.createCallExpression(
          createFlattenOwnDefaultValueInitPropertyAccess(cloneNode(group.expression), group.helperName),
          undefined,
          [cloneNode(selfName), createSelectedFieldMap(group.memberNames)],
        ),
      ));
    }
    return statements;
  }

  function createFlattenDefaultValueInitAssignment(className, info, classRuntimeExpression) {
    const valueName = markFlattenSyntheticLocal(ts.factory.createIdentifier("value"));
    const bodyStatements = createFlattenOwnDefaultValueInitCallStatements(valueName, info, classRuntimeExpression);
    if (bodyStatements.length === 0) {
      return undefined;
    }
    return ts.factory.createExpressionStatement(
      ts.factory.createAssignment(
        createFlattenDefaultValueInitPropertyAccess(cloneNode(className)),
        ts.factory.createFunctionExpression(
          undefined,
          undefined,
          undefined,
          undefined,
          [ts.factory.createParameterDeclaration(undefined, undefined, valueName, undefined, ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword), undefined)],
          undefined,
          ts.factory.createBlock(bodyStatements, true),
        ),
      ),
    );
  }

  function createFlattenDefaultValueInitCallStatements(selfName, info, classRuntimeExpression) {
    if (getFlattenedCtorFieldEntries(info, classRuntimeExpression).length === 0) {
      return [];
    }
    return [
      ts.factory.createExpressionStatement(
        ts.factory.createCallExpression(
          createFlattenDefaultValueInitPropertyAccess(cloneNode(classRuntimeExpression)),
          undefined,
          [cloneNode(selfName)],
        ),
      ),
    ];
  }

  function createOwnStaticPropertyAssignment(className, member) {
    const initializer = member.initializer !== undefined ? ts.visitNode(cloneNode(member.initializer), visitNode) : ts.factory.createIdentifier("undefined");
    return ts.factory.createExpressionStatement(
      ts.factory.createAssignment(
        target === "js" ? createPropertyNameAccessFromNode(cloneNode(className), member.name) : createRobloxPropertyAccessFromNode(cloneNode(className), member.name),
        initializer,
      ),
    );
  }

  function createMethodThisParameter(typeNode) {
    return ts.factory.createParameterDeclaration(
      undefined,
      undefined,
      ts.factory.createIdentifier("this"),
      undefined,
      typeNode,
      undefined,
    );
  }

  function createMethodFunctionExpression(member, className, body, isStatic) {
    const parameters = [...cloneNodeArray(member.parameters)];
    if (target === "roblox") {
      const thisTypeNode = isStatic
        ? ts.factory.createTypeQueryNode(cloneNode(className))
        : ts.factory.createTypeReferenceNode(cloneNode(className), undefined);
      parameters.unshift(createMethodThisParameter(thisTypeNode));
    }
    return ts.factory.createFunctionExpression(
      undefined,
      undefined,
      undefined,
      cloneNodeArray(member.typeParameters),
      parameters,
      member.type !== undefined ? cloneNode(member.type) : undefined,
      body,
    );
  }

  function createFlattenInitDispatchWrapper(className, member) {
    const valueName = ts.factory.createIdentifier("value");
    const parameter = member.parameters[0];
    const parameterSymbol = ts.isIdentifier(parameter.name) ? getImmediateResolvedSymbol(parameter.name) : undefined;
    const valueType = parameter.type !== undefined ? cloneNode(parameter.type) : ts.factory.createTypeReferenceNode(cloneNode(className), undefined);
    const body = member.body !== undefined
      ? markFlattenSyntheticLocalReferences(
        ts.visitNode(renameResolvedIdentifierReferences(cloneNode(member.body), parameterSymbol, valueName.text), visitNode),
        valueName.text,
      )
      : ts.factory.createBlock([], true);
    const parameters = [
      ts.factory.createParameterDeclaration(undefined, undefined, markFlattenSyntheticLocal(valueName), undefined, valueType, undefined),
    ];
    return ts.factory.createFunctionExpression(
      undefined,
      undefined,
      undefined,
      cloneNodeArray(member.typeParameters),
      parameters,
      undefined,
      body,
    );
  }

  function createOwnStaticMethodAssignment(className, member, isFlattenCreateMethod) {
    const body = isFlattenCreateMethod
      ? createFlattenCreateBody(className, cloneNode(member.parameters[0].name))
      : (member.body !== undefined ? ts.visitNode(cloneNode(member.body), visitNode) : ts.factory.createBlock([], true));
    return ts.factory.createExpressionStatement(
      ts.factory.createAssignment(
        target === "js" ? createPropertyNameAccessFromNode(cloneNode(className), member.name) : createRobloxPropertyAccessFromNode(cloneNode(className), member.name),
        createMethodFunctionExpression(member, className, body, true),
      ),
    );
  }

  function createInheritedInstanceDefaultAssignments(className, info, ownInstanceFieldNames) {
    const baseInfo = info.baseInfo !== undefined && info.baseInfo.decorated ? info.baseInfo : undefined;
    if (baseInfo === undefined || info.baseRuntimeExpression === undefined) {
      return [];
    }
    const statements = [];
    const inheritedMembers = getFlattenedInstanceFieldMembers(baseInfo);
    for (const [memberName, member] of inheritedMembers) {
      if (ownInstanceFieldNames.has(memberName)) {
        continue;
      }
      if (member.initializer !== undefined && classifyInstanceFieldInitializer(member, member.parent) === "ctor") {
        continue;
      }
      statements.push(createNamedAliasAssignment(createInstanceStorageExpression(className), createBaseInstanceStorageExpression(info.baseRuntimeExpression), memberName));
    }
    return statements;
  }

  function createInstanceMethodAliasAssignments(className, info, ownInstanceMethodNames) {
    const baseInfo = info.baseInfo !== undefined && info.baseInfo.decorated ? info.baseInfo : undefined;
    if (baseInfo === undefined || info.baseRuntimeExpression === undefined) {
      return [];
    }
    const statements = [];
    for (const memberName of getClassSurface(baseInfo).instanceMethodNames) {
      if (ownInstanceMethodNames.has(memberName)) {
        continue;
      }
      statements.push(createNamedAliasAssignment(createInstanceStorageExpression(className), createBaseInstanceStorageExpression(info.baseRuntimeExpression), memberName));
    }
    return statements;
  }

  function createStaticAliasAssignments(className, info, ownStaticNames) {
    const baseInfo = info.baseInfo !== undefined && info.baseInfo.decorated ? info.baseInfo : undefined;
    if (baseInfo === undefined || info.baseRuntimeExpression === undefined) {
      return [];
    }
    const statements = [];
    for (const memberName of getClassSurface(baseInfo).staticNames) {
      if (ownStaticNames.has(memberName)) {
        continue;
      }
      statements.push(createNamedAliasAssignment(cloneNode(className), cloneNode(info.baseRuntimeExpression), memberName));
    }
    return statements;
  }

  function createJsRuntimeChainBreakStatements(className, info) {
    const baseInfo = info.baseInfo !== undefined && info.baseInfo.decorated ? info.baseInfo : undefined;
    if (target !== "js" || baseInfo === undefined) {
      return [];
    }
    return [
      ts.factory.createExpressionStatement(
        ts.factory.createCallExpression(
          ts.factory.createPropertyAccessExpression(ts.factory.createIdentifier("Object"), ts.factory.createIdentifier("setPrototypeOf")),
          undefined,
          [cloneNode(className), ts.factory.createPropertyAccessExpression(ts.factory.createIdentifier("Function"), ts.factory.createIdentifier("prototype"))],
        ),
      ),
    ];
  }

  function createFlattenHeritageClauses(node, info, forceBaseRuntimeExpression = false) {
    if ((!forceBaseRuntimeExpression && info.mixinLayers.length === 0) || info.baseRuntimeExpression === undefined || node.heritageClauses === undefined) {
      return node.heritageClauses;
    }
    return node.heritageClauses.map((clause) => {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) {
        return clause;
      }
      const [baseType, ...restTypes] = clause.types;
      const nextBaseType = ts.factory.updateExpressionWithTypeArguments(
        baseType,
        cloneNodePreservingOriginal(info.baseRuntimeExpression),
        undefined,
      );
      return ts.factory.updateHeritageClause(clause, [nextBaseType, ...restTypes]);
    });
  }

  function getSelectedCurrentMixinInstanceFieldMembers(info, finalFieldNames) {
    const members = new Map();
    for (const layer of info.mixinLayers) {
      for (const member of layer.node.members) {
        if (!isSupportedInstanceProperty(member) || member.name === undefined) {
          continue;
        }
        const memberName = getMemberNameText(member.name);
        if (finalFieldNames.has(memberName)) {
          continue;
        }
        if (members.has(memberName)) {
          members.delete(memberName);
        }
        members.set(memberName, member);
      }
    }
    return [...members.values()];
  }

  function getSelectedCurrentMixinInstanceFieldDeclarationMembers(info, finalFieldDeclarationNames) {
    const members = new Map();
    for (const layer of info.mixinLayers) {
      for (const member of layer.node.members) {
        if (!isInstancePropertyDeclaration(member) || member.name === undefined) {
          continue;
        }
        const memberName = getMemberNameText(member.name);
        if (finalFieldDeclarationNames.has(memberName)) {
          continue;
        }
        if (members.has(memberName)) {
          members.delete(memberName);
        }
        members.set(memberName, member);
      }
    }
    return [...members.values()];
  }

  function getSelectedCurrentMixinInstanceMethodMembers(info, finalMethodNames) {
    const members = new Map();
    for (const layer of info.mixinLayers) {
      for (const member of layer.node.members) {
        if (!isSupportedInstanceMethod(member) || member.name === undefined) {
          continue;
        }
        const memberName = getMemberNameText(member.name);
        if (finalMethodNames.has(memberName)) {
          continue;
        }
        if (members.has(memberName)) {
          members.delete(memberName);
        }
        members.set(memberName, member);
      }
    }
    return [...members.values()];
  }

  function isCanonicalDirectFlattenCreateReference(node) {
    if (!ts.isIdentifier(node) || node.text !== FLATTEN_CREATE_API_NAME) {
      return false;
    }
    const symbol = checker !== undefined ? checker.getSymbolAtLocation(node) : undefined;
    return isCanonicalFlattenCreateSymbol(symbol);
  }

  function getDirectFlattenCreateCall(node, classNode, parameterName) {
    if (!ts.isCallExpression(node) || !isCanonicalDirectFlattenCreateReference(node.expression)) {
      return undefined;
    }
    if (node.arguments.length !== 2) {
      throwFlattenClassError(node, "FlattenCreate currently expects exactly two arguments.");
    }
    const targetExpression = node.arguments[0];
    const targetIdentifier = ts.isIdentifier(targetExpression)
      ? targetExpression
      : (ts.isExpressionWithTypeArguments?.(targetExpression) && ts.isIdentifier(targetExpression.expression)
        ? targetExpression.expression
        : (ts.isInstantiationExpression?.(targetExpression) && ts.isIdentifier(targetExpression.expression)
          ? targetExpression.expression
          : undefined));
    if (targetIdentifier === undefined || classNode.name === undefined || targetIdentifier.text !== classNode.name.text) {
      throwFlattenClassError(targetExpression, "FlattenCreate target must be the current class name.");
    }
    const classSymbol = getClassSymbol(classNode);
    const targetSymbol = getImmediateResolvedSymbol(targetIdentifier);
    if (classSymbol === undefined || targetSymbol === undefined || targetSymbol !== classSymbol) {
      throwFlattenClassError(targetExpression, "FlattenCreate target must be the current class name.");
    }
    const initExpression = node.arguments[1];
    if (!ts.isIdentifier(initExpression) || initExpression.text !== parameterName.text) {
      throwFlattenClassError(initExpression, "FlattenCreate init must be the current Create parameter.");
    }
    const parameterSymbol = getImmediateResolvedSymbol(parameterName);
    const initSymbol = getImmediateResolvedSymbol(initExpression);
    if (parameterSymbol === undefined || initSymbol === undefined || initSymbol !== parameterSymbol) {
      throwFlattenClassError(initExpression, "FlattenCreate init must be the current Create parameter.");
    }
    return node;
  }

  function getSpecialFlattenCreateMethod(member, classNode) {
    if (!ts.isMethodDeclaration(member) || !isStaticMember(member) || member.name === undefined) {
      return undefined;
    }
    const memberName = getMemberNameText(member.name);
    if (memberName !== FLATTEN_CREATE_METHOD_NAME) {
      return undefined;
    }
    if (member.body === undefined) {
      throwFlattenClassError(member, "FlattenClass static Create must have a method body.");
    }
    if (member.parameters.length !== 1) {
      throwFlattenClassError(member, "FlattenClass static Create must declare exactly one parameter.");
    }
    const parameter = member.parameters[0];
    if (!ts.isIdentifier(parameter.name)) {
      throwFlattenClassError(parameter.name, "FlattenClass static Create parameter must be a direct identifier.");
    }
    if (member.body.statements.length !== 1) {
      throwFlattenClassError(member.body, "FlattenClass static Create only supports a single return statement.");
    }
    const [statement] = member.body.statements;
    if (!ts.isReturnStatement(statement) || statement.expression === undefined) {
      throwFlattenClassError(member.body, "FlattenClass static Create only supports a single return statement.");
    }
    if (getDirectFlattenCreateCall(statement.expression, classNode, parameter.name) === undefined) {
      throwFlattenClassError(statement.expression, "FlattenCreate only supports direct return FlattenCreate(CurrentClass, init) inside static Create(init).");
    }
    return member;
  }

  function isSpecialFlattenCreateMethod(member, classNode) {
    return getSpecialFlattenCreateMethod(member, classNode) !== undefined;
  }

  function getFlattenedSpecialInitMethod(info) {
    for (let currentInfo = info; currentInfo !== undefined && currentInfo.decorated; currentInfo = currentInfo.baseInfo) {
      const initMethod = getOwnSpecialInitMethod(currentInfo);
      if (initMethod !== undefined) {
        return initMethod;
      }
    }
    return undefined;
  }

  function hasFlattenedSpecialInit(info, seen = new Set()) {
    if (info === undefined || !info.decorated) {
      return false;
    }
    if (seen.has(info)) {
      return false;
    }
    seen.add(info);

    if (getOwnSpecialInitMethod(info) !== undefined) {
      return true;
    }

    if (info.mixinLayers.length !== 0 && info.baseInfo !== undefined && info.baseRuntimeExpression !== undefined) {
      let currentBaseInfo = info.baseInfo;
      const fallbackBaseRuntimeExpression = info.baseRuntimeExpression;
      for (const layer of info.mixinLayers) {
        const layerInfo = createMixinApplicationLayerInfo(layer, currentBaseInfo, fallbackBaseRuntimeExpression);
        if (hasFlattenedSpecialInit(layerInfo, seen)) {
          return true;
        }
        currentBaseInfo = layerInfo;
      }
    }

    return hasFlattenedSpecialInit(info.baseInfo, seen);
  }

  function hasOwnSpecialInitMethod(info) {
    return getOwnSpecialInitMethod(info) !== undefined;
  }

  function getOwnSpecialInitMethod(info) {
    for (const member of info.node.members) {
      const initMethod = getSpecialFlattenInitMethod(member);
      if (initMethod !== undefined) {
        return initMethod;
      }
    }
    return undefined;
  }

  function getSelectedFlattenInitTarget(info, className) {
    const ownInitMethod = getOwnSpecialInitMethod(info);
    if (ownInitMethod !== undefined) {
      return {
        kind: "direct",
        method: ownInitMethod,
        ownerExpression: cloneNodePreservingOriginal(className),
      };
    }
    const baseInfo = info.baseInfo !== undefined && info.baseInfo.decorated ? info.baseInfo : undefined;
    if (baseInfo === undefined || info.baseRuntimeExpression === undefined) {
      return undefined;
    }
    const directBaseInitMethod = getOwnSpecialInitMethod(baseInfo);
    if (directBaseInitMethod !== undefined) {
      return {
        kind: "direct",
        method: directBaseInitMethod,
        ownerExpression: cloneNodePreservingOriginal(info.baseRuntimeExpression),
      };
    }
    if (hasFlattenedSpecialInit(baseInfo)) {
      return {
        kind: "dispatch",
        ownerExpression: cloneNodePreservingOriginal(className),
      };
    }
    return undefined;
  }

  function getSpecialFlattenInitMethod(member) {
    if (!ts.isMethodDeclaration(member) || !isStaticMember(member) || member.name === undefined) {
      return undefined;
    }
    if (getMemberNameText(member.name) !== FLATTEN_INIT_METHOD_NAME) {
      return undefined;
    }
    if (member.body === undefined) {
      throwFlattenClassError(member, "FlattenClass static Init must have a method body.");
    }
    if (member.parameters.length !== 1) {
      throwFlattenClassError(member, "FlattenClass static Init must declare exactly one parameter.");
    }
    if (member.type !== undefined && member.type.kind !== ts.SyntaxKind.VoidKeyword) {
      throwFlattenClassError(member.type, "FlattenClass static Init only supports void return type or omitted return type.");
    }
    const parameter = member.parameters[0];
    if (!ts.isIdentifier(parameter.name)) {
      throwFlattenClassError(parameter.name, "FlattenClass static Init parameter must be a direct identifier.");
    }
    if (parameter.dotDotDotToken !== undefined) {
      throwFlattenClassError(parameter, "FlattenClass static Init does not support rest parameters.");
    }
    if (parameter.questionToken !== undefined) {
      throwFlattenClassError(parameter, "FlattenClass static Init does not support optional parameters.");
    }
    if (parameter.initializer !== undefined) {
      throwFlattenClassError(parameter.initializer, "FlattenClass static Init does not support default parameter values.");
    }
    return member;
  }

  function hasOwnFlattenCreateMethod(classNode) {
    return classNode.members.some((member) => isSpecialFlattenCreateMethod(member, classNode));
  }

  function isCreateElementAccess(node) {
    return ts.isElementAccessExpression(node)
      && ts.isStringLiteral(node.argumentExpression)
      && node.argumentExpression.text === FLATTEN_CREATE_METHOD_NAME;
  }

  function getFlattenCreateCallTargetInfo(expression, seenDeclarations = new Set()) {
    const current = unwrapExpression(expression);
    if (ts.isPropertyAccessExpression(current) && current.name.text === FLATTEN_CREATE_METHOD_NAME) {
      const classInfo = getClassInfoFromExpression(current.expression);
      return classInfo !== undefined && classInfo.decorated ? { classInfo, node: current.name } : undefined;
    }
    if (isCreateElementAccess(current)) {
      const classInfo = getClassInfoFromExpression(current.expression);
      return classInfo !== undefined && classInfo.decorated ? { classInfo, node: current.argumentExpression } : undefined;
    }
    if (ts.isIdentifier(current)) {
      const symbol = checker !== undefined ? checker.getSymbolAtLocation(current) : undefined;
      const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      if (declaration !== undefined && !seenDeclarations.has(declaration) && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
        const declarationList = declaration.parent;
        const isConstAlias = ts.isVariableDeclarationList(declarationList) && (declarationList.flags & ts.NodeFlags.Const) !== 0;
        if (isConstAlias) {
          seenDeclarations.add(declaration);
          return getFlattenCreateCallTargetInfo(declaration.initializer, seenDeclarations);
        }
      }
      if (declaration !== undefined && !seenDeclarations.has(declaration) && ts.isBindingElement(declaration) && ts.isIdentifier(declaration.name)) {
        const bindingPattern = declaration.parent;
        const variableDeclaration = bindingPattern.parent;
        const declarationList = variableDeclaration.parent;
        const isConstAlias = ts.isObjectBindingPattern(bindingPattern)
          && ts.isVariableDeclaration(variableDeclaration)
          && variableDeclaration.initializer !== undefined
          && ts.isVariableDeclarationList(declarationList)
          && (declarationList.flags & ts.NodeFlags.Const) !== 0;
        if (isConstAlias) {
          const propertyName = declaration.propertyName !== undefined ? getMemberNameText(declaration.propertyName) : declaration.name.text;
          if (propertyName === FLATTEN_CREATE_METHOD_NAME) {
            seenDeclarations.add(declaration);
            const sourceTarget = variableDeclaration.initializer;
            const sourceClassInfo = getClassInfoFromExpression(sourceTarget);
            if (sourceClassInfo !== undefined && sourceClassInfo.decorated) {
              return { classInfo: sourceClassInfo, node: declaration.name };
            }
            return getFlattenCreateCallTargetInfo(
              ts.factory.createPropertyAccessExpression(cloneNode(sourceTarget), ts.factory.createIdentifier(FLATTEN_CREATE_METHOD_NAME)),
              seenDeclarations,
            );
          }
        }
      }
    }
    return undefined;
  }

  function getFlattenInitCallTargetInfo(expression) {
    const current = unwrapExpression(expression);
    if (ts.isPropertyAccessExpression(current) && current.name.text === FLATTEN_INIT_METHOD_NAME) {
      const classInfo = getClassInfoFromExpression(current.expression);
      return classInfo !== undefined && classInfo.decorated ? { classInfo, node: current.name, classExpression: current.expression } : undefined;
    }
    if (ts.isElementAccessExpression(current)
      && ts.isStringLiteral(current.argumentExpression)
      && current.argumentExpression.text === FLATTEN_INIT_METHOD_NAME) {
      const classInfo = getClassInfoFromExpression(current.expression);
      return classInfo !== undefined && classInfo.decorated ? { classInfo, node: current.argumentExpression, classExpression: current.expression } : undefined;
    }
    return undefined;
  }

  function expressionContainsFlattenCreateUsage(node, seenDeclarations = new Set()) {
    if (ts.isCallExpression(node) && isCanonicalFlattenApiReference(node.expression, FLATTEN_CREATE_API_NAME)) {
      return true;
    }
    if (ts.isIdentifier(node)) {
      const symbol = checker !== undefined ? checker.getSymbolAtLocation(node) : undefined;
      const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      if (declaration !== undefined && !seenDeclarations.has(declaration) && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
        const declarationList = declaration.parent;
        const isConstAlias = ts.isVariableDeclarationList(declarationList) && (declarationList.flags & ts.NodeFlags.Const) !== 0;
        if (isConstAlias) {
          seenDeclarations.add(declaration);
          return expressionContainsFlattenCreateUsage(declaration.initializer, seenDeclarations);
        }
      }
    }
    let found = false;
    ts.forEachChild(node, (child) => {
      if (found) {
        return;
      }
      if (ts.isExpression(child) && expressionContainsFlattenCreateUsage(child, seenDeclarations)) {
        found = true;
      }
    });
    return found;
  }

  function validateUnsupportedFlattenCreateMember(member, classNode) {
    if (ts.isPropertyDeclaration(member) && isStaticMember(member) && member.name !== undefined && getMemberNameText(member.name) === FLATTEN_CREATE_METHOD_NAME) {
      throwFlattenClassError(member, "FlattenClass static Create only supports method declaration form.");
    }
    if (ts.isPropertyDeclaration(member) && isStaticMember(member) && member.name !== undefined && getMemberNameText(member.name) === FLATTEN_INIT_METHOD_NAME) {
      throwFlattenClassError(member, "FlattenClass static Init only supports method declaration form.");
    }
    if (ts.isMethodDeclaration(member) && isStaticMember(member) && member.name !== undefined && getMemberNameText(member.name) === FLATTEN_CREATE_METHOD_NAME) {
      getSpecialFlattenCreateMethod(member, classNode);
      return;
    }
    if (ts.isMethodDeclaration(member) && isStaticMember(member) && member.name !== undefined && getMemberNameText(member.name) === FLATTEN_INIT_METHOD_NAME) {
      getSpecialFlattenInitMethod(member);
      return;
    }
    if ((ts.isMethodDeclaration(member) && member.body !== undefined && expressionContainsFlattenCreateUsage(member.body))
      || (ts.isPropertyDeclaration(member) && member.initializer !== undefined && expressionContainsFlattenCreateUsage(member.initializer))) {
      throwFlattenClassError(member, "FlattenCreate only supports direct return FlattenCreate(CurrentClass, init) inside static Create(init).");
    }
  }

  function sanitizeStaticPropertyDeclaration(member) {
    return ts.setOriginalNode(
      ts.factory.updatePropertyDeclaration(
        cloneNode(member),
        getModifiersPreservingOrdinaryDecorators(member),
        cloneNode(member.name),
        member.questionToken !== undefined ? cloneNode(member.questionToken) : (member.exclamationToken !== undefined ? cloneNode(member.exclamationToken) : undefined),
        member.type !== undefined ? cloneNode(member.type) : undefined,
        member.initializer !== undefined ? ts.visitNode(cloneNode(member.initializer), visitNode) : undefined,
      ),
      member,
    );
  }

  function createFlattenInstanceDeclaration(instanceName, valueName, valueTypeNode) {
    return ts.factory.createVariableStatement(
      undefined,
      ts.factory.createVariableDeclarationList([
        ts.factory.createVariableDeclaration(
          instanceName,
          undefined,
          undefined,
          ts.factory.createAsExpression(
            ts.factory.createAsExpression(valueName, ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)),
            cloneNode(valueTypeNode),
          ),
        ),
      ], ts.NodeFlags.Const),
    );
  }

  function createInitCallStatements(className, instanceName, info) {
    const initTarget = getSelectedFlattenInitTarget(info, className);
    if (initTarget === undefined) {
      return [];
    }
    const initAccess = initTarget.kind === "direct"
      ? createPropertyNameAccessFromNode(initTarget.ownerExpression, initTarget.method.name)
      : createFlattenInitDispatchPropertyAccess(initTarget.ownerExpression);
    return [ts.factory.createExpressionStatement(ts.factory.createCallExpression(
      initAccess,
      undefined,
      [instanceName],
    ))];
  }

  function createJsFlattenSeedBrandAssertStatements(valueName) {
    needsFlattenAssertHelper = true;
    const protoName = ts.factory.createIdentifier("proto");
    const brandName = ts.factory.createIdentifier("brand");
    return [
      ts.factory.createVariableStatement(
        undefined,
        ts.factory.createVariableDeclarationList([
          ts.factory.createVariableDeclaration(
            protoName,
            undefined,
            undefined,
            ts.factory.createCallExpression(
              ts.factory.createPropertyAccessExpression(ts.factory.createIdentifier("Object"), ts.factory.createIdentifier("getPrototypeOf")),
              undefined,
              [valueName],
            ),
          ),
        ], ts.NodeFlags.Const),
      ),
      ts.factory.createVariableStatement(
        undefined,
        ts.factory.createVariableDeclarationList([
          ts.factory.createVariableDeclaration(
            brandName,
            undefined,
            undefined,
            ts.factory.createConditionalExpression(
              ts.factory.createBinaryExpression(
                ts.factory.createBinaryExpression(protoName, ts.factory.createToken(ts.SyntaxKind.ExclamationEqualsEqualsToken), ts.factory.createNull()),
                ts.factory.createToken(ts.SyntaxKind.AmpersandAmpersandToken),
                ts.factory.createBinaryExpression(
                  ts.factory.createTypeOfExpression(protoName),
                  ts.factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
                  ts.factory.createStringLiteral("object"),
                ),
              ),
              ts.factory.createToken(ts.SyntaxKind.QuestionToken),
              createFlattenIsAPropertyAccess(protoName),
              ts.factory.createToken(ts.SyntaxKind.ColonToken),
              ts.factory.createIdentifier("undefined"),
            ),
          ),
        ], ts.NodeFlags.Const),
      ),
      ts.factory.createExpressionStatement(
        ts.factory.createCallExpression(ts.factory.createIdentifier(FLATTEN_ASSERT_RUNTIME_HELPER_NAME), undefined, [
          ts.factory.createBinaryExpression(brandName, ts.factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken), ts.factory.createIdentifier("undefined")),
          ts.factory.createStringLiteral("FlattenCreate seed must not already be a FlattenClass instance."),
        ]),
      ),
    ];
  }

  function createRobloxFlattenSeedBrandAssertStatements(valueName) {
    const metatableName = ts.factory.createIdentifier("metatable");
    const brandName = ts.factory.createIdentifier("brand");
    return [
      ts.factory.createVariableStatement(
        undefined,
        ts.factory.createVariableDeclarationList([
          ts.factory.createVariableDeclaration(
            metatableName,
            undefined,
            undefined,
            ts.factory.createCallExpression(ts.factory.createIdentifier("getmetatable"), undefined, [ts.factory.createAsExpression(valueName, ts.factory.createKeywordTypeNode(ts.SyntaxKind.ObjectKeyword))]),
          ),
        ], ts.NodeFlags.Const),
      ),
      ts.factory.createVariableStatement(
        undefined,
        ts.factory.createVariableDeclarationList([
          ts.factory.createVariableDeclaration(
            brandName,
            undefined,
            undefined,
            ts.factory.createConditionalExpression(
              ts.factory.createCallExpression(ts.factory.createIdentifier("typeIs"), undefined, [metatableName, ts.factory.createStringLiteral("table")]),
              ts.factory.createToken(ts.SyntaxKind.QuestionToken),
              createFlattenIsAPropertyAccess(metatableName),
              ts.factory.createToken(ts.SyntaxKind.ColonToken),
              ts.factory.createIdentifier("undefined"),
            ),
          ),
        ], ts.NodeFlags.Const),
      ),
      ts.factory.createExpressionStatement(
        ts.factory.createCallExpression(ts.factory.createIdentifier("assert"), undefined, [
          ts.factory.createBinaryExpression(brandName, ts.factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken), ts.factory.createIdentifier("undefined")),
          ts.factory.createStringLiteral("FlattenCreate seed must not already be a FlattenClass instance."),
        ]),
      ),
    ];
  }

  function createJsFlattenCreateBody(className, initName, info, valueTypeNode) {
    const valueName = markFlattenSyntheticLocal(ts.factory.createIdentifier("value"));
    const instanceName = markFlattenSyntheticLocal(ts.factory.createIdentifier("instance"));
    return ts.factory.createBlock([
        ts.factory.createVariableStatement(
          undefined,
          ts.factory.createVariableDeclarationList([
            ts.factory.createVariableDeclaration(
              valueName,
              undefined,
              undefined,
              ts.factory.createBinaryExpression(initName, ts.factory.createToken(ts.SyntaxKind.QuestionQuestionToken), ts.factory.createObjectLiteralExpression([], false)),
            ),
          ], ts.NodeFlags.Const),
        ),
        ...createJsFlattenSeedBrandAssertStatements(valueName),
        ...createFlattenDefaultValueInitCallStatements(valueName, info, className),
        ts.factory.createExpressionStatement(
          ts.factory.createCallExpression(
            ts.factory.createPropertyAccessExpression(ts.factory.createIdentifier("Object"), ts.factory.createIdentifier("setPrototypeOf")),
            undefined,
            [valueName, createInstanceStorageExpression(className)],
          ),
        ),
        createFlattenInstanceDeclaration(instanceName, valueName, valueTypeNode),
        ...createInitCallStatements(className, instanceName, info),
        ts.factory.createReturnStatement(instanceName),
      ], true);
  }

  function createRobloxFlattenCreateBody(className, initName, info, valueTypeNode) {
    const valueName = markFlattenSyntheticLocal(ts.factory.createIdentifier("value"));
    const instanceName = markFlattenSyntheticLocal(ts.factory.createIdentifier("instance"));
    return ts.factory.createBlock([
        ts.factory.createVariableStatement(
          undefined,
          ts.factory.createVariableDeclarationList([
            ts.factory.createVariableDeclaration(
              valueName,
              undefined,
              undefined,
              ts.factory.createBinaryExpression(initName, ts.factory.createToken(ts.SyntaxKind.QuestionQuestionToken), ts.factory.createObjectLiteralExpression([], false)),
            ),
          ], ts.NodeFlags.Const),
        ),
        ...createRobloxFlattenSeedBrandAssertStatements(valueName),
        ...createFlattenDefaultValueInitCallStatements(valueName, info, className),
        ts.factory.createExpressionStatement(
          ts.factory.createCallExpression(ts.factory.createIdentifier("setmetatable"), undefined, [
            ts.factory.createAsExpression(valueName, ts.factory.createKeywordTypeNode(ts.SyntaxKind.ObjectKeyword)),
            ts.factory.createAsExpression(
              cloneNode(className),
              ts.factory.createTypeReferenceNode(ts.factory.createIdentifier("LuaMetatable"), [ts.factory.createKeywordTypeNode(ts.SyntaxKind.ObjectKeyword)]),
            ),
          ]),
        ),
        createFlattenInstanceDeclaration(instanceName, valueName, valueTypeNode),
        ...createInitCallStatements(className, instanceName, info),
        ts.factory.createReturnStatement(instanceName),
      ], true);
  }

  function createFlattenCreateBody(className, initName, info, valueTypeNode) {
    return target === "js"
      ? createJsFlattenCreateBody(className, initName, info, valueTypeNode)
      : createRobloxFlattenCreateBody(className, initName, info, valueTypeNode);
  }

  function sanitizeFlattenCreateMethodDeclaration(member, className, info) {
    const parameter = member.parameters[0];
    const valueTypeNode = member.type !== undefined ? cloneNode(member.type) : ts.factory.createTypeReferenceNode(cloneNode(className), undefined);
    return ts.setOriginalNode(
      ts.factory.updateMethodDeclaration(
        cloneNode(member),
        getModifiersPreservingInlineDecorators(member),
        member.asteriskToken,
        cloneNode(member.name),
        member.questionToken,
        cloneNodeArray(member.typeParameters),
        cloneNodeArray(member.parameters),
        member.type !== undefined ? cloneNode(member.type) : undefined,
        createFlattenCreateBody(className, cloneNode(parameter.name), info, valueTypeNode),
      ),
      member,
    );
  }

  function sanitizeFlattenInitMethodDeclaration(member) {
    if (target !== "roblox") {
      return sanitizeMethodDeclaration(member);
    }
    const [parameter] = member.parameters;
    const nextParameterName = ts.factory.createIdentifier("value");
    const parameterSymbol = ts.isIdentifier(parameter.name) ? getImmediateResolvedSymbol(parameter.name) : undefined;
    const nextBody = member.body !== undefined
      ? ts.visitNode(renameResolvedIdentifierReferences(cloneNode(member.body), parameterSymbol, nextParameterName.text), visitNode)
      : undefined;
    const nextParameter = ts.factory.updateParameterDeclaration(
      cloneNode(parameter),
      parameter.modifiers,
      parameter.dotDotDotToken,
      nextParameterName,
      parameter.questionToken,
      parameter.type !== undefined ? cloneNode(parameter.type) : undefined,
      parameter.initializer !== undefined ? cloneNode(parameter.initializer) : undefined,
    );
    return ts.setOriginalNode(
      ts.factory.updateMethodDeclaration(
        cloneNode(member),
        getModifiersPreservingInlineDecorators(member),
        member.asteriskToken,
        cloneNode(member.name),
        member.questionToken,
        cloneNodeArray(member.typeParameters),
        [nextParameter],
        member.type !== undefined ? cloneNode(member.type) : undefined,
        nextBody,
      ),
      member,
    );
  }

  function sanitizeMethodDeclaration(member) {
    return ts.setOriginalNode(
      ts.factory.updateMethodDeclaration(
        cloneNode(member),
        getModifiersPreservingOrdinaryDecorators(member),
        member.asteriskToken,
        cloneNode(member.name),
        member.questionToken,
        cloneNodeArray(member.typeParameters),
        cloneNodeArray(member.parameters),
        member.type !== undefined ? cloneNode(member.type) : undefined,
        member.body !== undefined ? ts.visitNode(cloneNode(member.body), visitNode) : undefined,
      ),
      member,
    );
  }

  function createJsFlattenAssertHelperDeclaration() {
    const conditionName = ts.factory.createIdentifier("condition");
    const messageName = ts.factory.createIdentifier("message");
    return ts.factory.createFunctionDeclaration(
      undefined,
      undefined,
      ts.factory.createIdentifier(FLATTEN_ASSERT_RUNTIME_HELPER_NAME),
      undefined,
      [
        ts.factory.createParameterDeclaration(undefined, undefined, conditionName, undefined, ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword), undefined),
        ts.factory.createParameterDeclaration(undefined, undefined, messageName, undefined, ts.factory.createKeywordTypeNode(ts.SyntaxKind.StringKeyword), undefined),
      ],
      undefined,
      ts.factory.createBlock([
        ts.factory.createIfStatement(
          ts.factory.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, conditionName),
          ts.factory.createBlock([
            ts.factory.createThrowStatement(
              ts.factory.createNewExpression(ts.factory.createIdentifier("Error"), undefined, [messageName]),
            ),
          ], true),
          undefined,
        ),
      ], true),
    );
  }

  function createFlattenIsAPropertyAccess(targetExpression) {
    return target === "js"
      ? createPropertyNameAccessFromText(targetExpression, FLATTEN_IS_A_PROPERTY_NAME)
      : createRobloxPropertyAccessFromText(targetExpression, FLATTEN_IS_A_PROPERTY_NAME);
  }

  function createFlattenInitDispatchPropertyAccess(targetExpression) {
    return target === "js"
      ? createPropertyNameAccessFromText(targetExpression, FLATTEN_INIT_DISPATCH_PROPERTY_NAME)
      : createRobloxFunctionPropertyAccess(targetExpression, FLATTEN_INIT_DISPATCH_PROPERTY_NAME, [
        ts.factory.createParameterDeclaration(
          undefined,
          undefined,
          ts.factory.createIdentifier("value"),
          undefined,
          ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword),
          undefined,
        ),
      ]);
  }

  function createFlattenIsAKeyExpression(expression) {
    return ts.factory.createAsExpression(
      ts.factory.createAsExpression(cloneNode(expression), ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)),
      ts.factory.createKeywordTypeNode(ts.SyntaxKind.StringKeyword),
    );
  }

  function createFlattenIsATableTypeNode() {
    return ts.factory.createTypeLiteralNode([
      ts.factory.createIndexSignature(
        undefined,
        [ts.factory.createParameterDeclaration(undefined, undefined, ts.factory.createIdentifier("key"), undefined, ts.factory.createKeywordTypeNode(ts.SyntaxKind.StringKeyword), undefined)],
        ts.factory.createUnionTypeNode([
          ts.factory.createKeywordTypeNode(ts.SyntaxKind.BooleanKeyword),
          ts.factory.createKeywordTypeNode(ts.SyntaxKind.UndefinedKeyword),
        ]),
      ),
    ]);
  }

  function createFlattenIsATableCast(expression) {
    return ts.factory.createAsExpression(
      ts.factory.createAsExpression(expression, ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)),
      createFlattenIsATableTypeNode(),
    );
  }

  function createFlattenIsATableEntryAccess(targetExpression, keyExpression) {
    return ts.factory.createElementAccessExpression(
      createFlattenIsATableCast(targetExpression),
      createFlattenIsAKeyExpression(keyExpression),
    );
  }

  function createFlattenMetadataStatements(className, info, includeOwnIdentity = true) {
    const tempName = ts.factory.createUniqueName("__flatten_is_a");
    const ownInitMethod = getOwnSpecialInitMethod(info);
    const baseInfo = info.baseInfo !== undefined && info.baseInfo.decorated ? info.baseInfo : undefined;
    const inheritedInitDispatch = ownInitMethod === undefined && baseInfo !== undefined && hasFlattenedSpecialInit(baseInfo);
    if (target === "js") {
      const prototypeExpression = createInstanceStorageExpression(className);
      const initializer = info.baseRuntimeExpression !== undefined
        ? ts.factory.createNewExpression(ts.factory.createIdentifier("Set"), undefined, [createFlattenIsAPropertyAccess(createBaseInstanceStorageExpression(info.baseRuntimeExpression))])
        : ts.factory.createNewExpression(ts.factory.createIdentifier("Set"), undefined, [ts.factory.createArrayLiteralExpression([cloneNode(className)], false)]);
      const statements = [
        ts.factory.createVariableStatement(
          undefined,
          ts.factory.createVariableDeclarationList([
            ts.factory.createVariableDeclaration(tempName, undefined, undefined, initializer),
          ], ts.NodeFlags.Const),
        ),
      ];
      if (info.baseRuntimeExpression !== undefined && includeOwnIdentity) {
        statements.push(ts.factory.createExpressionStatement(
          ts.factory.createCallExpression(
            ts.factory.createPropertyAccessExpression(tempName, ts.factory.createIdentifier("add")),
            undefined,
            [cloneNode(className)],
          ),
        ));
      }
      statements.push(ts.factory.createExpressionStatement(
        ts.factory.createAssignment(createFlattenIsAPropertyAccess(prototypeExpression), tempName),
      ));
      if (ownInitMethod !== undefined || inheritedInitDispatch) {
        statements.push(ts.factory.createExpressionStatement(
          ts.factory.createAssignment(
            createFlattenInitDispatchPropertyAccess(cloneNode(className)),
            ownInitMethod !== undefined
              ? createFlattenInitDispatchWrapper(className, ownInitMethod)
              : createFlattenInitDispatchPropertyAccess(cloneNode(info.baseRuntimeExpression)),
          ),
        ));
      }
      return statements;
    }

    const initializer = info.baseRuntimeExpression !== undefined
      ? ts.factory.createCallExpression(
        ts.factory.createPropertyAccessExpression(ts.factory.createIdentifier("table"), ts.factory.createIdentifier("clone")),
        undefined,
        [ts.factory.createAsExpression(createFlattenIsAPropertyAccess(cloneNode(info.baseRuntimeExpression)), ts.factory.createKeywordTypeNode(ts.SyntaxKind.ObjectKeyword))],
      )
      : ts.factory.createObjectLiteralExpression([], false);
    const statements = [
      ts.factory.createVariableStatement(
        undefined,
        ts.factory.createVariableDeclarationList([
          ts.factory.createVariableDeclaration(tempName, undefined, undefined, initializer),
        ], ts.NodeFlags.Const),
      ),
      ...(includeOwnIdentity
        ? [ts.factory.createExpressionStatement(
          ts.factory.createAssignment(
            createFlattenIsATableEntryAccess(tempName, className),
            ts.factory.createTrue(),
          ),
        )]
        : []),
      ts.factory.createExpressionStatement(
        ts.factory.createAssignment(createFlattenIsAPropertyAccess(cloneNode(className)), tempName),
      ),
    ];
    if (ownInitMethod !== undefined || inheritedInitDispatch) {
      statements.push(ts.factory.createExpressionStatement(
        ts.factory.createAssignment(
          createFlattenInitDispatchPropertyAccess(cloneNode(className)),
          ownInitMethod !== undefined
            ? createFlattenInitDispatchWrapper(className, ownInitMethod)
            : createFlattenInitDispatchPropertyAccess(cloneNode(info.baseRuntimeExpression)),
        ),
      ));
    }
    return statements;
  }

  function createJsFlattenInstanceofHelperDeclaration() {
    const valueName = ts.factory.createIdentifier("value");
    const targetName = ts.factory.createIdentifier("target");
    const protoName = ts.factory.createIdentifier("proto");
    const isAName = ts.factory.createIdentifier("isA");
    const targetTypeName = ts.factory.createIdentifier("TTarget");
    return ts.factory.createFunctionDeclaration(
      undefined,
      undefined,
      ts.factory.createIdentifier(FLATTEN_INSTANCEOF_RUNTIME_HELPER_NAME),
      [
        ts.factory.createTypeParameterDeclaration(
          undefined,
          targetTypeName,
          ts.factory.createTypeLiteralNode([
            ts.factory.createPropertySignature(undefined, ts.factory.createIdentifier("prototype"), undefined, ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)),
          ]),
          undefined,
        ),
      ],
      [
        ts.factory.createParameterDeclaration(undefined, undefined, valueName, undefined, ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword), undefined),
        ts.factory.createParameterDeclaration(undefined, undefined, targetName, undefined, ts.factory.createTypeReferenceNode(targetTypeName, undefined), undefined),
      ],
      ts.factory.createTypePredicateNode(
        undefined,
        valueName,
        ts.factory.createIndexedAccessTypeNode(ts.factory.createTypeReferenceNode(targetTypeName, undefined), ts.factory.createLiteralTypeNode(ts.factory.createStringLiteral("prototype"))),
      ),
      ts.factory.createBlock([
        ts.factory.createIfStatement(
          ts.factory.createBinaryExpression(
            ts.factory.createBinaryExpression(
              ts.factory.createTypeOfExpression(valueName),
              ts.factory.createToken(ts.SyntaxKind.ExclamationEqualsEqualsToken),
              ts.factory.createStringLiteral("object"),
            ),
            ts.factory.createToken(ts.SyntaxKind.BarBarToken),
            ts.factory.createBinaryExpression(
              valueName,
              ts.factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
              ts.factory.createNull(),
            ),
          ),
          ts.factory.createBlock([ts.factory.createReturnStatement(ts.factory.createFalse())], true),
          undefined,
        ),
        ts.factory.createVariableStatement(
          undefined,
          ts.factory.createVariableDeclarationList([
            ts.factory.createVariableDeclaration(
              protoName,
              undefined,
              undefined,
              ts.factory.createCallExpression(
                ts.factory.createPropertyAccessExpression(ts.factory.createIdentifier("Object"), ts.factory.createIdentifier("getPrototypeOf")),
                undefined,
                [valueName],
              ),
            ),
          ], ts.NodeFlags.Const),
        ),
        ts.factory.createIfStatement(
          ts.factory.createBinaryExpression(
            ts.factory.createBinaryExpression(
              protoName,
              ts.factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
              ts.factory.createIdentifier("undefined"),
            ),
            ts.factory.createToken(ts.SyntaxKind.BarBarToken),
            ts.factory.createBinaryExpression(
              protoName,
              ts.factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
              ts.factory.createNull(),
            ),
          ),
          ts.factory.createBlock([ts.factory.createReturnStatement(ts.factory.createFalse())], true),
          undefined,
        ),
        ts.factory.createVariableStatement(
          undefined,
          ts.factory.createVariableDeclarationList([
            ts.factory.createVariableDeclaration(isAName, undefined, undefined, createFlattenIsAPropertyAccess(protoName)),
          ], ts.NodeFlags.Const),
        ),
        ts.factory.createReturnStatement(
          ts.factory.createBinaryExpression(
            ts.factory.createBinaryExpression(
              isAName,
              ts.factory.createToken(ts.SyntaxKind.InstanceOfKeyword),
              ts.factory.createIdentifier("Set"),
            ),
            ts.factory.createToken(ts.SyntaxKind.AmpersandAmpersandToken),
            ts.factory.createCallExpression(
              ts.factory.createPropertyAccessExpression(isAName, ts.factory.createIdentifier("has")),
              undefined,
              [targetName],
            ),
          ),
        ),
      ], true),
    );
  }

  function createRobloxFlattenInstanceofHelperDeclaration() {
    const valueName = ts.factory.createIdentifier("value");
    const targetName = ts.factory.createIdentifier("target");
    const metatableName = ts.factory.createIdentifier("metatableValue");
    const isAName = ts.factory.createIdentifier("isA");
    const targetTypeName = ts.factory.createIdentifier("TTarget");
    return ts.factory.createFunctionDeclaration(
      undefined,
      undefined,
      ts.factory.createIdentifier(FLATTEN_INSTANCEOF_RUNTIME_HELPER_NAME),
      [
        ts.factory.createTypeParameterDeclaration(
          undefined,
          targetTypeName,
          ts.factory.createTypeLiteralNode([
            ts.factory.createPropertySignature(undefined, ts.factory.createIdentifier("prototype"), undefined, ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword)),
          ]),
          undefined,
        ),
      ],
      [
        ts.factory.createParameterDeclaration(undefined, undefined, valueName, undefined, ts.factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword), undefined),
        ts.factory.createParameterDeclaration(undefined, undefined, targetName, undefined, ts.factory.createTypeReferenceNode(targetTypeName, undefined), undefined),
      ],
      ts.factory.createTypePredicateNode(
        undefined,
        valueName,
        ts.factory.createIndexedAccessTypeNode(ts.factory.createTypeReferenceNode(targetTypeName, undefined), ts.factory.createLiteralTypeNode(ts.factory.createStringLiteral("prototype"))),
      ),
      ts.factory.createBlock([
        ts.factory.createIfStatement(
          ts.factory.createPrefixUnaryExpression(
            ts.SyntaxKind.ExclamationToken,
            ts.factory.createCallExpression(ts.factory.createIdentifier("typeIs"), undefined, [valueName, ts.factory.createStringLiteral("table")]),
          ),
          ts.factory.createBlock([ts.factory.createReturnStatement(ts.factory.createFalse())], true),
          undefined,
        ),
        ts.factory.createVariableStatement(
          undefined,
          ts.factory.createVariableDeclarationList([
            ts.factory.createVariableDeclaration(
              metatableName,
              undefined,
              undefined,
              ts.factory.createCallExpression(ts.factory.createIdentifier("getmetatable"), undefined, [ts.factory.createAsExpression(valueName, ts.factory.createKeywordTypeNode(ts.SyntaxKind.ObjectKeyword))]),
            ),
          ], ts.NodeFlags.Const),
        ),
        ts.factory.createIfStatement(
          ts.factory.createPrefixUnaryExpression(
            ts.SyntaxKind.ExclamationToken,
            ts.factory.createCallExpression(ts.factory.createIdentifier("typeIs"), undefined, [metatableName, ts.factory.createStringLiteral("table")]),
          ),
          ts.factory.createBlock([ts.factory.createReturnStatement(ts.factory.createFalse())], true),
          undefined,
        ),
        ts.factory.createVariableStatement(
          undefined,
          ts.factory.createVariableDeclarationList([
            ts.factory.createVariableDeclaration(isAName, undefined, undefined, createFlattenIsAPropertyAccess(metatableName)),
          ], ts.NodeFlags.Const),
        ),
        ts.factory.createReturnStatement(
          ts.factory.createBinaryExpression(
            ts.factory.createCallExpression(ts.factory.createIdentifier("typeIs"), undefined, [isAName, ts.factory.createStringLiteral("table")]),
            ts.factory.createToken(ts.SyntaxKind.AmpersandAmpersandToken),
            ts.factory.createBinaryExpression(
              createFlattenIsATableEntryAccess(isAName, targetName),
              ts.factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
              ts.factory.createTrue(),
            ),
          ),
        ),
      ], true),
    );
  }

  function createFlattenInstanceofHelperDeclaration() {
    return target === "js" ? createJsFlattenInstanceofHelperDeclaration() : createRobloxFlattenInstanceofHelperDeclaration();
  }

  function collectOwnFlattenMemberNames(node) {
    const ownInstanceFieldNames = new Set();
    const ownInstanceMethodNames = new Set();
    const ownStaticNames = new Set();
    const finalInstanceFieldNames = new Set();
    const finalInstanceFieldDeclarationNames = new Set();
    const finalInstanceMethodNames = new Set();

    for (const member of node.members) {
      if (member.name === undefined) {
        continue;
      }
      const memberName = getMemberNameText(member.name);
      if (memberName === undefined) {
        continue;
      }
      if (ts.isPropertyDeclaration(member)) {
        if (isStaticMember(member)) {
          ownStaticNames.add(memberName);
        } else {
          finalInstanceFieldDeclarationNames.add(memberName);
          if (!hasDeclareModifier(member)) {
            ownInstanceFieldNames.add(memberName);
            finalInstanceFieldNames.add(memberName);
          }
        }
        continue;
      }
      if (ts.isMethodDeclaration(member)) {
        if (isStaticMember(member)) {
          if (!isSpecialFlattenCreateMethod(member, node)) {
            ownStaticNames.add(memberName);
          }
        } else {
          ownInstanceMethodNames.add(memberName);
          finalInstanceMethodNames.add(memberName);
        }
      }
    }

    return {
      ownInstanceFieldNames,
      ownInstanceMethodNames,
      ownStaticNames,
      finalInstanceFieldNames,
      finalInstanceFieldDeclarationNames,
      finalInstanceMethodNames,
    };
  }

  function createFlattenPostStatements(className, info, ownNames, includeOwnIdentity = true, inheritedOwnDefaultEntries = []) {
    const statements = [
      ...createInheritedInstanceDefaultAssignments(className, info, ownNames.ownInstanceFieldNames),
    ];
    if (info.synthetic !== true) {
      for (const member of info.node.members) {
        if (!isSupportedInstanceProperty(member) || member.name === undefined) {
          continue;
        }
        const assignmentStatement = createOwnInstanceDefaultAssignment(className, member);
        if (assignmentStatement !== undefined) {
          statements.push(assignmentStatement);
        }
      }
    }
    statements.push(
      ...createJsRuntimeChainBreakStatements(className, info),
      ...createInstanceMethodAliasAssignments(className, info, ownNames.ownInstanceMethodNames),
      ...createStaticAliasAssignments(className, info, ownNames.ownStaticNames),
      ...createFlattenMetadataStatements(className, info, includeOwnIdentity),
    );
    statements.push(...createInheritedDefaultHelperAliases(className, info));
    const ownDefaultValueInitAssignment = info.synthetic === true ? undefined : createFlattenOwnDefaultValueInitAssignment(className, info.node, inheritedOwnDefaultEntries);
    if (ownDefaultValueInitAssignment !== undefined) {
      statements.push(ownDefaultValueInitAssignment);
    }
    const defaultValueInitAssignment = createFlattenDefaultValueInitAssignment(className, info, className);
    if (defaultValueInitAssignment !== undefined) {
      statements.push(defaultValueInitAssignment);
    }
    return statements;
  }

  function transformMixinLayerClassDeclaration(node) {
    const nextClass = ts.factory.updateClassDeclaration(
      node,
      getModifiersWithoutDecorators(node),
      node.name,
      node.typeParameters,
      node.heritageClauses,
      node.members.map((member) => ts.visitEachChild(member, visitNode, context)),
    );
    if (node.name === undefined) {
      return nextClass;
    }
    const intrinsicBase = getFlattenBaseChainFromExpression(getBaseExpression(node));
    if (intrinsicBase !== undefined) {
      // 基类引用和 import 留在 factory 的词法作用域，不能搬到 application 文件。
      const info = { ...getClassInfo(node), synthetic: false };
      const inheritedEntries = getFlattenedCtorFieldEntries(info.baseInfo, info.baseRuntimeExpression);
      return [nextClass, ...createFlattenPostStatements(node.name, info, collectOwnFlattenMemberNames(node), false, inheritedEntries)];
    }
    const statements = [nextClass];
    for (const member of node.members) {
      if (!isSupportedInstanceProperty(member) || member.name === undefined) {
        continue;
      }
      const assignmentStatement = createOwnInstanceDefaultAssignment(node.name, member);
      if (assignmentStatement !== undefined) {
        statements.push(assignmentStatement);
      }
    }
    const ownDefaultValueInitAssignment = createFlattenOwnDefaultValueInitAssignment(node.name, node);
    if (ownDefaultValueInitAssignment !== undefined) {
      statements.push(ownDefaultValueInitAssignment);
    }
    return statements;
  }

  function createMixinApplicationLayerName(finalClassName, index) {
    return ts.factory.createIdentifier("__flatten_" + finalClassName.text + "_mixin_" + index);
  }

  function createMixinApplicationLayerDeclaration(aliasName, layer, baseRuntimeExpression) {
    const callExpression = ts.factory.createCallExpression(
      cloneNode(layer.factoryExpression),
      layer.typeArguments !== undefined ? cloneNodeArray(layer.typeArguments) : undefined,
      layer.usesDefaultBase && isIntrinsicMixinLayer(layer) ? [] : [cloneNode(baseRuntimeExpression)],
    );
    return ts.factory.createVariableStatement(
      undefined,
      ts.factory.createVariableDeclarationList([
        ts.factory.createVariableDeclaration(cloneNode(aliasName), undefined, undefined, callExpression),
      ], ts.NodeFlags.Const),
    );
  }

  function createMixinApplicationLayerBase(layer, fallbackBaseInfo, fallbackBaseRuntimeExpression) {
    const baseExpression = getBaseExpression(layer.node);
    if (baseExpression === undefined) {
      return { baseInfo: fallbackBaseInfo, baseRuntimeExpression: fallbackBaseRuntimeExpression };
    }

    const parameter = layer.method.parameters[0];
    const unwrappedBaseExpression = unwrapExpression(baseExpression);
    const extendsBaseParameter = ts.isIdentifier(unwrappedBaseExpression)
      && ts.isIdentifier(parameter.name)
      && unwrappedBaseExpression.text === parameter.name.text;
    if (extendsBaseParameter) {
      return { baseInfo: fallbackBaseInfo, baseRuntimeExpression: fallbackBaseRuntimeExpression };
    }

    const intrinsicBaseChain = getFlattenBaseChainFromExpression(baseExpression);
    if (intrinsicBaseChain !== undefined && intrinsicBaseChain.baseInfo !== undefined && intrinsicBaseChain.baseInfo.decorated) {
      return {
        baseInfo: intrinsicBaseChain.baseInfo,
        baseRuntimeExpression: intrinsicBaseChain.baseRuntimeExpression,
      };
    }

    throwFlattenClassError(layer.node, "mixin layer class base must resolve to the mixin method base parameter or a FlattenClass intrinsic base.");
  }

  function isIntrinsicMixinLayer(layer) {
    return getFlattenBaseChainFromExpression(getBaseExpression(layer.node)) !== undefined;
  }

  function createMixinApplicationLayerInfo(layer, baseInfo, baseRuntimeExpression) {
    const layerBase = createMixinApplicationLayerBase(layer, baseInfo, baseRuntimeExpression);
    return {
      node: layer.node,
      decorated: true,
      baseExpression: getBaseExpression(layer.node),
      baseRuntimeExpression: layerBase.baseRuntimeExpression,
      baseDeclaration: layerBase.baseInfo?.node,
      baseInfo: layerBase.baseInfo,
      mixinLayers: [],
      synthetic: true,
      materializedInFactory: isIntrinsicMixinLayer(layer),
    };
  }

  function createMixinApplicationLayerMaterializationStatements(finalClassName, info) {
    if (info.mixinLayers.length === 0 || info.baseInfo === undefined || info.baseRuntimeExpression === undefined) {
      return { statements: [], info, forcedBaseRuntimeExpression: false, ownDefaultEntries: [] };
    }

    const statements = [];
    const ownDefaultEntriesByMemberName = new Map();
    let currentBaseInfo = info.baseInfo;
    let currentBaseRuntimeExpression = info.baseRuntimeExpression;
    for (let index = 0; index < info.mixinLayers.length; index++) {
      const layer = info.mixinLayers[index];
      const aliasName = createMixinApplicationLayerName(finalClassName, index);
      const sourceFile = info.node.getSourceFile();
      if (hasRuntimeTopLevelBindingNamed(sourceFile, aliasName.text)) {
        throwFlattenClassError(info.node, "FlattenClass generated mixin application layer name " + aliasName.text + " conflicts with an existing top-level runtime binding.");
      }
      const intrinsic = isIntrinsicMixinLayer(layer);
      if (!(intrinsic && layer.usesDefaultBase) && expressionContainsIdentifier(currentBaseRuntimeExpression, FLATTEN_EMPTY_OBJECT_NAME)) {
        needsFlattenEmptyObjectImport = true;
      }
      statements.push(createMixinApplicationLayerDeclaration(aliasName, layer, currentBaseRuntimeExpression));
      const layerInfo = createMixinApplicationLayerInfo(layer, currentBaseInfo, currentBaseRuntimeExpression);
      if (intrinsic) {
        collectFlattenedCtorFieldEntries(ownDefaultEntriesByMemberName, layerInfo, aliasName);
      } else {
        statements.push(...createFlattenPostStatements(aliasName, layerInfo, collectOwnFlattenMemberNames(layer.node), false));
        collectCtorFieldEntriesFromClassNode(ownDefaultEntriesByMemberName, layer.node, aliasName);
      }
      currentBaseInfo = layerInfo;
      currentBaseRuntimeExpression = aliasName;
    }

    return {
      statements,
      info: {
        ...info,
        baseRuntimeExpression: currentBaseRuntimeExpression,
        baseDeclaration: currentBaseInfo.node,
        baseInfo: currentBaseInfo,
        mixinLayers: [],
      },
      forcedBaseRuntimeExpression: true,
      ownDefaultEntries: [...ownDefaultEntriesByMemberName.values()],
    };
  }

  function transformTopLevelClassDeclaration(node) {
    const info = getClassInfo(node);
    validateFlattenClassContract(info);

    if (!info.decorated) {
      const nextHeritageClauses = node.heritageClauses?.map((clause) => ts.visitNode(clause, visitNode));
      return {
        statements: [ts.factory.updateClassDeclaration(node, getModifiersWithoutDecorators(node), node.name, node.typeParameters, nextHeritageClauses, sanitizeNonFlattenClassMembers(node.members))],
      };
    }

    const materialized = createMixinApplicationLayerMaterializationStatements(node.name, info);
    const effectiveInfo = materialized.info;
    validateFlattenSuperTargets(node, effectiveInfo);
    const nextMembers = [];
    const ownNames = collectOwnFlattenMemberNames(node);

    const baseInfo = effectiveInfo.baseInfo !== undefined && effectiveInfo.baseInfo.decorated ? effectiveInfo.baseInfo : undefined;
    const hasBaseClass = node.heritageClauses !== undefined && node.heritageClauses.length > 0;
    if (!hasBaseClass) {
      nextMembers.push(createSyntheticFlattenConstructorDeclaration());
    }
    for (const member of getSelectedCurrentMixinInstanceFieldDeclarationMembers(effectiveInfo, ownNames.finalInstanceFieldDeclarationNames)) {
      nextMembers.push(createDeclareInstancePropertyDeclaration(member));
    }
    for (const member of getSelectedCurrentMixinInstanceMethodMembers(effectiveInfo, ownNames.finalInstanceMethodNames)) {
      nextMembers.push(sanitizeMixinInstanceMethodDeclaration(member));
    }

    for (const member of node.members) {
      validateUnsupportedFlattenCreateMember(member, node);
      if (ts.isPropertyDeclaration(member)) {
        if (isStaticMember(member)) {
          nextMembers.push(sanitizeStaticPropertyDeclaration(member));
        } else {
          nextMembers.push(createDeclareInstancePropertyDeclaration(member));
        }
        continue;
      }
      if (ts.isMethodDeclaration(member)) {
        const isFlattenCreateMethod = isSpecialFlattenCreateMethod(member, node);
        const isFlattenInitMethod = getSpecialFlattenInitMethod(member) !== undefined;
        if (isFlattenCreateMethod) {
          nextMembers.push(sanitizeFlattenCreateMethodDeclaration(member, node.name, effectiveInfo));
        } else if (isFlattenInitMethod) {
          nextMembers.push(sanitizeFlattenInitMethodDeclaration(member));
        } else {
          nextMembers.push(sanitizeMethodDeclaration(member));
        }
        continue;
      }
    }

    const statements = [
      ...materialized.statements,
      ts.factory.updateClassDeclaration(node, getModifiersWithoutDecorators(node), node.name, node.typeParameters, createFlattenHeritageClauses(node, effectiveInfo, materialized.forcedBaseRuntimeExpression), nextMembers),
    ];
    statements.push(...createFlattenPostStatements(node.name, effectiveInfo, ownNames, true, materialized.ownDefaultEntries));
    return { statements };
  }

  function visitNode(node) {
    if (ts.isClassExpression(node)) {
      validateDecoratedClassExpression(node);
    }
    if (ts.isClassDeclaration(node)) {
      if (isValidMixinLayerClassNode(node)) {
        return transformMixinLayerClassDeclaration(node);
      }
      validateFlattenClassContract(getClassInfo(node));
    }
    if (ts.isNewExpression(node)) {
      const classInfo = getClassInfoFromExpression(node.expression);
      if (classInfo !== undefined && classInfo.decorated) {
        throwFlattenClassError(node, "FlattenClass instances must be created with a static Create(...) method.");
      }
    }
    if (ts.isCallExpression(node) && isCanonicalFlattenApiReference(node.expression, FLATTEN_CREATE_API_NAME)) {
      throwFlattenClassError(node, "FlattenCreate only supports direct return FlattenCreate(CurrentClass, init) inside static Create(init).");
    }
    if (ts.isCallExpression(node)) {
      if (getFlattenMixinFactoryMethodFromAnyMemberAccess(node.expression) !== undefined) {
        throwFlattenClassError(node, "mixin method calls are only supported directly inside FlattenClass extends clauses.");
      }
      const initCallTargetInfo = getFlattenInitCallTargetInfo(node.expression);
      if (initCallTargetInfo !== undefined) {
        if (hasOwnSpecialInitMethod(initCallTargetInfo.classInfo)) {
          return ts.factory.updateCallExpression(
            node,
            ts.visitNode(node.expression, visitNode),
            node.typeArguments,
            node.arguments.map((argument) => ts.visitNode(argument, visitNode)),
          );
        }
        if (!hasFlattenedSpecialInit(initCallTargetInfo.classInfo)) {
          throwFlattenClassError(initCallTargetInfo.node, "FlattenClass static Init call target must resolve to a declared Init in its inheritance chain.");
        }
        return ts.factory.updateCallExpression(
          node,
          createFlattenInitDispatchPropertyAccess(ts.visitNode(initCallTargetInfo.classExpression, visitNode)),
          node.typeArguments,
          node.arguments.map((argument) => ts.visitNode(argument, visitNode)),
        );
      }
      const createCallTargetInfo = getFlattenCreateCallTargetInfo(node.expression);
      if (createCallTargetInfo !== undefined && !hasOwnFlattenCreateMethod(createCallTargetInfo.classInfo.node)) {
        throwFlattenClassError(createCallTargetInfo.node, "FlattenClass callable Create must be declared on the current class; static Create inheritance is not allowed.");
      }
    }
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) {
      const classInfo = getClassInfoFromExpression(node.right);
      if (classInfo !== undefined && classInfo.decorated) {
        needsFlattenInstanceofHelper = true;
        return ts.factory.createCallExpression(
          ts.factory.createIdentifier(FLATTEN_INSTANCEOF_RUNTIME_HELPER_NAME),
          undefined,
          [ts.visitNode(node.left, visitNode), ts.visitNode(node.right, visitNode)],
        );
      }
    }
    if ((ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) && getFlattenMixinFactoryMethodFromAnyMemberAccess(node) !== undefined) {
      throwFlattenClassError(node, "mixin methods cannot be used as runtime values.");
    }
    if (ts.isBindingElement(node) && getFlattenMixinFactoryMethodFromBindingElement(node) !== undefined) {
      throwFlattenClassError(node, "mixin methods cannot be destructured as runtime values.");
    }
    if ((ts.isShorthandPropertyAssignment(node) || ts.isPropertyAssignment(node) || ts.isSpreadAssignment(node)) && getFlattenMixinFactoryMethodFromAssignmentProperty(node) !== undefined) {
      throwFlattenClassError(node, "mixin methods cannot be destructured as runtime values.");
    }
    if (ts.isClassDeclaration(node)) {
      return ts.factory.updateClassDeclaration(node, getModifiersWithoutDecorators(node), node.name, node.typeParameters, node.heritageClauses, sanitizeNonFlattenClassMembers(node.members));
    }
    return ts.visitEachChild(node, visitNode, context);
  }

  function createFlattenEmptyObjectImportDeclaration() {
    return ts.factory.createImportDeclaration(
      undefined,
      ts.factory.createImportClause(
        false,
        undefined,
        ts.factory.createNamedImports([
          ts.factory.createImportSpecifier(false, undefined, ts.factory.createIdentifier(FLATTEN_EMPTY_OBJECT_NAME)),
        ]),
      ),
      ts.factory.createStringLiteral(FLATTEN_CLASS_MODULE_SPECIFIER),
    );
  }

  function sanitizeFlattenClassImportDeclaration(statement) {
    if (statement.importClause === undefined || statement.importClause.namedBindings === undefined || !ts.isNamedImports(statement.importClause.namedBindings)) {
      return undefined;
    }
    const kept = statement.importClause.namedBindings.elements.filter((element) => {
      const importedName = element.propertyName !== undefined ? element.propertyName.text : element.name.text;
      return !element.isTypeOnly && importedName === FLATTEN_EMPTY_OBJECT_NAME;
    });
    if (kept.length === 0) {
      return undefined;
    }
    return ts.factory.updateImportDeclaration(
      statement,
      statement.modifiers,
      ts.factory.updateImportClause(
        statement.importClause,
        false,
        undefined,
        ts.factory.updateNamedImports(statement.importClause.namedBindings, kept),
      ),
      statement.moduleSpecifier,
      statement.attributes,
    );
  }

  return (nextContext) => {
    context = nextContext;
    return (sourceFile) => {
      const lookedUpProgramSourceFile = program !== undefined && typeof program.getSourceFile === "function" ? program.getSourceFile(sourceFile.fileName) : undefined;
      const programSourceFile = lookedUpProgramSourceFile ?? sourceFile;
      if (programSourceFile.isDeclarationFile || !fileMatcher(programSourceFile.fileName)) {
        return sourceFile;
      }

      needsFlattenAssertHelper = false;
      needsFlattenInstanceofHelper = false;
      needsFlattenEmptyObjectImport = false;
      const nextStatements = [];
      let hasFlattenEmptyObjectImport = false;
      for (const statement of sourceFile.statements) {
        if (ts.isImportDeclaration(statement) && statement.moduleSpecifier !== undefined && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === FLATTEN_CLASS_MODULE_SPECIFIER) {
          const keptImport = sanitizeFlattenClassImportDeclaration(statement);
          if (keptImport !== undefined) {
            nextStatements.push(keptImport);
            hasFlattenEmptyObjectImport = true;
          }
          continue;
        }
        if (ts.isClassDeclaration(statement) && statement.name !== undefined) {
          nextStatements.push(...transformTopLevelClassDeclaration(statement).statements);
        } else {
          const visitedStatement = ts.visitNode(statement, visitNode);
          if (visitedStatement !== undefined) {
            nextStatements.push(visitedStatement);
          }
        }
      }

      if (needsFlattenAssertHelper) {
        if (hasRuntimeTopLevelBindingNamed(programSourceFile, FLATTEN_ASSERT_RUNTIME_HELPER_NAME)) {
          throwFlattenClassError(programSourceFile, "FlattenClass helper name __flatten_assert conflicts with an existing top-level runtime binding.");
        }
        nextStatements.unshift(createJsFlattenAssertHelperDeclaration());
      }

      if (needsFlattenInstanceofHelper) {
        if (hasRuntimeTopLevelBindingNamed(programSourceFile, FLATTEN_INSTANCEOF_RUNTIME_HELPER_NAME)) {
          throwFlattenClassError(programSourceFile, "FlattenClass helper name __flatten_instanceof conflicts with an existing top-level runtime binding.");
        }
        nextStatements.unshift(createFlattenInstanceofHelperDeclaration());
      }

      if (needsFlattenEmptyObjectImport && !hasFlattenEmptyObjectImport) {
        if (hasRuntimeTopLevelBindingNamed(programSourceFile, FLATTEN_EMPTY_OBJECT_NAME)) {
          throwFlattenClassError(programSourceFile, "FlattenClass helper import FlattenEmptyObject conflicts with an existing top-level runtime binding.");
        }
        nextStatements.unshift(createFlattenEmptyObjectImportDeclaration());
      }

      return ts.factory.updateSourceFile(programSourceFile, nextStatements);
    };
  };
}

function tsJestFactory(compiler, opts) {
  const ts = compiler.configSet !== undefined ? compiler.configSet.compilerModule : undefined;
  return createFlattenClassTransform(compiler && compiler.program ? compiler.program : undefined, opts, { ts });
}

module.exports = createFlattenClassTransform;
module.exports.createFlattenClassTransform = createFlattenClassTransform;
module.exports.factory = tsJestFactory;
module.exports.version = 1;
