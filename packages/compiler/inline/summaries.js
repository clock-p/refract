// @ts-check
"use strict";

/** @import * as TS from "typescript" */
/** @import * as Types from "../transform-types" */

/**
 * 校验方法体，沿调用图汇总依赖、可展开形式和语句预算。
 * @param {ReturnType<typeof import("./declarations.js")>} declarations
 * @param {ReturnType<typeof import("./bindings.js")>} bindings
 */
function createSummaries(declarations, bindings) {
  const {
    program, getMathOperation, getSourceDefinitionKey, resolveSourceDefinition, DEFAULT_MAX_INLINE_STATEMENTS,
    ts, checker, inlineInfoByKey,
    inlineSummaryByKey, formatNodeLocation, throwInlineError, getAliasedSymbol,
    isTopLevelConstVariableDeclaration, isAllowedRuntimePropertyAccess, isStatementListContainer,
    getMethodQualifiedName, tryResolveSourceDefinition, tryResolveSourceDefinitionFromSymbol,
    getSourceDeclaration, getInlineInfoByKey, getFunctionLikeOwner, isDeclarationNameIdentifier,
    resolveInlineCallInfo, resolveInlineInfoFromReference,
  } = declarations;
  const {
    getIdentifierValueSymbol, getAmbientGlobalInfo, isUnsafeDynamicType, isAssignmentOperator,
    isSupportedInlineAssignmentOperator, classifyAmbientGlobalUse, tryClassifyAmbientGlobalCall,
    addAmbientGlobalDependency,
  } = bindings;

  /**
   * @param {string} kind
   * @param {string} message
   * @returns {Types.InlineSummary}
   */
  function createInvalidSummary(kind, message) {
    return {
      classification: "invalid",
      hasThrow: false,
      inlineCalls: [],
      parameterCount: 0,
      baseCost: 0,
      recursiveBaseCostLowerBound: 0,
      maxStatements: DEFAULT_MAX_INLINE_STATEMENTS,
      runtimeDependencies: [],
      ambientGlobalDependencies: [],
      invalidReason: message,
      expressionShape: false,
      finalized: true,
    };
  }

  function validateNoForbiddenTypeQuery(node) {
    function visit(current) {
      if (ts.isTypeQueryNode(current)) {
        throwInlineError(current, "@inline does not support value-dependent type queries.");
      }
      ts.forEachChild(current, visit);
    }
    if (node !== undefined) {
      visit(node);
    }
  }

  function collectLocalSymbols(info) {
    const localSymbols = new Set();
    for (const parameter of info.node.parameters) {
      const symbol = checker.getSymbolAtLocation(parameter.name);
      if (symbol !== undefined) {
        localSymbols.add(symbol);
      }
    }
    function visit(current) {
      if (ts.isVariableDeclaration(current) || ts.isBindingElement(current)) {
        if (!ts.isIdentifier(current.name)) {
          throwInlineError(current, "@inline only supports identifier locals.");
        }
        const symbol = checker.getSymbolAtLocation(current.name);
        if (symbol !== undefined) {
          localSymbols.add(symbol);
        }
      }
      ts.forEachChild(current, visit);
    }
    visit(info.node.body);
    return localSymbols;
  }

  function unwrapLocalMemberReceiver(node) {
    let current = node;
    while (ts.isParenthesizedExpression(current)
      || ts.isAsExpression(current)
      || ts.isTypeAssertionExpression(current)
      || ts.isNonNullExpression(current)
      || ts.isSatisfiesExpression?.(current)) {
      current = current.expression;
    }
    return current;
  }

  function getLocalMemberReceiverRoot(node) {
    let current = unwrapLocalMemberReceiver(node);
    while (ts.isPropertyAccessExpression(current)) {
      if (current.questionDotToken !== undefined) {
        return undefined;
      }
      current = unwrapLocalMemberReceiver(current.expression);
    }
    return ts.isIdentifier(current) ? current : undefined;
  }

  function tryValidateMemberCall(callExpression, localSymbols) {
    if (!ts.isPropertyAccessExpression(callExpression.expression)) {
      return false;
    }
    const memberAccess = callExpression.expression;
    const root = getLocalMemberReceiverRoot(memberAccess.expression);
    if (root === undefined) {
      // 直接在宿主调用的返回值上调用方法，如 game.GetService("Workspace").GetServerTimeNow()。
      if (!ts.isCallExpression(memberAccess.expression) || tryClassifyAmbientGlobalCall(memberAccess.expression) === undefined) {
        return false;
      }
    } else {
      const rootSymbol = checker.getSymbolAtLocation(root);
      if (!localSymbols.has(rootSymbol) && !localSymbols.has(getAliasedSymbol(rootSymbol))) {
        return false;
      }
    }
    if (callExpression.questionDotToken !== undefined || memberAccess.questionDotToken !== undefined) {
      throwInlineError(callExpression, "@inline member calls do not support optional calls.");
    }
    if (memberAccess.name.text === "call" || memberAccess.name.text === "apply" || memberAccess.name.text === "bind") {
      throwInlineError(memberAccess, "@inline member calls do not support call, apply, or bind.");
    }
    const receiverType = checker.getTypeAtLocation(memberAccess.expression);
    const calleeType = checker.getTypeAtLocation(memberAccess);
    if (isUnsafeDynamicType(receiverType) || isUnsafeDynamicType(calleeType)) {
      throwInlineError(memberAccess, "@inline member calls require known receiver and callee types.");
    }
    if (checker.getSymbolAtLocation(memberAccess.name) === undefined
      || calleeType.getCallSignatures().length === 0
      || checker.getResolvedSignature(callExpression) === undefined) {
      throwInlineError(memberAccess, "@inline member calls must resolve to a declared callable member.");
    }
    return true;
  }

  function getInlineCallContext(callExpression) {
    function isRewritableStatementHost(statement) {
      if (isStatementListContainer(statement.parent)) {
        return true;
      }
      const statementParent = statement.parent;
      if (ts.isIfStatement(statementParent)) {
        return statementParent.thenStatement === statement || statementParent.elseStatement === statement;
      }
      return (ts.isForStatement(statementParent)
        || ts.isForInStatement(statementParent)
        || ts.isForOfStatement(statementParent)
        || ts.isWhileStatement(statementParent)
        || ts.isDoStatement(statementParent))
        && statementParent.statement === statement;
    }

    const parent = callExpression.parent;
    if (parent === undefined) {
      return "expression";
    }
    if (ts.isReturnStatement(parent) && parent.expression === callExpression && isRewritableStatementHost(parent)) {
      return "statement";
    }
    if (ts.isVariableDeclaration(parent)
      && parent.initializer === callExpression
      && ts.isVariableDeclarationList(parent.parent)
      && parent.parent.declarations.length === 1
      && ts.isVariableStatement(parent.parent.parent)
      && isRewritableStatementHost(parent.parent.parent)) {
      return "statement";
    }
    if (ts.isBinaryExpression(parent)
      && isSupportedInlineAssignmentOperator(parent.operatorToken.kind)
      && parent.right === callExpression
      && (ts.isIdentifier(parent.left) || ts.isPropertyAccessExpression(parent.left) || ts.isElementAccessExpression(parent.left))
      && ts.isExpressionStatement(parent.parent)
      && isRewritableStatementHost(parent.parent)) {
      return "statement";
    }
    let conditionNode = callExpression;
    while (conditionNode.parent !== undefined) {
      const conditionParent = conditionNode.parent;
      if (ts.isIfStatement(conditionParent) && conditionParent.expression === conditionNode) {
        return "statement";
      }
      if ((ts.isParenthesizedExpression(conditionParent)
          || ts.isAsExpression(conditionParent)
          || ts.isTypeAssertionExpression(conditionParent)
          || ts.isNonNullExpression(conditionParent)
          || ts.isSatisfiesExpression?.(conditionParent))
        && conditionParent.expression === conditionNode) {
        conditionNode = conditionParent;
        continue;
      }
      if (ts.isPrefixUnaryExpression(conditionParent) && conditionParent.operand === conditionNode) {
        conditionNode = conditionParent;
        continue;
      }
      if (ts.isBinaryExpression(conditionParent)
        && !isAssignmentOperator(conditionParent.operatorToken.kind)
        && (conditionParent.left === conditionNode || conditionParent.right === conditionNode)) {
        conditionNode = conditionParent;
        continue;
      }
      if (ts.isConditionalExpression(conditionParent)
        && (conditionParent.condition === conditionNode
          || conditionParent.whenTrue === conditionNode
          || conditionParent.whenFalse === conditionNode)) {
        conditionNode = conditionParent;
        continue;
      }
      if (ts.isCallExpression(conditionParent)
        && conditionParent.questionDotToken === undefined
        && !conditionParent.arguments.some((argument) => ts.isSpreadElement(argument))
        && conditionParent.arguments.includes(conditionNode)) {
        conditionNode = conditionParent;
        continue;
      }
      break;
    }
    if (ts.isExpressionStatement(parent) && parent.expression === callExpression && isRewritableStatementHost(parent)) {
      return "statement";
    }
    return "expression";
  }

  /**
   * @param {Types.InlineInfo} info
   * @returns {Types.InlineSummary}
   */
  function inspectInlineMethod(info) {
    validateNoForbiddenTypeQuery(info.node.type);
    for (const parameter of info.node.parameters) {
      validateNoForbiddenTypeQuery(parameter.type);
    }
    const localSymbols = collectLocalSymbols(info);
    /** @type {Types.InlineCall[]} */
    const inlineCalls = [];
    /** @type {Map<string, Types.SourceDefinition>} */
    const runtimeDependencies = new Map();
    /** @type {Types.AmbientGlobal[]} */
    const ambientGlobalDependencies = [];
    let hasThrow = false;
    let expressionShape = info.node.body.statements.length === 1
      && ts.isReturnStatement(info.node.body.statements[0])
      && info.node.body.statements[0].expression !== undefined;

    function visit(current) {
      if (getMathOperation(ts, checker, current)) {
        // 命名导入在展开处生成宿主表达式，只有实参贡献运行时依赖。
        current.arguments?.forEach(visit);
        return;
      }
      if (ts.isTypeNode(current)) {
        validateNoForbiddenTypeQuery(current);
        return;
      }
      if (ts.isThis(current)) {
        throwInlineError(current, "@inline does not support this.");
      }
      if (ts.isPrivateIdentifier(current)) {
        throwInlineError(current, "@inline does not support private identifiers.");
      }
      if (current.kind === ts.SyntaxKind.SuperKeyword) {
        throwInlineError(current, "@inline does not support super.");
      }
      if (ts.isIdentifier(current) && current.text === "arguments" && !isDeclarationNameIdentifier(current)) {
        throwInlineError(current, "@inline does not support arguments.");
      }
      if (ts.isMetaProperty(current) && current.keywordToken === ts.SyntaxKind.NewKeyword && current.name.text === "target") {
        throwInlineError(current, "@inline does not support new.target.");
      }
      if (ts.isMetaProperty(current) && current.keywordToken === ts.SyntaxKind.ImportKeyword) {
        throwInlineError(current, "@inline does not support import.meta.");
      }
      if (ts.isVariableDeclarationList(current) && (current.flags & ts.NodeFlags.Var) !== 0) {
        throwInlineError(current, "@inline does not support var.");
      }
      if (ts.isTryStatement(current)) {
        throwInlineError(current, "@inline does not support try.");
      }
      if (ts.isWithStatement(current)) {
        throwInlineError(current, "@inline does not support with.");
      }
      if (ts.isLabeledStatement(current)) {
        throwInlineError(current, "@inline does not support labels.");
      }
      if ((ts.isFunctionDeclaration(current) || ts.isFunctionExpression(current) || ts.isArrowFunction(current))
        && current !== /** @type {TS.FunctionLikeDeclaration} */ (info.node)) {
        throwInlineError(current, "@inline does not support nested functions.");
      }
      if ((ts.isClassDeclaration(current) || ts.isClassExpression(current)) && current !== info.classNode) {
        throwInlineError(current, "@inline does not support nested classes.");
      }
      if (ts.isAwaitExpression(current)) {
        throwInlineError(current, "@inline does not support await.");
      }
      if (ts.isYieldExpression(current)) {
        throwInlineError(current, "@inline does not support yield.");
      }
      if (ts.isPropertyAccessExpression(current)) {
        const ownerSourceDefinition = tryResolveSourceDefinition(current.expression);
        if (ownerSourceDefinition !== undefined && getSourceDeclaration(ownerSourceDefinition) !== undefined && ts.isClassDeclaration(getSourceDeclaration(ownerSourceDefinition))) {
          const parent = current.parent;
          const inlineInfo = resolveInlineInfoFromReference(current);
          const directInlineCall = inlineInfo !== undefined
            && ts.isCallExpression(parent)
            && parent.expression === current
            && getSourceDefinitionKey(ownerSourceDefinition) === inlineInfo.classKey;
          if (!directInlineCall && !isAllowedRuntimePropertyAccess(current)) {
            throwInlineError(current, "@inline only allows direct inline static method calls on class values.");
          }
        } else if (!isAllowedRuntimePropertyAccess(current)) {
          const memberSymbol = checker.getSymbolAtLocation(current.name);
          const declaration = memberSymbol !== undefined && memberSymbol.declarations !== undefined ? memberSymbol.declarations[0] : undefined;
          if (declaration !== undefined && ts.isEnumMember(declaration)) {
            throwInlineError(current, "inline enum member access must resolve statically.");
          }
        }
      }
      if (ts.isElementAccessExpression(current)) {
        const ownerSourceDefinition = tryResolveSourceDefinition(current.expression);
        if (ownerSourceDefinition !== undefined && ts.isClassDeclaration(getSourceDeclaration(ownerSourceDefinition))) {
          throwInlineError(current, "@inline does not support computed runtime members on class values.");
        }
      }
      if (ts.isCallExpression(current)) {
        const inlineInfo = resolveInlineCallInfo(current);
        if (inlineInfo !== undefined) {
          inlineCalls.push({ calleeKey: inlineInfo.key, callExpression: current, context: getInlineCallContext(current) });
        } else if (tryClassifyAmbientGlobalCall(current) !== undefined) {
          // Ambient globals are tracked by the root identifier visit below.
        } else if (tryValidateMemberCall(current, localSymbols)) {
          // 保留局部值或宿主调用结果的 receiver。
        } else {
          if (!ts.isIdentifier(current.expression)) {
            throwInlineError(current.expression, "@inline only allows direct calls to exported function declarations or inline static methods.");
          }
          const callSourceDefinition = resolveSourceDefinition(program, current.expression);
          const callDeclaration = getSourceDeclaration(callSourceDefinition);
          if (callDeclaration === undefined || !ts.isFunctionDeclaration(callDeclaration) || callDeclaration.name === undefined || !ts.isSourceFile(callDeclaration.parent)) {
            throwInlineError(current.expression, "@inline only allows direct calls to top-level function declarations or inline static methods.");
          }
        }
      }
      if (ts.isIdentifier(current) && !isDeclarationNameIdentifier(current)) {
        const symbol = getIdentifierValueSymbol(current);
        const resolved = getAliasedSymbol(symbol);
        if (resolved === undefined) {
          throwInlineError(current, "inline body must not depend on unresolved runtime values.");
        }
        if (localSymbols.has(resolved)) {
          return;
        }
        const owner = getFunctionLikeOwner(current);
        if (owner !== info.node) {
          return;
        }
        const parent = current.parent;
        if (ts.isPropertyAccessExpression(parent) && parent.name === current) {
          return;
        }
        if (ts.isPropertyAssignment(parent) && parent.name === current) {
          return;
        }
        const ambientGlobalInfo = getAmbientGlobalInfo(current);
        if (ambientGlobalInfo !== undefined) {
          classifyAmbientGlobalUse(current, ambientGlobalInfo);
          addAmbientGlobalDependency(ambientGlobalDependencies, ambientGlobalInfo);
          return;
        }
        if (ts.isPropertyAccessExpression(parent) && parent.expression === current && isAllowedRuntimePropertyAccess(parent)) {
          const dependency = validateIdentifierDependency(symbol, current, info.sourceFile);
          if (dependency !== undefined) {
            runtimeDependencies.set(getSourceDefinitionKey(dependency.sourceDefinition), dependency.sourceDefinition);
            return;
          }
        }
        if (ts.isPropertyAccessExpression(parent) && parent.expression === current && ts.isCallExpression(parent.parent) && parent.parent.expression === parent) {
          const inlineInfo = resolveInlineInfoFromReference(parent);
          const resolvedSourceDefinition = tryResolveSourceDefinitionFromSymbol(resolved);
          if (inlineInfo !== undefined && resolvedSourceDefinition !== undefined && getSourceDefinitionKey(resolvedSourceDefinition) === inlineInfo.classKey) {
            return;
          }
        }
        const dependency = validateIdentifierDependency(symbol, current, info.sourceFile);
        if (dependency !== undefined) {
          runtimeDependencies.set(getSourceDefinitionKey(dependency.sourceDefinition), dependency.sourceDefinition);
          return;
        }
        throwInlineError(current, "inline body cannot capture module-local values or mutable state.");
      }
      if (ts.isThrowStatement(current)) {
        hasThrow = true;
      }
      validateNoForbiddenTypeQuery(ts.isVariableDeclaration(current) ? current.type : undefined);
      ts.forEachChild(current, visit);
    }
    visit(info.node.body);
    return {
      classification: "statement",
      hasThrow,
      inlineCalls,
      parameterCount: info.node.parameters.length,
      baseCost: countMethodBaseCost(info.node.body.statements),
      recursiveBaseCostLowerBound: 0,
      maxStatements: info.inlineOptions.maxStatements,
      runtimeDependencies: [...runtimeDependencies.values()].sort((left, right) => getSourceDefinitionKey(left).localeCompare(getSourceDefinitionKey(right))),
      ambientGlobalDependencies,
      invalidReason: undefined,
      expressionShape,
      finalized: false,
    };
  }

  function countMethodBaseCost(statements) {
    let count = 0;
    function visitStatement(statement) {
      count += 1;
      if (ts.isBlock(statement)) {
        for (const nested of statement.statements) {
          visitStatement(nested);
        }
      } else if (ts.isIfStatement(statement)) {
        visitStatement(statement.thenStatement);
        if (statement.elseStatement !== undefined) {
          visitStatement(statement.elseStatement);
        }
      } else if (ts.isForStatement(statement)
        || ts.isForInStatement(statement)
        || ts.isForOfStatement(statement)
        || ts.isWhileStatement(statement)
        || ts.isDoStatement(statement)) {
        visitStatement(statement.statement);
      } else if (ts.isSwitchStatement(statement)) {
        for (const clause of statement.caseBlock.clauses) {
          count += 1;
          for (const clauseStatement of clause.statements) {
            visitStatement(clauseStatement);
          }
        }
      }
    }
    for (const statement of statements) {
      visitStatement(statement);
    }
    return count;
  }

  function validateIdentifierDependency(symbol, node, currentSourceFile) {
    const rawSymbol = symbol;
    const declaration = rawSymbol !== undefined && rawSymbol.declarations !== undefined ? rawSymbol.declarations[0] : undefined;
    if (declaration !== undefined && ts.isImportClause(declaration) && declaration.name !== undefined) {
      throwInlineError(node, "@inline does not support default-import runtime dependencies.");
    }
    const sourceDefinition = resolveSourceDefinition(program, node);
    const sourceDeclaration = getSourceDeclaration(sourceDefinition);
    if (ts.isFunctionDeclaration(sourceDeclaration)) {
      return sourceDeclaration.name !== undefined && ts.isSourceFile(sourceDeclaration.parent)
        ? { sourceDefinition }
        : undefined;
    }
    if (ts.isClassDeclaration(sourceDeclaration) || ts.isEnumDeclaration(sourceDeclaration) || ts.isEnumMember(sourceDeclaration) || isTopLevelConstVariableDeclaration(sourceDeclaration) || ts.isMethodDeclaration(sourceDeclaration) || ts.isPropertyDeclaration(sourceDeclaration)) {
      return { sourceDefinition };
    }
    return undefined;
  }

  function buildInitialInlineSummaries() {
    for (const info of inlineInfoByKey.values()) {
      try {
        const summary = inspectInlineMethod(info);
        info.inlineCalls = summary.inlineCalls;
        info.summary = summary;
        inlineSummaryByKey.set(info.key, summary);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const summary = createInvalidSummary("invalid", message);
        info.inlineCalls = [];
        info.summary = summary;
        inlineSummaryByKey.set(info.key, summary);
      }
    }
  }

  /**
   * @param {Types.InlineInfo} info
   * @param {string[]} stack
   * @returns {Types.InlineSummary | undefined}
   */
  function finalizeInlineSummary(info, stack) {
    const cached = inlineSummaryByKey.get(info.key);
    if (cached !== undefined && cached.finalized) {
      return cached;
    }
    if (stack.includes(info.key)) {
      const cycleStart = stack.indexOf(info.key);
      const cyclePath = stack.slice(cycleStart).concat(info.key).map((key) => getMethodQualifiedName(getInlineInfoByKey(key)));
      const message = "[inline] " + formatNodeLocation(info.node.name) + " inline cycle detected: " + cyclePath.join(" -> ");
      const invalidSummary = createInvalidSummary("invalid", message);
      inlineSummaryByKey.set(info.key, invalidSummary);
      info.summary = invalidSummary;
      return invalidSummary;
    }
    const baseSummary = inlineSummaryByKey.get(info.key);
    if (baseSummary === undefined || baseSummary.invalidReason !== undefined) {
      return baseSummary;
    }
    stack.push(info.key);
    for (const call of baseSummary.inlineCalls) {
      const calleeInfo = getInlineInfoByKey(call.calleeKey);
      const calleeSummary = finalizeInlineSummary(calleeInfo, stack);
      if (calleeSummary.invalidReason !== undefined) {
        const invalidSummary = createInvalidSummary("invalid", calleeSummary.invalidReason);
        inlineSummaryByKey.set(info.key, invalidSummary);
        info.summary = invalidSummary;
        stack.pop();
        return invalidSummary;
      }
      if (call.context === "expression" && calleeSummary.classification !== "expression") {
        const message = "[inline] " + formatNodeLocation(call.callExpression) + " inline callee used in expression position must be expression-expandable.";
        const invalidSummary = createInvalidSummary("invalid", message);
        inlineSummaryByKey.set(info.key, invalidSummary);
        info.summary = invalidSummary;
        stack.pop();
        return invalidSummary;
      }
      for (const dependency of calleeSummary.ambientGlobalDependencies) {
        addAmbientGlobalDependency(baseSummary.ambientGlobalDependencies, dependency);
      }
    }
    baseSummary.recursiveBaseCostLowerBound = computeRecursiveBaseCostLowerBound(baseSummary);
    baseSummary.classification = canInlineMethodExpandAsExpression(info, stack)
      ? "expression"
      : "statement";
    baseSummary.finalized = true;
    stack.pop();
    return baseSummary;
  }

  function computeRecursiveBaseCostLowerBound(summary) {
    let total = summary.baseCost;
    for (const call of summary.inlineCalls) {
      if (call.context !== "statement") {
        continue;
      }
      const calleeSummary = getInlineSummary(getInlineInfoByKey(call.calleeKey), call.callExpression);
      if (calleeSummary.classification !== "expression") {
        total += calleeSummary.recursiveBaseCostLowerBound;
      }
    }
    return total;
  }

  function canInlineMethodExpandAsExpression(info, stack) {
    if (!info.summary.expressionShape || info.summary.hasThrow) {
      return false;
    }
    const returnStatement = info.node.body.statements[0];
    if (!ts.isReturnStatement(returnStatement) || returnStatement.expression === undefined) {
      return false;
    }
    return expressionSupportsExpressionInline(returnStatement.expression, stack);
  }

  function expressionSupportsExpressionInline(expression, stack) {
    let supported = true;
    function visit(node) {
      if (!supported) {
        return;
      }
      if (ts.isCallExpression(node)) {
        const inlineInfo = resolveInlineCallInfo(node);
        if (inlineInfo !== undefined) {
          const calleeSummary = finalizeInlineSummary(inlineInfo, stack);
          if (calleeSummary.invalidReason !== undefined || calleeSummary.classification !== "expression") {
            supported = false;
            return;
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(expression);
    return supported;
  }

  function finalizeValidation() {
    buildInitialInlineSummaries();
    for (const info of inlineInfoByKey.values()) {
      finalizeInlineSummary(info, []);
    }
    for (const info of inlineInfoByKey.values()) {
      const summary = inlineSummaryByKey.get(info.key);
      if (summary !== undefined && summary.invalidReason !== undefined) {
        throw new Error(summary.invalidReason);
      }
    }
  }

  /**
   * @param {Types.InlineInfo} info
   * @param {TS.Node} useSiteNode
   * @returns {Types.InlineSummary}
   */
  function getInlineSummary(info, useSiteNode) {
    const summary = info.summary ?? inlineSummaryByKey.get(info.key);
    if (summary === undefined) {
      throwInlineError(useSiteNode, "inline summary is missing.");
    }
    if (summary.invalidReason !== undefined) {
      throw new Error(summary.invalidReason);
    }
    return summary;
  }

  return { getInlineSummary, finalizeValidation };
}

module.exports = createSummaries;
