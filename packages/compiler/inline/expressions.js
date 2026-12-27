// @ts-check
"use strict";

/** @import * as TS from "typescript" */
/** @import * as Types from "../transform-types" */

/**
 * 在最终调用点重建表达式、类型和运行时引用，按源文件分配名称与导入。
 * @param {ReturnType<typeof import("./declarations.js")>} declarations
 * @param {ReturnType<typeof import("./bindings.js")>} bindings
 * @param {ReturnType<typeof import("./summaries.js")>} summaries
 * @param {Types.InlineRun} run
 * @param {Types.InlineVisitor} visitNode
 */
function createExpressions(declarations, bindings, summaries, run, visitNode) {
  const { context, factory, pass } = run;
  const {
    program, path, normalizePath, getMathOperation, lowerRobloxMathOperation, lowerRobloxMathType,
    getSourceDefinitionKey, resolveSourceDefinition, resolveSourceDefinitionFromSymbol,
    getPackageBoundaryForFile, resolvePublicImportProvenance, resolveUniquePublicAccessPath,
    createSharedFreshAllocator, createNamespaceImportManager, ts,
    checker, sourceFileByName, throwInlineError, getAliasedSymbol, createPackageModuleSpecifier,
    getExportedRuntimeDeclarationInfo, getMethodQualifiedName, getOriginalNodeIfDistinct, isSynthesizedNode,
    setRenameEntry, getSourceDeclaration, getInlineInfoByKey, getFunctionLikeOwner, resolveInlineCallInfo,
  } = declarations;
  const {
    hygienicAmbientGlobalNames, getIdentifierValueSymbol, getAmbientGlobalInfo, getInlineConstantValue,
    getEffectiveInlineArgument, canDirectlySubstituteEffectiveInlineArgument,
  } = bindings;
  const { getInlineSummary } = summaries;

  function createRelativeModuleSpecifier(fromSourceFile, toSourceFile) {
    const relative = normalizePath(path.relative(path.dirname(fromSourceFile.fileName), toSourceFile.fileName)).replace(/\.[^/.]+$/, "");
    return relative.startsWith(".") ? relative : "./" + relative;
  }

  /**
   * @param {TS.SourceFile} sourceFile
   * @returns {Types.InlineFileState}
   */
  function createTransformState(sourceFile) {
    const nextFreshName = createSharedFreshAllocator(ts, sourceFile, "__bloxweb_inline");
    return {
      sourceFile,
      nextFreshName,
      ambientAliasBySymbol: new Map(),
      ambientAliasStatements: [],
      importManager: createNamespaceImportManager(ts, factory, sourceFile, {
        nextFreshName,
        prefix: "__bloxweb_inline",
      }),
    };
  }

  function assertRuntimeDependencyTracked(summary, sourceDefinition, node) {
    const dependencyKey = getSourceDefinitionKey(sourceDefinition);
    if (!summary.runtimeDependencies.some((dependency) => getSourceDefinitionKey(dependency) === dependencyKey)) {
      throwInlineError(node, "inline runtime dependency escaped declared summary closure.");
    }
  }

  function getOriginalNamedImportProvenance(node) {
    const symbol = ts.isIdentifier(node) ? getIdentifierValueSymbol(node) : checker.getSymbolAtLocation(node);
    /** @type {TS.Declaration & { modifiers?: readonly TS.ModifierLike[] }} */
    const declaration = symbol !== undefined && symbol.declarations !== undefined ? symbol.declarations[0] : undefined;
    if (declaration === undefined || !ts.isImportSpecifier(declaration)) {
      return undefined;
    }
    const importDeclaration = declaration.parent.parent.parent;
    if (!ts.isImportDeclaration(importDeclaration) || !ts.isStringLiteral(importDeclaration.moduleSpecifier)) {
      return undefined;
    }
    return {
      importedName: declaration.propertyName?.text ?? declaration.name.text,
      moduleSpecifier: importDeclaration.moduleSpecifier.text,
    };
  }

  function ensureHygienicAmbientAlias(state, dependency, ultimateUseSite) {
    const existing = state.ambientAliasBySymbol.get(dependency.symbol);
    if (existing !== undefined) {
      return existing;
    }
    const moduleBinding = checker.resolveName(dependency.name, state.sourceFile, ts.SymbolFlags.Value, false);
    if (moduleBinding !== dependency.symbol) {
      throwInlineError(ultimateUseSite, "ambient global '" + dependency.name + "' is shadowed at module scope and cannot be captured hygienically.");
    }
    const aliasName = state.nextFreshName("ambient_" + dependency.name);
    const initializer = preserveOriginalNode(factory.createIdentifier(dependency.name), dependency.originalNode);
    initializer.__bloxwebAmbientGlobalOriginal = dependency.originalNode;
    state.ambientAliasBySymbol.set(dependency.symbol, aliasName);
    state.ambientAliasStatements.push(factory.createVariableStatement(
      undefined,
      factory.createVariableDeclarationList([
        factory.createVariableDeclaration(factory.createIdentifier(aliasName), undefined, undefined, initializer),
      ], ts.NodeFlags.Const),
    ));
    return aliasName;
  }

  /**
   * @param {Types.InlineSummary} summary
   * @param {TS.Node} ultimateUseSite
   * @param {Types.InlineFileState} state
   */
  function validateAmbientGlobalsAtUltimateUseSite(summary, ultimateUseSite, state) {
    for (const dependency of summary.ambientGlobalDependencies) {
      const callerBinding = checker.resolveName(dependency.name, ultimateUseSite, ts.SymbolFlags.Value, false);
      if (callerBinding !== dependency.symbol) {
        if (hygienicAmbientGlobalNames.has(dependency.name)) {
          ensureHygienicAmbientAlias(state, dependency, ultimateUseSite);
          continue;
        }
        throwInlineError(ultimateUseSite, "ambient global '" + dependency.name + "' is shadowed or resolves to a different binding at the final expansion site.");
      }
    }
  }

  function preserveOriginalNode(node, original) {
    if (typeof ts.setOriginalNode === "function") {
      ts.setOriginalNode(node, original);
    }
    if (typeof ts.setTextRange === "function") {
      ts.setTextRange(node, original);
    }
    return node;
  }

  function createUndefinedValue() {
    return factory.createVoidExpression(factory.createNumericLiteral("0"));
  }

  function createInlineConstantExpression(value) {
    if (typeof value === "string") {
      return factory.createStringLiteral(value);
    }
    if (value < 0) {
      return factory.createPrefixUnaryExpression(
        ts.SyntaxKind.MinusToken,
        factory.createNumericLiteral(String(-value)),
      );
    }
    return factory.createNumericLiteral(String(value));
  }

  function tryCreateInlineConstantExpression(node) {
    const value = getInlineConstantValue(node);
    return value === undefined ? undefined : createInlineConstantExpression(value);
  }

  function createExpressionTypeNode(node, enclosingNode = node) {
    const typeNode = checker.typeToTypeNode(
      checker.getTypeAtLocation(node),
      enclosingNode,
      ts.NodeBuilderFlags.NoTruncation,
    );
    if (typeNode === undefined) {
      throwInlineError(node, "inline transform could not materialize the generated result type.");
    }
    return lowerRobloxMathType(ts, checker, context, typeNode, enclosingNode);
  }

  function materializeInlineTypeNode(typeNode, ultimateUseSite) {
    const materialized = checker.typeToTypeNode(
      checker.getTypeFromTypeNode(typeNode),
      ultimateUseSite,
      ts.NodeBuilderFlags.NoTruncation,
    );
    if (materialized === undefined) {
      throwInlineError(typeNode, "inline transform could not materialize a type at the final expansion site.");
    }
    return lowerRobloxMathType(ts, checker, context, materialized, ultimateUseSite);
  }

  function cloneIdentifierWithOriginal(node, expansion) {
    const ambientInfo = getAmbientGlobalInfo(node);
    if (ambientInfo !== undefined) {
      const aliasName = expansion.state.ambientAliasBySymbol.get(ambientInfo.symbol);
      if (aliasName !== undefined) {
        return factory.createIdentifier(aliasName);
      }
    }
    const clone = preserveOriginalNode(factory.createIdentifier(node.text), node);
    clone.__bloxwebAmbientGlobalOriginal = node;
    return clone;
  }

  /**
   * @param {Types.InlineInfo} info
   * @param {TS.SourceFile} currentSourceFile
   * @param {Types.InlineFileState["importManager"]} importManager
   * @param {TS.Identifier} node
   * @param {TS.Node} ultimateUseSite
   */
  function createRuntimeReference(info, currentSourceFile, importManager, node, ultimateUseSite) {
    const summary = getInlineSummary(info, node);
    const valueSymbol = ts.isIdentifier(node) ? getIdentifierValueSymbol(node) : undefined;
    const sourceDefinition = valueSymbol !== undefined
      ? resolveSourceDefinitionFromSymbol(program, valueSymbol)
      : resolveSourceDefinition(program, node);
    assertRuntimeDependencyTracked(summary, sourceDefinition, node);
    const resolvedDeclaration = getSourceDeclaration(sourceDefinition);
    const originalSource = sourceFileByName.get(sourceDefinition.filePath) ?? program.getSourceFile(sourceDefinition.filePath);
    if (originalSource === undefined) {
      return factory.createIdentifier(node.text);
    }
    if (normalizePath(currentSourceFile.fileName) === normalizePath(originalSource.fileName)) {
      const originalSymbol = checker.getSymbolAtLocation(node);
      const resolvedOriginalSymbol = getAliasedSymbol(originalSymbol);
      const originalUseSite = getOriginalNodeIfDistinct(ultimateUseSite);
      if (originalUseSite === undefined && isSynthesizedNode(ultimateUseSite)) {
        return factory.createIdentifier(node.text);
      }
      const lexicalUseSite = originalUseSite ?? ultimateUseSite;
      const hostSymbol = checker.resolveName(node.text, lexicalUseSite, ts.SymbolFlags.Value, false);
      const resolvedHostSymbol = getAliasedSymbol(hostSymbol);
      if (hostSymbol !== originalSymbol && resolvedHostSymbol !== resolvedOriginalSymbol) {
        throwInlineError(ultimateUseSite, "inline same-file runtime dependency '" + node.text + "' is shadowed at the final expansion site.");
      }
      return factory.createIdentifier(node.text);
    }
    const currentPackage = getPackageBoundaryForFile(program, currentSourceFile.fileName);
    const dependencyPackage = getPackageBoundaryForFile(program, originalSource.fileName);
    const isCrossPackage = (currentPackage === undefined) !== (dependencyPackage === undefined)
      || (currentPackage !== undefined && dependencyPackage !== undefined && currentPackage.rootPath !== dependencyPackage.rootPath);
    if (isCrossPackage) {
      const originalImport = getOriginalNamedImportProvenance(node);
      if (originalImport !== undefined && !originalImport.moduleSpecifier.startsWith(".") && !originalImport.moduleSpecifier.startsWith("/")) {
        const provenance = resolvePublicImportProvenance(program, node.getSourceFile().fileName, originalImport.moduleSpecifier, originalImport.importedName);
        if (provenance !== undefined && provenance.sourceKey === getSourceDefinitionKey(sourceDefinition)) {
          const hostProvenance = resolvePublicImportProvenance(
            program,
            currentSourceFile.fileName,
            originalImport.moduleSpecifier,
            originalImport.importedName,
          );
          if (hostProvenance === undefined || hostProvenance.sourceKey !== getSourceDefinitionKey(sourceDefinition)) {
            throwInlineError(node, "inline original public provenance resolves to a different source identity at the final host.");
          }
          const namespaceName = importManager.ensureNamespaceImport(originalImport.moduleSpecifier);
          return preserveOriginalNode(factory.createPropertyAccessExpression(factory.createIdentifier(namespaceName), factory.createIdentifier(originalImport.importedName)), node);
        }
      }
      const publicAccess = resolveUniquePublicAccessPath(program, sourceDefinition);
      if (publicAccess.moduleFilePaths.some((moduleFilePath) => normalizePath(moduleFilePath) !== normalizePath(sourceDefinition.filePath))) {
        throwInlineError(node, "inline cross-package dependency has no original public provenance and its public access path would add a wrapper module evaluation edge.");
      }
      const publicModuleSpecifier = createPackageModuleSpecifier(publicAccess.packageName, publicAccess.accessPath);
      const hostProvenance = resolvePublicImportProvenance(
        program,
        currentSourceFile.fileName,
        publicModuleSpecifier,
        publicAccess.exportName,
      );
      if (hostProvenance === undefined || hostProvenance.sourceKey !== getSourceDefinitionKey(sourceDefinition)) {
        throwInlineError(node, "inline conditional public fallback resolves to a different source identity at the final host.");
      }
      const namespaceName = importManager.ensureNamespaceImport(publicModuleSpecifier);
      return preserveOriginalNode(factory.createPropertyAccessExpression(factory.createIdentifier(namespaceName), factory.createIdentifier(publicAccess.exportName)), node);
    }
    const exportedInfo = getExportedRuntimeDeclarationInfo(resolvedDeclaration);
    if (exportedInfo !== undefined) {
      const moduleSpecifier = createRelativeModuleSpecifier(currentSourceFile, exportedInfo.sourceFile);
      const namespaceName = importManager.ensureNamespaceImport(moduleSpecifier);
      return preserveOriginalNode(factory.createPropertyAccessExpression(factory.createIdentifier(namespaceName), factory.createIdentifier(exportedInfo.exportName)), node);
    }
    throwInlineError(node, "inline import hauling only supports exported runtime value dependencies.");
  }

  function getNonPublicMemberDeclaration(node) {
    const symbol = ts.isPropertyAccessExpression(node)
      ? checker.getSymbolAtLocation(node.name)
      : ts.isElementAccessExpression(node)
        && node.argumentExpression !== undefined
        && ts.isStringLiteralLike(node.argumentExpression)
        ? checker.getTypeAtLocation(node.expression).getProperty(node.argumentExpression.text)
        : undefined;
    /** @type {TS.Declaration & { modifiers?: readonly TS.ModifierLike[] }} */
    const declaration = symbol !== undefined && symbol.declarations !== undefined ? symbol.declarations[0] : undefined;
    if (declaration === undefined
      || declaration.modifiers === undefined
      || !declaration.modifiers.some((modifier) => modifier.kind === ts.SyntaxKind.PrivateKeyword || modifier.kind === ts.SyntaxKind.ProtectedKeyword)) {
      return undefined;
    }
    return declaration;
  }

  function getEnclosingClass(node) {
    let current = node;
    while (current !== undefined) {
      if (ts.isClassDeclaration(current) || ts.isClassExpression(current)) {
        return current;
      }
      current = current.parent;
    }
    return undefined;
  }

  function assertResidualMemberVisibleAtUseSite(node, ultimateUseSite) {
    const declaration = getNonPublicMemberDeclaration(node);
    if (declaration === undefined) {
      return;
    }
    const declaringClass = getEnclosingClass(declaration);
    const originalUseSite = getOriginalNodeIfDistinct(ultimateUseSite) ?? ultimateUseSite;
    const useSiteClass = getEnclosingClass(originalUseSite);
    if (declaringClass !== undefined && useSiteClass === declaringClass) {
      return;
    }
    throwInlineError(node, "inline expansion leaves a private/protected member that is not visible at the final expansion site.");
  }

  function cloneExpression(node, expansion) {
    const operation = getMathOperation(ts, checker, node);
    if (operation) {
      const lowered = lowerRobloxMathOperation(ts, checker, factory, operation, node, child => cloneExpression(child, expansion), expansion.ultimateUseSite);
      // 平台数学 lowering 产生的原生 math 调用已无源码 symbol。
      if (ts.isCallExpression(lowered)) pass?.noteLoweredMath?.(lowered);
      return lowered;
    }
    const constantExpression = tryCreateInlineConstantExpression(node);
    if (constantExpression !== undefined) {
      return constantExpression;
    }
    if (ts.isIdentifier(node)) {
      const parent = node.parent;
      if (parent !== undefined && ts.isPropertyAccessExpression(parent) && parent.name === node) {
        return factory.createIdentifier(node.text);
      }
      if (parent !== undefined && ts.isPropertyAssignment(parent) && parent.name === node) {
        return factory.createIdentifier(node.text);
      }
      const rawSymbol = getIdentifierValueSymbol(node);
      const symbol = getAliasedSymbol(rawSymbol);
      const replacement = (symbol !== undefined && expansion.renameBySymbol.has(symbol))
        ? expansion.renameBySymbol.get(symbol)
        : ((rawSymbol !== undefined && expansion.renameBySymbol.has(rawSymbol))
          ? expansion.renameBySymbol.get(rawSymbol)
          : expansion.renameByName.get(node.text));
      if (replacement !== undefined) {
        if (typeof replacement === "string") {
          return factory.createIdentifier(replacement);
        }
        if (ts.isIdentifier(replacement)) {
          return factory.createIdentifier(replacement.text);
        }
        return ts.visitNode(replacement, visitNode);
      }
      if (getAmbientGlobalInfo(node) !== undefined) {
        return cloneIdentifierWithOriginal(node, expansion);
      }
      const declaration = rawSymbol !== undefined && rawSymbol.declarations !== undefined ? rawSymbol.declarations[0] : undefined;
      if (declaration !== undefined
        && (ts.isParameter(declaration) || ts.isVariableDeclaration(declaration) || ts.isBindingElement(declaration))
        && getFunctionLikeOwner(declaration) === expansion.info.node) {
        return factory.createIdentifier(node.text);
      }
      if (rawSymbol === undefined && isSynthesizedNode(node)) {
        return factory.createIdentifier(node.text);
      }
      return createRuntimeReference(expansion.info, expansion.state.sourceFile, expansion.state.importManager, node, expansion.ultimateUseSite);
    }
    if (ts.isShorthandPropertyAssignment(node)) {
      const ambientInfo = getAmbientGlobalInfo(node.name);
      const clonedValue = cloneExpression(node.name, expansion);
      const clonedInitializer = node.objectAssignmentInitializer !== undefined
        ? cloneExpression(node.objectAssignmentInitializer, expansion)
        : undefined;
      if (ambientInfo !== undefined && ts.isIdentifier(clonedValue) && clonedValue.text === node.name.text) {
        /** @type {TS.ShorthandPropertyAssignment & { __bloxwebAmbientGlobalOriginal?: TS.Identifier }} */
        const cloned = factory.createShorthandPropertyAssignment(clonedValue, clonedInitializer);
        cloned.__bloxwebAmbientGlobalOriginal = node.name;
        return cloned;
      }
      if (ambientInfo === undefined && ts.isIdentifier(clonedValue) && clonedValue.text === node.name.text) {
        return factory.createShorthandPropertyAssignment(clonedValue, clonedInitializer);
      }
      if (clonedInitializer !== undefined) {
        throwInlineError(node, "inline cannot rename a shorthand property with an object assignment initializer.");
      }
      return factory.createPropertyAssignment(factory.createIdentifier(node.name.text), clonedValue);
    }
    if (ts.isNumericLiteral(node)) {
      return factory.createNumericLiteral(node.text);
    }
    if (ts.isStringLiteral(node)) {
      return factory.createStringLiteral(node.text);
    }
    if (ts.isNoSubstitutionTemplateLiteral(node)) {
      return factory.createNoSubstitutionTemplateLiteral(node.text, node.rawText, node.templateFlags);
    }
    if (ts.isTemplateExpression(node)) {
      return factory.createTemplateExpression(
        factory.createTemplateHead(node.head.text, node.head.rawText, node.head.templateFlags),
        node.templateSpans.map((span) => {
          const literal = span.literal;
          const clonedLiteral = ts.isTemplateMiddle(literal)
            ? factory.createTemplateMiddle(literal.text, literal.rawText, literal.templateFlags)
            : factory.createTemplateTail(literal.text, literal.rawText, literal.templateFlags);
          return factory.createTemplateSpan(cloneExpression(span.expression, expansion), clonedLiteral);
        }),
      );
    }
    if (node.kind === ts.SyntaxKind.TrueKeyword) {
      return factory.createTrue();
    }
    if (node.kind === ts.SyntaxKind.FalseKeyword) {
      return factory.createFalse();
    }
    if (node.kind === ts.SyntaxKind.NullKeyword) {
      return factory.createNull();
    }
    if (ts.isCallExpression(node)) {
      const inlineInfo = resolveInlineCallInfo(node);
      if (inlineInfo !== undefined) {
        const summary = getInlineSummary(inlineInfo, node);
        if (summary.classification !== "expression") {
          throwInlineError(node, "inline callee cannot be expanded in expression position.");
        }
        return expandInlineExpression(node, inlineInfo, expansion.state, expansion.stack.slice(), expansion.ultimateUseSite, expansion);
      }
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      assertResidualMemberVisibleAtUseSite(node, expansion.ultimateUseSite);
    }
    if (ts.isParenthesizedExpression(node)) {
      return factory.createParenthesizedExpression(cloneExpression(node.expression, expansion));
    }
    if (ts.isNonNullExpression(node)) {
      return factory.createNonNullExpression(cloneExpression(node.expression, expansion));
    }
    if (ts.isAsExpression(node)) {
      return factory.createAsExpression(
        cloneExpression(node.expression, expansion),
        materializeInlineTypeNode(node.type, expansion.ultimateUseSite),
      );
    }
    if (ts.isTypeAssertionExpression(node)) {
      return factory.createTypeAssertion(
        materializeInlineTypeNode(node.type, expansion.ultimateUseSite),
        cloneExpression(node.expression, expansion),
      );
    }
    if (ts.isSatisfiesExpression?.(node)) {
      return factory.createSatisfiesExpression(
        cloneExpression(node.expression, expansion),
        materializeInlineTypeNode(node.type, expansion.ultimateUseSite),
      );
    }
    return ts.visitEachChild(
      node,
      (child) => ts.isTypeNode(child)
        ? materializeInlineTypeNode(child, expansion.ultimateUseSite)
        : cloneExpression(child, expansion),
      context,
    );
  }

  /**
   * @param {Types.InlineInfo} info
   * @param {Types.InlineFileState} state
   */
  function createRenameMap(info, state) {
    /** @type {Types.Expansion["renameBySymbol"]} */
    const renameBySymbol = new Map();
    /** @type {Types.Expansion["renameByName"]} */
    const renameByName = new Map();
    for (const parameter of info.node.parameters) {
      setRenameEntry(renameBySymbol, renameByName, checker.getSymbolAtLocation(parameter.name), parameter.name.text, state.nextFreshName(parameter.name.text));
    }
    function visit(current) {
      if (ts.isVariableDeclaration(current) || ts.isBindingElement(current)) {
        const symbol = checker.getSymbolAtLocation(current.name);
        const resolvedSymbol = getAliasedSymbol(symbol);
        if ((resolvedSymbol !== undefined && !renameBySymbol.has(resolvedSymbol)) || (symbol !== undefined && !renameBySymbol.has(symbol))) {
          const baseName = ts.isIdentifier(current.name) ? current.name.text : "local";
          setRenameEntry(renameBySymbol, renameByName, symbol, baseName, state.nextFreshName(baseName));
        }
      }
      ts.forEachChild(current, visit);
    }
    visit(info.node.body);
    return { renameBySymbol, renameByName };
  }

  function createInlineExpressionArgumentPlans(callExpression, info, parentExpansion) {
    if (callExpression.arguments.length > info.node.parameters.length) {
      return undefined;
    }
    const plans = [];
    for (let index = 0; index < callExpression.arguments.length; index++) {
      const argument = callExpression.arguments[index];
      const effectiveArgument = getEffectiveInlineArgument(argument, parentExpansion);
      if (!canDirectlySubstituteEffectiveInlineArgument(
        info,
        index,
        effectiveArgument,
        parentExpansion,
        callExpression,
      )) {
        return undefined;
      }
      plans.push({
        emitExpression: parentExpansion === undefined ? argument : cloneExpression(argument, parentExpansion),
      });
    }
    return plans;
  }

  /**
   * @param {TS.CallExpression} callExpression
   * @param {Types.InlineInfo} info
   * @param {Types.InlineFileState} state
   * @param {string[]} stack
   * @param {TS.Node} [ultimateUseSite]
   * @param {Types.Expansion} [parentExpansion]
   * @param {{ emitExpression: TS.Expression }[]} [plannedArguments]
   * @returns {TS.Expression}
   */
  function expandInlineExpression(
    callExpression,
    info,
    state,
    stack,
    ultimateUseSite = callExpression,
    parentExpansion,
    plannedArguments,
  ) {
    const summary = getInlineSummary(info, callExpression);
    validateAmbientGlobalsAtUltimateUseSite(summary, ultimateUseSite, state);
    if (stack.includes(info.key)) {
      const cyclePath = stack.concat(info.key).map((key) => getMethodQualifiedName(getInlineInfoByKey(key)));
      throwInlineError(callExpression, "inline cycle detected: " + cyclePath.join(" -> "));
    }
    if (summary.classification !== "expression") {
      throwInlineError(callExpression, "inline callee cannot be expanded in expression position.");
    }
    const argumentPlans = plannedArguments ?? createInlineExpressionArgumentPlans(callExpression, info, parentExpansion);
    if (argumentPlans === undefined) {
      throwInlineError(callExpression, "expression-level inline only supports simple arguments without temporary evaluation.");
    }
    stack.push(info.key);
    /** @type {Types.Expansion["renameBySymbol"]} */
    const renameBySymbol = new Map();
    /** @type {Types.Expansion["renameByName"]} */
    const renameByName = new Map();
    for (let index = 0; index < summary.parameterCount; index++) {
      const parameter = info.node.parameters[index];
      const argumentPlan = argumentPlans[index];
      const effectiveArgument = argumentPlan === undefined ? createUndefinedValue() : argumentPlan.emitExpression;
      setRenameEntry(renameBySymbol, renameByName, checker.getSymbolAtLocation(parameter.name), parameter.name.text, effectiveArgument);
    }
    const expansion = { info, state, stack, renameBySymbol, renameByName, ultimateUseSite };
    // expression 分类保证方法体只含一条带值的 return。
    const bodyReturn = /** @type {TS.ReturnStatement} */ (info.node.body.statements[0]);
    const expression = bodyReturn.expression;
    const result = cloneExpression(expression, expansion);
    stack.pop();
    return result;
  }

  return {
    createTransformState, validateAmbientGlobalsAtUltimateUseSite, preserveOriginalNode,
    createUndefinedValue, tryCreateInlineConstantExpression, createExpressionTypeNode,
    materializeInlineTypeNode, cloneExpression, createRenameMap, createInlineExpressionArgumentPlans,
    expandInlineExpression,
  };
}

module.exports = createExpressions;
