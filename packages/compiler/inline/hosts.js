// @ts-check
"use strict";

/** @import * as TS from "typescript" */
/** @import * as Types from "../transform-types" */

const createExpressions = require("./expressions.js");
const createStatements = require("./statements.js");

/**
 * 识别调用所在的宿主语句，递归访问语法树并在文件结束时注入依赖。
 * @param {ReturnType<typeof import("./declarations.js")>} declarations
 * @param {ReturnType<typeof import("./bindings.js")>} bindings
 * @param {ReturnType<typeof import("./summaries.js")>} summaries
 * @param {Types.InlineRun} run
 * @returns {TS.Transformer<TS.SourceFile>}
 */
function createHosts(declarations, bindings, summaries, run) {
  // 传入提升后的函数本身。递归展开沿用当前访问器和栈，不需要延迟查找。
  const expressions = createExpressions(declarations, bindings, summaries, run, visitNode);
  const statementExpansion = createStatements(declarations, bindings, summaries, expressions, run, {
    visitNode, tryExpandStatementInline, tryExpandIfConditionInline,
  });
  const { context, factory, pass } = run;
  const {
    ts, hasInlineDecorator, getModifiersWithoutInlineDecorator,
    removeCanonicalInlineImport, resolveInlineCallInfo, resolveInlineInfoFromReference, mayContainInlineCall,
  } = declarations;
  /** @type {typeof declarations.throwInlineError} */
  const throwInlineError = declarations.throwInlineError;
  const {
    isAssignmentOperator, inlineCompoundBinaryOperatorByAssignmentOperator, identifierBindingMayBeReassigned,
    isCaptureStableInlineArgument, getIdentifierReplacement,
  } = bindings;
  const { getInlineSummary } = summaries;
  const {
    createTransformState, cloneExpression, createInlineExpressionArgumentPlans, expandInlineExpression,
  } = expressions;
  const {
    lowerInlineExpressionForStatementHost, cloneBindingName, cloneStatementList, wrapRewrittenStatement,
    rewriteStatement, expandInlineStatement,
  } = statementExpansion;

  function statementArraysEqual(left, right) {
    if (left.length !== right.length) {
      return false;
    }
    for (let index = 0; index < left.length; index++) {
      if (left[index] !== right[index]) {
        return false;
      }
    }
    return true;
  }

  function finishInlineAssignmentTarget(target, assignmentOperator, state) {
    if (assignmentOperator === ts.SyntaxKind.EqualsToken) {
      return target;
    }
    const compoundOperator = inlineCompoundBinaryOperatorByAssignmentOperator.get(assignmentOperator);
    if (compoundOperator === undefined) {
      return undefined;
    }
    const previousValueName = state.nextFreshName("assign_previous");
    const assignmentTarget = target.expression ?? factory.createIdentifier(target.name);
    const prefixStatements = target.prefixStatements ?? [];
    prefixStatements.push(factory.createVariableStatement(
      undefined,
      factory.createVariableDeclarationList([
        factory.createVariableDeclaration(
          factory.createIdentifier(previousValueName),
          undefined,
          undefined,
          ts.factory.cloneNode(assignmentTarget),
        ),
      ], ts.NodeFlags.Const),
    ));
    return { ...target, compoundOperator, previousValueName, prefixStatements };
  }

  function inlineAssignmentRhsMayHaveEffects(callExpression, inlineInfo) {
    const summary = getInlineSummary(inlineInfo, callExpression);
    if (summary.classification !== "expression") {
      return true;
    }
    function expressionMayHaveEffects(node, activeInlineKeys) {
      if (ts.isCallExpression(node)
        && node.questionDotToken === undefined
        && /** @type {TS.LeftHandSideExpression & { questionDotToken?: TS.QuestionDotToken }} */ (node.expression).questionDotToken === undefined) {
        const nestedInfo = resolveInlineCallInfo(node);
        if (nestedInfo !== undefined) {
          const nestedSummary = getInlineSummary(nestedInfo, node);
          if (nestedSummary.classification !== "expression" || activeInlineKeys.has(nestedInfo.key)) {
            return true;
          }
          for (const argument of node.arguments) {
            if (ts.isSpreadElement(argument) || expressionMayHaveEffects(argument, activeInlineKeys)) {
              return true;
            }
          }
          const nestedReturn = nestedInfo.node.body.statements[0];
          if (!ts.isReturnStatement(nestedReturn) || nestedReturn.expression === undefined) {
            return true;
          }
          const nestedKeys = new Set(activeInlineKeys);
          nestedKeys.add(nestedInfo.key);
          return expressionMayHaveEffects(nestedReturn.expression, nestedKeys);
        }
        return true;
      }
      if (ts.isCallExpression(node)
        || ts.isNewExpression(node)
        || ts.isTaggedTemplateExpression(node)
        || ts.isAwaitExpression(node)
        || ts.isYieldExpression(node)
        || ts.isDeleteExpression(node)
        || (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind))
        || ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node))
          && (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken))) {
        return true;
      }
      let hasEffects = false;
      ts.forEachChild(node, (child) => {
        if (!hasEffects && expressionMayHaveEffects(child, activeInlineKeys)) {
          hasEffects = true;
        }
      });
      return hasEffects;
    }
    for (const argument of callExpression.arguments) {
      if (ts.isSpreadElement(argument) || expressionMayHaveEffects(argument, new Set([inlineInfo.key]))) {
        return true;
      }
    }
    const returnStatement = inlineInfo.node.body.statements[0];
    return !ts.isReturnStatement(returnStatement)
      || returnStatement.expression === undefined
      || expressionMayHaveEffects(returnStatement.expression, new Set([inlineInfo.key]));
  }

  function createInlineAssignmentTarget(node, state, parentExpansion, assignmentOperator, captureMutableBindings) {
    function originalIdentifierBindingMayBeReassigned(identifier) {
      if (parentExpansion === undefined) {
        return identifierBindingMayBeReassigned(identifier);
      }
      const replacement = getIdentifierReplacement(identifier, parentExpansion);
      if (replacement === undefined) {
        return identifierBindingMayBeReassigned(identifier);
      }
      if (typeof replacement === "string") {
        return false;
      }
      return ts.isIdentifier(replacement) && identifierBindingMayBeReassigned(replacement);
    }

    let target;
    if (ts.isIdentifier(node)) {
      const targetIdentifier = parentExpansion === undefined
        ? factory.createIdentifier(node.text)
        : cloneExpression(node, parentExpansion);
      if (!ts.isIdentifier(targetIdentifier)) {
        return undefined;
      }
      target = { kind: "assign", name: targetIdentifier.text };
      return finishInlineAssignmentTarget(target, assignmentOperator, state);
    }
    if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) {
      return undefined;
    }
    const cloneHostExpression = (expression) => parentExpansion === undefined
      ? ts.visitNode(expression, visitNode)
      : cloneExpression(expression, parentExpansion);
    const clonedReceiver = cloneHostExpression(node.expression);
    const prefixStatements = [];
    let receiverExpression = clonedReceiver;
    if ((!ts.isIdentifier(clonedReceiver) && clonedReceiver.kind !== ts.SyntaxKind.ThisKeyword)
      || (captureMutableBindings
        && ts.isIdentifier(clonedReceiver)
        && ts.isIdentifier(node.expression)
        && originalIdentifierBindingMayBeReassigned(node.expression))) {
      const receiverName = state.nextFreshName("assign_receiver");
      prefixStatements.push(factory.createVariableStatement(
        undefined,
        factory.createVariableDeclarationList([
          factory.createVariableDeclaration(
            factory.createIdentifier(receiverName),
            undefined,
            undefined,
            clonedReceiver,
          ),
        ], ts.NodeFlags.Const),
      ));
      receiverExpression = factory.createIdentifier(receiverName);
    }
    if (ts.isPropertyAccessExpression(node)) {
      if (!ts.isIdentifier(node.name)) {
        return undefined;
      }
      target = {
        kind: "assign",
        expression: factory.createPropertyAccessExpression(receiverExpression, factory.createIdentifier(node.name.text)),
        prefixStatements,
      };
    } else {
      if (node.argumentExpression === undefined) {
        return undefined;
      }
      const clonedKey = cloneHostExpression(node.argumentExpression);
      let keyExpression = clonedKey;
      if ((!ts.isIdentifier(clonedKey) && !isCaptureStableInlineArgument(clonedKey))
        || (captureMutableBindings
          && ts.isIdentifier(clonedKey)
          && ts.isIdentifier(node.argumentExpression)
          && originalIdentifierBindingMayBeReassigned(node.argumentExpression))) {
        const keyName = state.nextFreshName("assign_key");
        prefixStatements.push(factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(
              factory.createIdentifier(keyName),
              undefined,
              undefined,
              clonedKey,
            ),
          ], ts.NodeFlags.Const),
        ));
        keyExpression = factory.createIdentifier(keyName);
      }
      target = {
        kind: "assign",
        expression: factory.createElementAccessExpression(receiverExpression, keyExpression),
        prefixStatements,
      };
    }
    return finishInlineAssignmentTarget(target, assignmentOperator, state);
  }

  /**
   * @param {TS.Statement} statement
   * @param {Types.InlineFileState} state
   * @param {string[]} stack
   * @param {Types.Expansion} [parentExpansion]
   * @returns {TS.Statement[] | undefined}
   */
  function tryExpandStatementInline(statement, state, stack, parentExpansion) {
    let callExpression;
    let target;
    let assignmentTargetNode;
    let assignmentOperator;
    if (ts.isReturnStatement(statement) && statement.expression !== undefined && ts.isCallExpression(statement.expression)) {
      callExpression = statement.expression;
      target = { kind: "return" };
    } else if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
      const declaration = statement.declarationList.declarations[0];
      if (declaration.initializer !== undefined && ts.isCallExpression(declaration.initializer) && ts.isIdentifier(declaration.name)) {
        callExpression = declaration.initializer;
        const targetName = parentExpansion === undefined
          ? declaration.name.text
          : cloneBindingName(declaration.name, parentExpansion.renameBySymbol).text;
        target = { kind: "variable", name: targetName, flags: statement.declarationList.flags, modifiers: statement.modifiers };
      }
    } else if (ts.isExpressionStatement(statement) && ts.isCallExpression(statement.expression)) {
      callExpression = statement.expression;
      target = { kind: "void" };
    } else if (ts.isExpressionStatement(statement)
      && ts.isBinaryExpression(statement.expression)
      && isAssignmentOperator(statement.expression.operatorToken.kind)
      && ts.isCallExpression(statement.expression.right)) {
      callExpression = statement.expression.right;
      assignmentTargetNode = statement.expression.left;
      assignmentOperator = statement.expression.operatorToken.kind;
    }
    if (callExpression === undefined) {
      return undefined;
    }
    const inlineInfo = resolveInlineCallInfo(callExpression);
    if (inlineInfo === undefined) {
      return undefined;
    }
    if (assignmentTargetNode !== undefined && assignmentOperator !== undefined) {
      target = createInlineAssignmentTarget(
        assignmentTargetNode,
        state,
        parentExpansion,
        assignmentOperator,
        inlineAssignmentRhsMayHaveEffects(callExpression, inlineInfo),
      );
    }
    if (target === undefined) {
      return undefined;
    }
    return expandInlineStatement(callExpression, inlineInfo, state, stack.slice(), target, parentExpansion);
  }

  /**
   * @param {TS.IfStatement} statement
   * @param {Types.InlineFileState} state
   * @param {string[]} stack
   * @param {Types.Expansion} [parentExpansion]
   * @param {string} [resultTarget]
   * @param {string} [didReturnName]
   * @returns {TS.Statement | undefined}
   */
  function tryExpandIfConditionInline(statement, state, stack, parentExpansion, resultTarget, didReturnName) {
    const cloneHostExpression = (expression) => parentExpansion === undefined
      ? ts.visitNode(expression, visitNode)
      : cloneExpression(expression, parentExpansion);
    const transformBranch = (branch) => {
      if (parentExpansion === undefined) {
        return ts.visitNode(branch, visitNode);
      }
      if (ts.isBlock(branch)) {
        return factory.createBlock(
          cloneStatementList(branch.statements, parentExpansion, resultTarget, didReturnName),
          true,
        );
      }
      return wrapRewrittenStatement(rewriteStatement(branch, parentExpansion, resultTarget, didReturnName));
    };
    let callExpression;
    let guardExpression;
    let negateResult = false;
    const condition = statement.expression;
    if (ts.isCallExpression(condition)) {
      callExpression = condition;
    } else if (ts.isPrefixUnaryExpression(condition)
      && condition.operator === ts.SyntaxKind.ExclamationToken
      && ts.isCallExpression(condition.operand)) {
      callExpression = condition.operand;
      negateResult = true;
    }
    if (callExpression === undefined) {
      if (!mayContainInlineCall(condition)) {
        return undefined;
      }
      const loweredCondition = lowerInlineExpressionForStatementHost(condition, state, stack, parentExpansion);
      if (loweredCondition.statements.length === 0) {
        return undefined;
      }
      return factory.createBlock([
        ...loweredCondition.statements,
        factory.updateIfStatement(
          statement,
          loweredCondition.expression,
          transformBranch(statement.thenStatement),
          statement.elseStatement !== undefined ? transformBranch(statement.elseStatement) : undefined,
        ),
      ], true);
    }
    const inlineInfo = resolveInlineCallInfo(callExpression);
    if (inlineInfo === undefined) {
      return undefined;
    }
    const argumentPlans = createInlineExpressionArgumentPlans(callExpression, inlineInfo, parentExpansion);
    if (argumentPlans !== undefined) {
      const summary = getInlineSummary(inlineInfo, callExpression);
      if (summary.classification === "expression") {
        const visitedGuardExpression = guardExpression !== undefined
          ? cloneHostExpression(guardExpression)
          : undefined;
        const expandedCondition = expandInlineExpression(
          callExpression,
          inlineInfo,
          state,
          stack.slice(),
          parentExpansion?.ultimateUseSite ?? callExpression,
          parentExpansion,
          argumentPlans,
        );
        const finalCondition = visitedGuardExpression !== undefined
          ? factory.updateBinaryExpression(
            /** @type {TS.BinaryExpression} */ (condition),
            visitedGuardExpression,
            /** @type {TS.BinaryExpression} */ (condition).operatorToken,
            expandedCondition,
          )
          : negateResult
            ? factory.updatePrefixUnaryExpression(/** @type {TS.PrefixUnaryExpression} */ (condition), expandedCondition)
            : expandedCondition;
        return factory.updateIfStatement(
          statement,
          finalCondition,
          transformBranch(statement.thenStatement),
          statement.elseStatement !== undefined ? transformBranch(statement.elseStatement) : undefined,
        );
      }
    }
    const conditionName = state.nextFreshName("condition");
    const expanded = expandInlineStatement(
      callExpression,
      inlineInfo,
      state,
      stack.slice(),
      { kind: "assign", name: conditionName },
      parentExpansion,
    );
    /** @type {TS.Statement[]} */
    const statements = [factory.createVariableStatement(
      undefined,
      factory.createVariableDeclarationList([
        factory.createVariableDeclaration(factory.createIdentifier(conditionName), undefined, undefined, factory.createFalse()),
      ], ts.NodeFlags.Let),
    )];
    if (guardExpression === undefined) {
      statements.push(...expanded);
    } else {
      statements.push(factory.createIfStatement(
        cloneHostExpression(guardExpression),
        factory.createBlock(expanded, true),
      ));
    }
    const finalCondition = negateResult
      ? factory.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, factory.createIdentifier(conditionName))
      : factory.createIdentifier(conditionName);
    statements.push(factory.updateIfStatement(
      statement,
      finalCondition,
      transformBranch(statement.thenStatement),
      statement.elseStatement !== undefined ? transformBranch(statement.elseStatement) : undefined,
    ));
    return factory.createBlock(statements, true);
  }

  function tryLowerStatementHostExpression(statement, state, stack) {
    if (ts.isReturnStatement(statement) && statement.expression !== undefined) {
      if (!mayContainInlineCall(statement.expression)) {
        return undefined;
      }
      const lowered = lowerInlineExpressionForStatementHost(statement.expression, state, stack, undefined);
      return lowered.statements.length === 0
        ? undefined
        : [...lowered.statements, factory.updateReturnStatement(statement, lowered.expression)];
    }
    if (ts.isVariableStatement(statement) && statement.declarationList.declarations.length === 1) {
      const declaration = statement.declarationList.declarations[0];
      if (declaration.initializer === undefined || !ts.isIdentifier(declaration.name)) {
        return undefined;
      }
      if (!mayContainInlineCall(declaration.initializer)) {
        return undefined;
      }
      const lowered = lowerInlineExpressionForStatementHost(declaration.initializer, state, stack, undefined);
      if (lowered.statements.length === 0) {
        return undefined;
      }
      const updatedDeclaration = factory.updateVariableDeclaration(
        declaration,
        declaration.name,
        declaration.exclamationToken,
        declaration.type,
        lowered.expression,
      );
      return [
        ...lowered.statements,
        factory.updateVariableStatement(
          statement,
          statement.modifiers,
          factory.updateVariableDeclarationList(statement.declarationList, [updatedDeclaration]),
        ),
      ];
    }
    if (ts.isExpressionStatement(statement)) {
      if (!mayContainInlineCall(statement.expression)) {
        return undefined;
      }
      const lowered = lowerInlineExpressionForStatementHost(statement.expression, state, stack, undefined);
      return lowered.statements.length === 0
        ? undefined
        : [...lowered.statements, factory.updateExpressionStatement(statement, lowered.expression)];
    }
    return undefined;
  }

  function validateInlineUsage(node) {
    if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) {
      return;
    }
    const inlineInfo = resolveInlineInfoFromReference(node);
    if (inlineInfo === undefined) {
      return;
    }
    if (!ts.isPropertyAccessExpression(node)) {
      throwInlineError(node, "@inline method can only be used as a direct property-access call.");
    }
    if (!ts.isCallExpression(node.parent) || node.parent.expression !== node) {
      throwInlineError(node, "@inline method can only be used as a direct property-access call.");
    }
    resolveInlineCallInfo(node.parent);
  }

  function validateInlineTypeQueryUsage(node) {
    if (!ts.isTypeQueryNode(node)) {
      return;
    }
    const inlineInfo = resolveInlineInfoFromReference(node.exprName);
    if (inlineInfo !== undefined) {
      throwInlineError(node, "@inline method cannot be used in typeof type query.");
    }
  }

  /**
   * @param {readonly TS.Statement[]} statements
   * @param {Types.InlineFileState} state
   * @param {string[]} stack
   * @returns {TS.Statement[]}
   */
  function transformStatementList(statements, state, stack) {
    const out = [];
    for (const statement of statements) {
      const expanded = tryExpandStatementInline(statement, state, stack);
      if (expanded !== undefined) {
        out.push(...expanded);
        continue;
      }
      const lowered = tryLowerStatementHostExpression(statement, state, stack);
      if (lowered !== undefined) {
        out.push(...lowered);
        continue;
      }
      const visited = ts.visitNode(statement, visitNode);
      if (visited !== undefined) {
        out.push(visited);
      }
    }
    return out;
  }

  /** @type {Types.InlineFileState | undefined} */
  let currentState = undefined;

  /**
   * @param {TS.Node} node
   * @returns {TS.VisitResult<TS.Node | undefined>}
   */
  function visitNode(node) {
    validateInlineUsage(node);
    validateInlineTypeQueryUsage(node);
    if (ts.isClassDeclaration(node)) {
      const hasInlineMember = node.members.some((member) => ts.isMethodDeclaration(member) && hasInlineDecorator(member));
      if (!hasInlineMember) {
        return ts.visitEachChild(node, visitNode, context);
      }
      const members = node.members.map((member) => {
        if (!ts.isMethodDeclaration(member) || !hasInlineDecorator(member)) {
          return ts.visitEachChild(member, visitNode, context);
        }
        return factory.updateMethodDeclaration(
          member,
          getModifiersWithoutInlineDecorator(member),
          member.asteriskToken,
          member.name,
          member.questionToken,
          member.typeParameters,
          member.parameters,
          member.type,
          member.body,
        );
      });
      return factory.updateClassDeclaration(
        node,
        getModifiersWithoutInlineDecorator(node),
        node.name,
        node.typeParameters,
        node.heritageClauses,
        members,
      );
    }
    if (ts.isSourceFile(node)) {
      const state = createTransformState(node);
      const previousState = currentState;
      currentState = state;
      const statements = transformStatementList(node.statements, state, []);
      const transformedStatements = pass?.finishSource?.(statements, state) ?? statements;
      currentState = previousState;
      if (!state.importManager.hasPendingImports()
        && state.ambientAliasStatements.length === 0
        && statementArraysEqual(node.statements, transformedStatements)) {
        return node;
      }
      const injectedStatements = state.importManager.inject(transformedStatements);
      if (state.ambientAliasStatements.length === 0) {
        return factory.updateSourceFile(node, injectedStatements);
      }
      let aliasInsertIndex = 0;
      while (aliasInsertIndex < injectedStatements.length && ts.isImportDeclaration(injectedStatements[aliasInsertIndex])) {
        aliasInsertIndex += 1;
      }
      return factory.updateSourceFile(node, [
        ...injectedStatements.slice(0, aliasInsertIndex),
        ...state.ambientAliasStatements,
        ...injectedStatements.slice(aliasInsertIndex),
      ]);
    }
    if (ts.isImportDeclaration(node)) {
      return removeCanonicalInlineImport(node, factory);
    }
    if (pass?.afterMethod && ts.isMethodDeclaration(node) && node.body !== undefined) {
      const method = ts.visitEachChild(node, visitNode, context);
      return pass.afterMethod(method);
    }
    if (ts.isBlock(node)) {
      const transformedStatements = transformStatementList(node.statements, currentState, []);
      if (statementArraysEqual(node.statements, transformedStatements)) {
        return node;
      }
      return factory.updateBlock(node, transformedStatements);
    }
    if (ts.isCaseClause(node)) {
      const transformedStatements = transformStatementList(node.statements, currentState, []);
      if (statementArraysEqual(node.statements, transformedStatements)) {
        return node;
      }
      return factory.updateCaseClause(node, node.expression, transformedStatements);
    }
    if (ts.isDefaultClause(node)) {
      const transformedStatements = transformStatementList(node.statements, currentState, []);
      if (statementArraysEqual(node.statements, transformedStatements)) {
        return node;
      }
      return factory.updateDefaultClause(node, transformedStatements);
    }
    if (ts.isIfStatement(node)) {
      const expanded = tryExpandIfConditionInline(node, currentState, []);
      if (expanded !== undefined) {
        return expanded;
      }
    }
    if (ts.isCallExpression(node)) {
      const inlineInfo = resolveInlineCallInfo(node);
      if (inlineInfo !== undefined) {
        const summary = getInlineSummary(inlineInfo, node);
        if (summary.classification !== "expression") {
          throwInlineError(node, "inline call requires a statement-level host context.");
        }
        return expandInlineExpression(node, inlineInfo, currentState, []);
      }
    }
    return ts.visitEachChild(node, visitNode, context);
  }

  return (sourceFile) => {
    if (sourceFile.isDeclarationFile) {
      return sourceFile;
    }
    return /** @type {TS.SourceFile} */ (ts.visitNode(sourceFile, visitNode));
  };
}

module.exports = createHosts;
