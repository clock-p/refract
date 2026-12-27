// @ts-check
"use strict";

/** @import * as TS from "typescript" */
/** @import * as Types from "../transform-types" */

/**
 * 降低宿主表达式并展开语句体，保持实参、控制流和结果写入的顺序。
 * @param {ReturnType<typeof import("./declarations.js")>} declarations
 * @param {ReturnType<typeof import("./bindings.js")>} bindings
 * @param {ReturnType<typeof import("./summaries.js")>} summaries
 * @param {ReturnType<typeof import("./expressions.js")>} expressions
 * @param {Types.InlineRun} run
 * @param {Types.InlineHosts} hosts
 */
function createStatements(declarations, bindings, summaries, expressions, run, hosts) {
  const { visitNode, tryExpandStatementInline, tryExpandIfConditionInline } = hosts;
  const { factory, pass } = run;
  const {
    ts, checker, throwInlineError, getAliasedSymbol, getMethodQualifiedName, setRenameEntry,
    getInlineInfoByKey, resolveInlineCallInfo,
  } = declarations;
  const {
    isAssignmentOperator, canDirectlySubstituteEffectiveInlineArgument, canDirectlySubstituteInlineArgument,
    inlineParameterIsWritten,
  } = bindings;
  const { getInlineSummary } = summaries;
  const {
    validateAmbientGlobalsAtUltimateUseSite, preserveOriginalNode, createUndefinedValue,
    tryCreateInlineConstantExpression, createExpressionTypeNode, materializeInlineTypeNode, cloneExpression,
    createRenameMap, createInlineExpressionArgumentPlans, expandInlineExpression,
  } = expressions;

  /**
   * @param {readonly TS.Statement[]} statements
   * @returns {number}
   */
  function countStatementFragments(statements) {
    let count = 0;
    function visitStatement(statement) {
      count += 1;
      if (ts.isBlock(statement)) {
        for (const nested of statement.statements) {
          visitStatement(nested);
        }
      } else if (ts.isLabeledStatement(statement)) {
        visitStatement(statement.statement);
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

  function getStatementTargetCost(target) {
    return (target.kind === "variable" ? 1 : 0) + (target.prefixStatements?.length ?? 0);
  }

  function createTargetAssignment(target, value) {
    const assignmentTarget = target.expression ?? factory.createIdentifier(target.name);
    const assignedValue = target.compoundOperator === undefined
      ? value
      : factory.createBinaryExpression(
        factory.createIdentifier(target.previousValueName),
        target.compoundOperator,
        value,
      );
    return factory.createExpressionStatement(factory.createAssignment(assignmentTarget, assignedValue));
  }

  function captureInlineHostExpression(expression, state, baseName) {
    const tempName = state.nextFreshName(baseName);
    return {
      name: tempName,
      statement: factory.createVariableStatement(
        undefined,
        factory.createVariableDeclarationList([
          factory.createVariableDeclaration(factory.createIdentifier(tempName), undefined, undefined, expression),
        ], ts.NodeFlags.Const),
      ),
    };
  }

  function lowerInlineExpressionForStatementHost(node, state, stack, parentExpansion) {
    const constantExpression = tryCreateInlineConstantExpression(node);
    if (constantExpression !== undefined) {
      return { statements: [], expression: constantExpression };
    }
    const cloneFallback = (expression) => parentExpansion === undefined
      ? ts.visitNode(expression, visitNode)
      : cloneExpression(expression, parentExpansion);
    const cloneTypeNode = (typeNode) => parentExpansion === undefined
      ? ts.factory.cloneNode(typeNode)
      : materializeInlineTypeNode(typeNode, parentExpansion.ultimateUseSite);
    if (ts.isCallExpression(node)) {
      const inlineInfo = resolveInlineCallInfo(node);
      if (inlineInfo !== undefined) {
        const summary = getInlineSummary(inlineInfo, node);
        const argumentPlans = summary.classification === "expression"
          ? createInlineExpressionArgumentPlans(node, inlineInfo, parentExpansion)
          : undefined;
        if (argumentPlans !== undefined) {
          return {
            statements: [],
            expression: expandInlineExpression(
              node,
              inlineInfo,
              state,
              stack.slice(),
              parentExpansion?.ultimateUseSite ?? node,
              parentExpansion,
              argumentPlans,
            ),
          };
        }
        const resultName = state.nextFreshName("nested_result");
        return {
          statements: expandInlineStatement(
            node,
            inlineInfo,
            state,
            stack.slice(),
            { kind: "variable", name: resultName, flags: ts.NodeFlags.Const },
            parentExpansion,
          ),
          expression: factory.createIdentifier(resultName),
        };
      }
      if (ts.isIdentifier(node.expression) && node.questionDotToken === undefined) {
        const loweredArguments = node.arguments.map((argument) => {
          const expression = ts.isSpreadElement(argument) ? argument.expression : argument;
          return {
            lowered: lowerInlineExpressionForStatementHost(expression, state, stack, parentExpansion),
            spread: ts.isSpreadElement(argument),
          };
        });
        if (loweredArguments.some(({ lowered }) => lowered.statements.length > 0)) {
          if (loweredArguments.some(({ spread }) => spread)) {
            throwInlineError(node, "inline expression hoisting does not support spread arguments because spread iteration timing cannot be preserved.");
          }
          const callee = captureInlineHostExpression(cloneFallback(node.expression), state, "callee");
          const statements = [callee.statement];
          const finalArguments = [];
          for (const { lowered, spread } of loweredArguments) {
            statements.push(...lowered.statements);
            const argument = captureInlineHostExpression(lowered.expression, state, "call_arg");
            statements.push(argument.statement);
            const argumentExpression = factory.createIdentifier(argument.name);
            finalArguments.push(spread ? factory.createSpreadElement(argumentExpression) : argumentExpression);
          }
          return {
            statements,
            expression: factory.createCallExpression(
              factory.createIdentifier(callee.name),
              node.typeArguments?.map((typeArgument) => ts.factory.cloneNode(typeArgument)),
              finalArguments,
            ),
          };
        }
      }
      return { statements: [], expression: cloneFallback(node) };
    }
    if (ts.isParenthesizedExpression(node)) {
      const lowered = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
      return { statements: lowered.statements, expression: factory.createParenthesizedExpression(lowered.expression) };
    }
    if (ts.isNonNullExpression(node)) {
      const lowered = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
      return { statements: lowered.statements, expression: factory.createNonNullExpression(lowered.expression) };
    }
    if (ts.isAsExpression(node)) {
      const lowered = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
      return { statements: lowered.statements, expression: factory.createAsExpression(lowered.expression, cloneTypeNode(node.type)) };
    }
    if (ts.isTypeAssertionExpression(node)) {
      const lowered = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
      return { statements: lowered.statements, expression: factory.createTypeAssertion(cloneTypeNode(node.type), lowered.expression) };
    }
    if (ts.isSatisfiesExpression?.(node)) {
      const lowered = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
      return { statements: lowered.statements, expression: factory.createSatisfiesExpression(lowered.expression, cloneTypeNode(node.type)) };
    }
    if (ts.isPropertyAccessExpression(node)) {
      const lowered = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
      return {
        statements: lowered.statements,
        // 保留实参访问的类型来源，后续容器 transform 才能识别数组/字符串长度。
        expression: preserveOriginalNode(factory.createPropertyAccessExpression(lowered.expression, factory.createIdentifier(node.name.text)), node),
      };
    }
    if (ts.isElementAccessExpression(node) && node.argumentExpression !== undefined) {
      const receiver = lowerInlineExpressionForStatementHost(node.expression, state, stack, parentExpansion);
      const key = lowerInlineExpressionForStatementHost(node.argumentExpression, state, stack, parentExpansion);
      const statements = [...receiver.statements];
      let receiverExpression = receiver.expression;
      if (key.statements.length > 0) {
        const capturedReceiver = captureInlineHostExpression(receiverExpression, state, "element_receiver");
        statements.push(capturedReceiver.statement);
        receiverExpression = factory.createIdentifier(capturedReceiver.name);
      }
      statements.push(...key.statements);
      return {
        statements,
        expression: preserveOriginalNode(factory.createElementAccessExpression(receiverExpression, key.expression), node),
      };
    }
    if (ts.isPrefixUnaryExpression(node)
      && node.operator !== ts.SyntaxKind.PlusPlusToken
      && node.operator !== ts.SyntaxKind.MinusMinusToken) {
      const lowered = lowerInlineExpressionForStatementHost(node.operand, state, stack, parentExpansion);
      return {
        statements: lowered.statements,
        expression: factory.createPrefixUnaryExpression(node.operator, lowered.expression),
      };
    }
    if (ts.isConditionalExpression(node)) {
      const condition = lowerInlineExpressionForStatementHost(node.condition, state, stack, parentExpansion);
      const whenTrue = lowerInlineExpressionForStatementHost(node.whenTrue, state, stack, parentExpansion);
      const whenFalse = lowerInlineExpressionForStatementHost(node.whenFalse, state, stack, parentExpansion);
      if (whenTrue.statements.length === 0 && whenFalse.statements.length === 0) {
        return {
          statements: condition.statements,
          expression: factory.createConditionalExpression(
            condition.expression,
            factory.createToken(ts.SyntaxKind.QuestionToken),
            whenTrue.expression,
            factory.createToken(ts.SyntaxKind.ColonToken),
            whenFalse.expression,
          ),
        };
      }
      const resultName = state.nextFreshName("conditional_result");
      const resultDeclaration = factory.createVariableStatement(
        undefined,
        factory.createVariableDeclarationList([
          factory.createVariableDeclaration(
            factory.createIdentifier(resultName),
            factory.createToken(ts.SyntaxKind.ExclamationToken),
            createExpressionTypeNode(node, parentExpansion?.ultimateUseSite ?? node),
            undefined,
          ),
        ], ts.NodeFlags.Let),
      );
      const assignResult = (lowered) => factory.createBlock([
        ...lowered.statements,
        factory.createExpressionStatement(factory.createAssignment(factory.createIdentifier(resultName), lowered.expression)),
      ], true);
      return {
        statements: [
          ...condition.statements,
          resultDeclaration,
          factory.createIfStatement(condition.expression, assignResult(whenTrue), assignResult(whenFalse)),
        ],
        expression: factory.createIdentifier(resultName),
      };
    }
    if (ts.isBinaryExpression(node)) {
      const left = lowerInlineExpressionForStatementHost(node.left, state, stack, parentExpansion);
      const right = lowerInlineExpressionForStatementHost(node.right, state, stack, parentExpansion);
      const shortCircuit = node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
        || node.operatorToken.kind === ts.SyntaxKind.BarBarToken
        || node.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken;
      if (shortCircuit && right.statements.length > 0) {
        const capturedLeft = captureInlineHostExpression(left.expression, state, "short_circuit_left");
        const resultName = state.nextFreshName("short_circuit_result");
        const resultDeclaration = factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(
              factory.createIdentifier(resultName),
              undefined,
              undefined,
              factory.createIdentifier(capturedLeft.name),
            ),
          ], ts.NodeFlags.Let),
        );
        let evaluateRightCondition;
        if (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
          evaluateRightCondition = factory.createIdentifier(capturedLeft.name);
        } else if (node.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
          evaluateRightCondition = factory.createPrefixUnaryExpression(
            ts.SyntaxKind.ExclamationToken,
            factory.createIdentifier(capturedLeft.name),
          );
        } else {
          evaluateRightCondition = factory.createBinaryExpression(
            factory.createBinaryExpression(
              factory.createIdentifier(capturedLeft.name),
              ts.SyntaxKind.EqualsEqualsEqualsToken,
              createUndefinedValue(),
            ),
            ts.SyntaxKind.BarBarToken,
            factory.createBinaryExpression(
              factory.createIdentifier(capturedLeft.name),
              ts.SyntaxKind.EqualsEqualsEqualsToken,
              factory.createNull(),
            ),
          );
        }
        return {
          statements: [
            ...left.statements,
            capturedLeft.statement,
            resultDeclaration,
            factory.createIfStatement(
              evaluateRightCondition,
              factory.createBlock([
                ...right.statements,
                factory.createExpressionStatement(factory.createAssignment(factory.createIdentifier(resultName), right.expression)),
              ], true),
            ),
          ],
          expression: factory.createIdentifier(resultName),
        };
      }
      if (isAssignmentOperator(node.operatorToken.kind) && (left.statements.length > 0 || right.statements.length > 0)) {
        throwInlineError(node, "inline expression hoisting does not support assignment expressions.");
      }
      const statements = [...left.statements];
      let leftExpression = left.expression;
      if (right.statements.length > 0) {
        const capturedLeft = captureInlineHostExpression(leftExpression, state, "binary_left");
        statements.push(capturedLeft.statement);
        leftExpression = factory.createIdentifier(capturedLeft.name);
      }
      statements.push(...right.statements);
      return {
        statements,
        expression: factory.createBinaryExpression(leftExpression, node.operatorToken.kind, right.expression),
      };
    }
    return { statements: [], expression: cloneFallback(node) };
  }

  function estimateInlineStatementLowerBound(callExpression, info, target) {
    const summary = getInlineSummary(info, callExpression);
    let parameterCaptureCount = 0;
    for (let index = 0; index < callExpression.arguments.length; index++) {
      const argument = callExpression.arguments[index];
      if (!canDirectlySubstituteInlineArgument(info, index, argument, undefined, callExpression)) {
        parameterCaptureCount += 1;
      }
    }
    for (let index = callExpression.arguments.length; index < summary.parameterCount; index++) {
      if (inlineParameterIsWritten(info, index)) {
        parameterCaptureCount += 1;
      }
    }
    return parameterCaptureCount
      + summary.recursiveBaseCostLowerBound
      + 1
      + getStatementTargetCost(target);
  }

  /**
   * @param {TS.CallExpression} callExpression
   * @param {Types.InlineInfo} info
   * @param {Types.InlineFileState} state
   * @param {Types.Expansion | undefined} parentExpansion
   */
  function createInlineStatementArgumentPlans(callExpression, info, state, parentExpansion) {
    const summary = getInlineSummary(info, callExpression);
    const typeEnclosingNode = parentExpansion?.ultimateUseSite ?? callExpression;
    const actual = [];
    for (let index = 0; index < callExpression.arguments.length; index++) {
      const argument = callExpression.arguments[index];
      if (ts.isSpreadElement(argument)) {
        throwInlineError(argument, "@inline does not support spread arguments.");
      }
      const reservedTempName = state.nextFreshName(index < summary.parameterCount ? "arg" : "extra_arg");
      const loweredArgument = lowerInlineExpressionForStatementHost(
        argument,
        state,
        parentExpansion?.stack ?? [],
        parentExpansion,
      );
      const parameter = info.node.parameters[index];
      let mode = "evaluate-only";
      if (parameter !== undefined) {
        mode = loweredArgument.statements.length === 0
          && canDirectlySubstituteEffectiveInlineArgument(
            info,
            index,
            loweredArgument.expression,
            undefined,
            callExpression,
          )
          ? "direct"
          : "capture";
      }
      const written = mode === "capture" && inlineParameterIsWritten(info, index);
      actual.push({
        parameter,
        loweredExpression: loweredArgument.expression,
        prefixStatements: loweredArgument.statements,
        mode,
        reservedTempName,
        declarationFlags: written ? ts.NodeFlags.Let : ts.NodeFlags.Const,
        typeNode: written ? createExpressionTypeNode(parameter.name, typeEnclosingNode) : undefined,
      });
    }
    const missing = [];
    for (let index = callExpression.arguments.length; index < summary.parameterCount; index++) {
      const parameter = info.node.parameters[index];
      const written = inlineParameterIsWritten(info, index);
      missing.push({
        parameter,
        mode: written ? "capture-undefined" : "direct-undefined",
        declarationFlags: written ? ts.NodeFlags.Let : undefined,
        typeNode: written ? createExpressionTypeNode(parameter.name, typeEnclosingNode) : undefined,
      });
    }
    return { actual, missing };
  }

  function assertInlineStatementBudgetNotObviouslyExceeded(callExpression, info, target) {
    const summary = getInlineSummary(info, callExpression);
    const estimatedLowerBound = estimateInlineStatementLowerBound(callExpression, info, target);
    if (estimatedLowerBound > summary.maxStatements) {
      throwInlineError(callExpression, "inline expansion obviously exceeds the configured statement/fragment limit.");
    }
  }

  function cloneBindingName(name, renameBySymbol) {
    if (!ts.isIdentifier(name)) {
      throw new Error("inline binding clone only supports identifiers.");
    }
    const rawSymbol = checker.getSymbolAtLocation(name);
    const symbol = getAliasedSymbol(rawSymbol);
    const renamed = (symbol !== undefined ? renameBySymbol.get(symbol) : undefined) ?? (rawSymbol !== undefined ? renameBySymbol.get(rawSymbol) : undefined);
    return factory.createIdentifier(renamed ?? name.text);
  }

  function cloneVariableDeclarationList(declarationList, expansion) {
    const declarations = declarationList.declarations.map((declaration) => factory.createVariableDeclaration(
      cloneBindingName(declaration.name, expansion.renameBySymbol),
      declaration.exclamationToken,
      declaration.type !== undefined
        ? materializeInlineTypeNode(declaration.type, expansion.ultimateUseSite)
        : undefined,
      declaration.initializer !== undefined ? cloneExpression(declaration.initializer, expansion) : undefined,
    ));
    return factory.createVariableDeclarationList(declarations, declarationList.flags);
  }

  function cloneVariableStatement(statement, expansion) {
    return factory.createVariableStatement(undefined, cloneVariableDeclarationList(statement.declarationList, expansion));
  }

  /**
   * @param {readonly TS.Statement[]} statements
   * @param {Types.Expansion} expansion
   * @param {string | undefined} resultTarget
   * @param {string | undefined} didReturnName
   * @returns {TS.Statement[]}
   */
  function cloneStatementList(statements, expansion, resultTarget, didReturnName) {
    const out = [];
    for (const statement of statements) {
      const replacement = rewriteStatement(statement, expansion, resultTarget, didReturnName);
      for (const nextStatement of replacement) {
        out.push(nextStatement);
      }
    }
    return out;
  }

  function statementContainsReturn(statement) {
    if (ts.isReturnStatement(statement)) {
      return true;
    }
    if (ts.isBlock(statement)) {
      return statement.statements.some(statementContainsReturn);
    }
    if (ts.isIfStatement(statement)) {
      return statementContainsReturn(statement.thenStatement)
        || (statement.elseStatement !== undefined && statementContainsReturn(statement.elseStatement));
    }
    if (ts.isForStatement(statement)
      || ts.isForInStatement(statement)
      || ts.isForOfStatement(statement)
      || ts.isWhileStatement(statement)
      || ts.isDoStatement(statement)) {
      return statementContainsReturn(statement.statement);
    }
    if (ts.isSwitchStatement(statement)) {
      return statement.caseBlock.clauses.some((clause) => clause.statements.some(statementContainsReturn));
    }
    return false;
  }

  function statementListContainsReturn(statements) {
    return statements.some(statementContainsReturn);
  }

  function canLowerTrailingReturnWithoutLabel(statements) {
    if (statements.length === 0) {
      return false;
    }
    const trailing = statements[statements.length - 1];
    if (!ts.isReturnStatement(trailing)) {
      return false;
    }
    for (let index = 0; index < statements.length - 1; index++) {
      if (statementContainsReturn(statements[index])) {
        return false;
      }
    }
    if (trailing.expression !== undefined && ts.isCallExpression(trailing.expression)) {
      const inlineInfo = resolveInlineCallInfo(trailing.expression);
      if (inlineInfo !== undefined && getInlineSummary(inlineInfo, trailing.expression).classification !== "expression") {
        return false;
      }
    }
    return true;
  }

  function wrapRewrittenStatement(statements) {
    return statements.length === 1 ? statements[0] : factory.createBlock(statements, true);
  }

  function createDidReturnWrite(didReturnName) {
    if (didReturnName === undefined) {
      throw new Error("inline structured return requires a didReturn target.");
    }
    return factory.createExpressionStatement(factory.createAssignment(factory.createIdentifier(didReturnName), factory.createTrue()));
  }

  function createDidReturnPropagation(didReturnName) {
    if (didReturnName === undefined) {
      throw new Error("inline structured return propagation requires a didReturn target.");
    }
    return factory.createIfStatement(
      factory.createIdentifier(didReturnName),
      factory.createBreakStatement(),
      undefined,
    );
  }

  function cloneLoopBody(statement, expansion, resultTarget, didReturnName) {
    return ts.isBlock(statement)
      ? factory.createBlock(cloneStatementList(statement.statements, expansion, resultTarget, didReturnName), true)
      : wrapRewrittenStatement(rewriteStatement(statement, expansion, resultTarget, didReturnName));
  }

  function cloneForInitializer(initializer, expansion) {
    if (initializer === undefined) {
      return undefined;
    }
    return ts.isVariableDeclarationList(initializer)
      ? cloneVariableDeclarationList(initializer, expansion)
      : cloneExpression(initializer, expansion);
  }

  function rewriteStatement(statement, expansion, resultTarget, didReturnName) {
    if (ts.isReturnStatement(statement)) {
      if (statement.expression !== undefined && ts.isCallExpression(statement.expression)) {
        const inlineInfo = resolveInlineCallInfo(statement.expression);
        const inlineSummary = inlineInfo !== undefined ? getInlineSummary(inlineInfo, statement.expression) : undefined;
        if (inlineInfo !== undefined && inlineSummary !== undefined && inlineSummary.classification !== "expression") {
          /** @type {Types.StatementTarget} */
          const nestedTarget = resultTarget !== undefined
            ? { kind: "assign", name: resultTarget }
            : { kind: "void" };
          return [
            ...expandInlineStatement(statement.expression, inlineInfo, expansion.state, expansion.stack.slice(), nestedTarget, expansion),
            createDidReturnWrite(didReturnName),
            factory.createBreakStatement(),
          ];
        }
      }
      if (statement.expression !== undefined) {
        const clonedExpression = cloneExpression(statement.expression, expansion);
        return [
          resultTarget === undefined
            ? factory.createExpressionStatement(clonedExpression)
            : factory.createExpressionStatement(factory.createAssignment(factory.createIdentifier(resultTarget), clonedExpression)),
          createDidReturnWrite(didReturnName),
          factory.createBreakStatement(),
        ];
      }
      return [createDidReturnWrite(didReturnName), factory.createBreakStatement()];
    }
    if (ts.isThrowStatement(statement)) {
      return [factory.createThrowStatement(statement.expression !== undefined ? cloneExpression(statement.expression, expansion) : undefined)];
    }
    if (ts.isVariableStatement(statement)) {
      const nested = tryExpandStatementInline(statement, expansion.state, expansion.stack, expansion);
      if (nested !== undefined) {
        return nested;
      }
      return [cloneVariableStatement(statement, expansion)];
    }
    if (ts.isExpressionStatement(statement)) {
      const nested = tryExpandStatementInline(statement, expansion.state, expansion.stack, expansion);
      if (nested !== undefined) {
        return nested;
      }
      return [factory.createExpressionStatement(cloneExpression(statement.expression, expansion))];
    }
    if (ts.isIfStatement(statement)) {
      const nested = tryExpandIfConditionInline(
        statement,
        expansion.state,
        expansion.stack,
        expansion,
        resultTarget,
        didReturnName,
      );
      if (nested !== undefined) {
        return [nested];
      }
      return [factory.createIfStatement(
        cloneExpression(statement.expression, expansion),
        ts.isBlock(statement.thenStatement)
          ? factory.createBlock(cloneStatementList(statement.thenStatement.statements, expansion, resultTarget, didReturnName), true)
          : wrapRewrittenStatement(rewriteStatement(statement.thenStatement, expansion, resultTarget, didReturnName)),
        statement.elseStatement === undefined
          ? undefined
          : ts.isBlock(statement.elseStatement)
            ? factory.createBlock(cloneStatementList(statement.elseStatement.statements, expansion, resultTarget, didReturnName), true)
            : wrapRewrittenStatement(rewriteStatement(statement.elseStatement, expansion, resultTarget, didReturnName)),
      )];
    }
    if (ts.isBlock(statement)) {
      return [factory.createBlock(cloneStatementList(statement.statements, expansion, resultTarget, didReturnName), true)];
    }
    if (ts.isForStatement(statement)) {
      const loop = factory.createForStatement(
        cloneForInitializer(statement.initializer, expansion),
        statement.condition !== undefined ? cloneExpression(statement.condition, expansion) : undefined,
        statement.incrementor !== undefined ? cloneExpression(statement.incrementor, expansion) : undefined,
        cloneLoopBody(statement.statement, expansion, resultTarget, didReturnName),
      );
      return statementContainsReturn(statement) ? [loop, createDidReturnPropagation(didReturnName)] : [loop];
    }
    if (ts.isForInStatement(statement)) {
      const loop = factory.createForInStatement(
        cloneForInitializer(statement.initializer, expansion),
        cloneExpression(statement.expression, expansion),
        cloneLoopBody(statement.statement, expansion, resultTarget, didReturnName),
      );
      return statementContainsReturn(statement) ? [loop, createDidReturnPropagation(didReturnName)] : [loop];
    }
    if (ts.isForOfStatement(statement)) {
      const loop = factory.createForOfStatement(
        statement.awaitModifier,
        cloneForInitializer(statement.initializer, expansion),
        cloneExpression(statement.expression, expansion),
        cloneLoopBody(statement.statement, expansion, resultTarget, didReturnName),
      );
      return statementContainsReturn(statement) ? [loop, createDidReturnPropagation(didReturnName)] : [loop];
    }
    if (ts.isWhileStatement(statement)) {
      const loop = factory.createWhileStatement(
        cloneExpression(statement.expression, expansion),
        cloneLoopBody(statement.statement, expansion, resultTarget, didReturnName),
      );
      return statementContainsReturn(statement) ? [loop, createDidReturnPropagation(didReturnName)] : [loop];
    }
    if (ts.isDoStatement(statement)) {
      const loop = factory.createDoStatement(
        cloneLoopBody(statement.statement, expansion, resultTarget, didReturnName),
        cloneExpression(statement.expression, expansion),
      );
      return statementContainsReturn(statement) ? [loop, createDidReturnPropagation(didReturnName)] : [loop];
    }
    if (ts.isSwitchStatement(statement)) {
      const clauses = statement.caseBlock.clauses.map((clause) => ts.isCaseClause(clause)
        ? factory.createCaseClause(
          cloneExpression(clause.expression, expansion),
          cloneStatementList(clause.statements, expansion, resultTarget, didReturnName),
        )
        : factory.createDefaultClause(cloneStatementList(clause.statements, expansion, resultTarget, didReturnName)));
      const switchStatement = factory.createSwitchStatement(
        cloneExpression(statement.expression, expansion),
        factory.createCaseBlock(clauses),
      );
      return statementContainsReturn(statement) ? [switchStatement, createDidReturnPropagation(didReturnName)] : [switchStatement];
    }
    if (ts.isBreakStatement(statement)) {
      return [factory.createBreakStatement()];
    }
    if (ts.isContinueStatement(statement)) {
      return [factory.createContinueStatement()];
    }
    throwInlineError(statement, "inline body contains an unsupported statement kind.");
  }

  /**
   * @param {TS.CallExpression} callExpression
   * @param {Types.InlineInfo} info
   * @param {Types.InlineFileState} state
   * @param {string[]} stack
   * @param {Types.StatementTarget} target
   * @param {Types.Expansion} [parentExpansion]
   * @returns {TS.Statement[]}
   */
  function expandInlineStatement(callExpression, info, state, stack, target, parentExpansion) {
    const summary = getInlineSummary(info, callExpression);
    const ultimateUseSite = parentExpansion?.ultimateUseSite ?? callExpression;
    validateAmbientGlobalsAtUltimateUseSite(summary, ultimateUseSite, state);
    if (stack.includes(info.key)) {
      const cyclePath = stack.concat(info.key).map((key) => getMethodQualifiedName(getInlineInfoByKey(key)));
      throwInlineError(callExpression, "inline cycle detected: " + cyclePath.join(" -> "));
    }
    let expressionArgumentPlans;
    if (parentExpansion === undefined
      && summary.classification === "expression"
      && (target.prefixStatements?.length ?? 0) === 0) {
      expressionArgumentPlans = createInlineExpressionArgumentPlans(callExpression, info, undefined);
    }
    if (expressionArgumentPlans !== undefined) {
      const result = expandInlineExpression(
        callExpression,
        info,
        state,
        stack.slice(),
        ultimateUseSite,
        undefined,
        expressionArgumentPlans,
      );
      if (target.kind === "return") {
        return [factory.createReturnStatement(result)];
      }
      if (target.kind === "variable") {
        return [factory.createVariableStatement(
          target.modifiers,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(factory.createIdentifier(target.name), undefined, undefined, result),
          ], target.flags),
        )];
      }
      if (target.kind === "assign") {
        return [createTargetAssignment(target, result)];
      }
      return [factory.createExpressionStatement(result)];
    }
    assertInlineStatementBudgetNotObviouslyExceeded(callExpression, info, target);
    stack.push(info.key);
    const renameState = createRenameMap(info, state);
    const renameBySymbol = renameState.renameBySymbol;
    const renameByName = renameState.renameByName;
    const statements = [...(target.prefixStatements ?? [])];
    const argumentPlans = createInlineStatementArgumentPlans(callExpression, info, state, parentExpansion);
    for (const argumentPlan of argumentPlans.actual) {
      statements.push(...argumentPlan.prefixStatements);
      if (argumentPlan.mode === "direct") {
        const parameter = argumentPlan.parameter;
        setRenameEntry(
          renameBySymbol,
          renameByName,
          checker.getSymbolAtLocation(parameter.name),
          parameter.name.text,
          argumentPlan.loweredExpression,
        );
        continue;
      }
      statements.push(factory.createVariableStatement(
        undefined,
        factory.createVariableDeclarationList([
          factory.createVariableDeclaration(
            factory.createIdentifier(argumentPlan.reservedTempName),
            undefined,
            argumentPlan.typeNode,
            argumentPlan.loweredExpression,
          ),
        ], argumentPlan.declarationFlags),
      ));
      if (argumentPlan.mode === "capture") {
        const parameter = argumentPlan.parameter;
        setRenameEntry(
          renameBySymbol,
          renameByName,
          checker.getSymbolAtLocation(parameter.name),
          parameter.name.text,
          argumentPlan.reservedTempName,
        );
      }
    }
    for (const missingPlan of argumentPlans.missing) {
      const parameter = missingPlan.parameter;
      const parameterSymbol = checker.getSymbolAtLocation(parameter.name);
      if (missingPlan.mode === "direct-undefined") {
        setRenameEntry(renameBySymbol, renameByName, parameterSymbol, parameter.name.text, createUndefinedValue());
        continue;
      }
      // 缺失且被写入的形参沿用 createRenameMap 预分配的局部名。
      const parameterName = /** @type {string} */ (renameBySymbol.get(parameterSymbol) ?? renameByName.get(parameter.name.text));
      statements.push(factory.createVariableStatement(
        undefined,
        factory.createVariableDeclarationList([
          factory.createVariableDeclaration(
            factory.createIdentifier(parameterName),
            factory.createToken(ts.SyntaxKind.ExclamationToken),
            missingPlan.typeNode,
            undefined,
          ),
        ], missingPlan.declarationFlags),
      ));
    }
    const expansion = { info, state, stack, renameBySymbol, renameByName, ultimateUseSite };
    const sourceBodyStatements = info.node.body.statements;
    const lowersTrailingReturn = canLowerTrailingReturnWithoutLabel(sourceBodyStatements);
    const writesTrailingReturnDirectly = lowersTrailingReturn
      && (target.kind === "return" || target.kind === "assign");
    const resultName = target.kind === "variable"
      ? target.name
      : target.kind === "void" || writesTrailingReturnDirectly
        ? undefined
        : state.nextFreshName("result");
    if (target.kind === "variable") {
      statements.push(factory.createVariableStatement(
        target.modifiers,
        factory.createVariableDeclarationList([
          factory.createVariableDeclaration(
            factory.createIdentifier(target.name),
            factory.createToken(ts.SyntaxKind.ExclamationToken),
            createExpressionTypeNode(callExpression, ultimateUseSite),
            undefined,
          ),
        ], ts.NodeFlags.Let),
      ));
    } else if (resultName !== undefined) {
      statements.push(factory.createVariableStatement(
        undefined,
        factory.createVariableDeclarationList([
          factory.createVariableDeclaration(
            factory.createIdentifier(resultName),
            factory.createToken(ts.SyntaxKind.ExclamationToken),
            createExpressionTypeNode(callExpression, ultimateUseSite),
            undefined,
          ),
        ], ts.NodeFlags.Let),
      ));
    }
    if (lowersTrailingReturn) {
      const trailingReturn = /** @type {TS.ReturnStatement} */ (sourceBodyStatements[sourceBodyStatements.length - 1]);
      const bodyStatements = cloneStatementList(sourceBodyStatements.slice(0, -1), expansion, resultName, undefined);
      const trailingExpression = trailingReturn.expression === undefined
        ? createUndefinedValue()
        : cloneExpression(trailingReturn.expression, expansion);
      if (target.kind === "return") {
        bodyStatements.push(factory.createReturnStatement(trailingReturn.expression === undefined ? undefined : trailingExpression));
      } else if (target.kind === "assign") {
        bodyStatements.push(createTargetAssignment(target, trailingExpression));
      } else if (resultName === undefined) {
        if (trailingReturn.expression !== undefined) {
          bodyStatements.push(factory.createExpressionStatement(trailingExpression));
        }
      } else {
        bodyStatements.push(factory.createExpressionStatement(factory.createAssignment(factory.createIdentifier(resultName), trailingExpression)));
      }
      statements.push(factory.createBlock(bodyStatements, true));
    } else if (statementListContainsReturn(sourceBodyStatements)) {
      const didReturnName = state.nextFreshName("did_return");
      statements.push(factory.createVariableStatement(
        undefined,
        factory.createVariableDeclarationList([
          factory.createVariableDeclaration(factory.createIdentifier(didReturnName), undefined, undefined, factory.createFalse()),
        ], ts.NodeFlags.Let),
      ));
      const bodyStatements = cloneStatementList(sourceBodyStatements, expansion, resultName, didReturnName);
      statements.push(factory.createDoStatement(factory.createBlock(bodyStatements, true), factory.createFalse()));
    } else {
      const bodyStatements = cloneStatementList(sourceBodyStatements, expansion, resultName, undefined);
      statements.push(factory.createBlock(bodyStatements, true));
    }
    if (target.kind === "return" && !writesTrailingReturnDirectly) {
      statements.push(factory.createReturnStatement(resultName !== undefined ? factory.createIdentifier(resultName) : undefined));
    } else if (target.kind === "assign" && !writesTrailingReturnDirectly) {
      statements.push(createTargetAssignment(target, resultName !== undefined ? factory.createIdentifier(resultName) : createUndefinedValue()));
    }
    if (countStatementFragments(statements) > summary.maxStatements) {
      throwInlineError(callExpression, "inline expansion exceeds the configured statement/fragment limit.");
    }
    pass?.noteExpansion?.(info, statements, state);
    stack.pop();
    return statements;
  }

  return {
    lowerInlineExpressionForStatementHost, cloneBindingName, cloneStatementList, wrapRewrittenStatement,
    rewriteStatement, expandInlineStatement,
  };
}

module.exports = createStatements;
