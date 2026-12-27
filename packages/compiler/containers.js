"use strict";

const {
  countedSymbolKind,
  publicModule,
  countedUsageError,
  publicCounted,
  createFileMatcher,
  getContainerKindFromExpression,
  getDirectContainerKind,
  isArrayType,
  isStringType,
  isWriteAccess,
} = require("./container-shared");

const DEFAULT_COUNTED_RUNTIME_MODULE = "@clock-p/runtime/counted-runtime";

function createArrayLengthTransform(program, config, extras) {
  const ts = extras !== undefined && extras.ts !== undefined ? extras.ts : require("typescript");
  require("./runtime-source").runtimeRoot(program);
  const checker = program.getTypeChecker();
  const fileMatcher = createFileMatcher(config ?? {}, {
    projectRoot: config !== undefined ? config.projectRoot : undefined,
  });
  const countedRuntimeModule = config !== undefined && typeof config.countedRuntimeModule === "string" && config.countedRuntimeModule.length > 0
    ? config.countedRuntimeModule
    : DEFAULT_COUNTED_RUNTIME_MODULE;

  return (context) => {
    const { factory } = context;

    let countedRuntimeNamespace = undefined;
    let needsCountedRuntimeImport = false;
    let countedMapSizesBinding = undefined;
    let countedSetSizesBinding = undefined;

    function getCountedRuntimeAccess(helperName) {
      needsCountedRuntimeImport = true;
      if (countedRuntimeNamespace === undefined) {
        countedRuntimeNamespace = factory.createUniqueName("__refractCountedRuntime");
      }
      return factory.createPropertyAccessExpression(countedRuntimeNamespace, helperName);
    }

    function getCountedSizeTableBinding(containerKind) {
      getCountedRuntimeAccess(getCountedSizeTableName(containerKind));

      if (containerKind === "counted-map") {
        if (countedMapSizesBinding === undefined) {
          countedMapSizesBinding = factory.createUniqueName("__refractCountedMapSizes");
        }
        return countedMapSizesBinding;
      }

      if (countedSetSizesBinding === undefined) {
        countedSetSizesBinding = factory.createUniqueName("__refractCountedSetSizes");
      }
      return countedSetSizesBinding;
    }

    function createConstTemp(prefix, initializer) {
      const identifier = factory.createUniqueName(prefix);
      const statement = factory.createVariableStatement(
        undefined,
        factory.createVariableDeclarationList([
          factory.createVariableDeclaration(identifier, undefined, undefined, initializer),
        ], ts.NodeFlags.Const),
      );
      return { identifier, statement };
    }

    function getCountedSizeTableName(containerKind) {
      return containerKind === "counted-map" ? "countedMapSizes" : "countedSetSizes";
    }

    function createCountedSizeGetExpression(containerKind, target) {
      const tableRef = getCountedSizeTableBinding(containerKind);
      const getExpr = factory.createCallExpression(
        factory.createPropertyAccessExpression(tableRef, "get"),
        undefined,
        [target],
      );
      return factory.createAsExpression(getExpr, factory.createKeywordTypeNode(ts.SyntaxKind.NumberKeyword));
    }

    function createCountedSizeSetStatement(containerKind, target, valueExpression) {
      const tableRef = getCountedSizeTableBinding(containerKind);
      return factory.createExpressionStatement(
        factory.createCallExpression(
          factory.createPropertyAccessExpression(tableRef, "set"),
          undefined,
          [target, valueExpression],
        ),
      );
    }

    function createCountedSizeDeltaExpression(containerKind, target, delta) {
      return factory.createBinaryExpression(
        createCountedSizeGetExpression(containerKind, target),
        factory.createToken(delta >= 0 ? ts.SyntaxKind.PlusToken : ts.SyntaxKind.MinusToken),
        factory.createNumericLiteral(Math.abs(delta)),
      );
    }

    function createIgnoredArgumentStatements(visitedArguments, startIndex) {
      const statements = [];
      for (let i = startIndex; i < visitedArguments.length; i += 1) {
        statements.push(createConstTemp("__countedIgnoredArg", visitedArguments[i]).statement);
      }
      return statements;
    }

    function createUndefinedExpression() {
      return factory.createVoidExpression(factory.createNumericLiteral(0));
    }

    function createCountedMutationIifeExpression(lowered) {
      const resultExpression = lowered.resultExpression !== undefined ? lowered.resultExpression : createUndefinedExpression();
      const body = factory.createBlock([
        ...lowered.statements,
        factory.createReturnStatement(resultExpression),
      ], true);
      const functionExpression = factory.createFunctionExpression(
        undefined,
        undefined,
        undefined,
        undefined,
        [],
        undefined,
        body,
      );
      return factory.createCallExpression(factory.createParenthesizedExpression(functionExpression), undefined, []);
    }

    function tryLowerCountedMutationCall(callExpression) {
      if (!ts.isCallExpression(callExpression)) {
        return undefined;
      }

      if (!ts.isPropertyAccessExpression(callExpression.expression)) {
        return undefined;
      }

      const receiver = callExpression.expression.expression;
      const methodName = callExpression.expression.name.text;
      const containerKind = getContainerKindFromExpression(ts, checker, receiver);
      if (containerKind !== "counted-map" && containerKind !== "counted-set") {
        return undefined;
      }

      const visitedReceiver = ts.visitNode(receiver, visitNode);
      const visitedArguments = callExpression.arguments.map((arg) => ts.visitNode(arg, visitNode));
      const statements = [];

      const receiverTemp = createConstTemp("__countedReceiver", visitedReceiver);
      statements.push(receiverTemp.statement);

      if (containerKind === "counted-map") {
        if (methodName === "set") {
          const keyExpression = visitedArguments.length >= 1 ? visitedArguments[0] : createUndefinedExpression();
          const valueExpression = visitedArguments.length >= 2 ? visitedArguments[1] : createUndefinedExpression();
          const keyTemp = createConstTemp("__countedKey", keyExpression);
          const valueTemp = createConstTemp("__countedValue", valueExpression);
          statements.push(keyTemp.statement, valueTemp.statement);
          statements.push(...createIgnoredArgumentStatements(visitedArguments, 2));

          const hasCall = factory.createCallExpression(
            factory.createPropertyAccessExpression(receiverTemp.identifier, "has"),
            undefined,
            [keyTemp.identifier],
          );
          const updateSize = createCountedSizeSetStatement(
            "counted-map",
            receiverTemp.identifier,
            createCountedSizeDeltaExpression("counted-map", receiverTemp.identifier, 1),
          );
          statements.push(factory.createIfStatement(
            factory.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, hasCall),
            factory.createBlock([updateSize], true),
            undefined,
          ));

          statements.push(factory.createExpressionStatement(
            factory.createCallExpression(
              factory.createPropertyAccessExpression(receiverTemp.identifier, "set"),
              undefined,
              [keyTemp.identifier, valueTemp.identifier],
            ),
          ));

          return {
            statements,
            resultExpression: receiverTemp.identifier,
          };
        }

        if (methodName === "delete") {
          const keyExpression = visitedArguments.length >= 1 ? visitedArguments[0] : createUndefinedExpression();
          const keyTemp = createConstTemp("__countedKey", keyExpression);
          statements.push(keyTemp.statement);
          statements.push(...createIgnoredArgumentStatements(visitedArguments, 1));

          const removedTemp = createConstTemp(
            "__countedRemoved",
            factory.createCallExpression(
              factory.createPropertyAccessExpression(receiverTemp.identifier, "delete"),
              undefined,
              [keyTemp.identifier],
            ),
          );
          statements.push(removedTemp.statement);

          const updateSize = createCountedSizeSetStatement(
            "counted-map",
            receiverTemp.identifier,
            createCountedSizeDeltaExpression("counted-map", receiverTemp.identifier, -1),
          );
          statements.push(factory.createIfStatement(
            removedTemp.identifier,
            factory.createBlock([updateSize], true),
            undefined,
          ));

          return {
            statements,
            resultExpression: removedTemp.identifier,
          };
        }

        if (methodName === "clear") {
          statements.push(...createIgnoredArgumentStatements(visitedArguments, 0));
          statements.push(factory.createExpressionStatement(
            factory.createCallExpression(
              factory.createPropertyAccessExpression(receiverTemp.identifier, "clear"),
              undefined,
              [],
            ),
          ));
          statements.push(createCountedSizeSetStatement(
            "counted-map",
            receiverTemp.identifier,
            factory.createNumericLiteral(0),
          ));

          return {
            statements,
            resultExpression: createUndefinedExpression(),
          };
        }
      }

      if (containerKind === "counted-set") {
        if (methodName === "add") {
          const valueExpression = visitedArguments.length >= 1 ? visitedArguments[0] : createUndefinedExpression();
          const valueTemp = createConstTemp("__countedValue", valueExpression);
          statements.push(valueTemp.statement);
          statements.push(...createIgnoredArgumentStatements(visitedArguments, 1));

          const hasCall = factory.createCallExpression(
            factory.createPropertyAccessExpression(receiverTemp.identifier, "has"),
            undefined,
            [valueTemp.identifier],
          );
          const updateSize = createCountedSizeSetStatement(
            "counted-set",
            receiverTemp.identifier,
            createCountedSizeDeltaExpression("counted-set", receiverTemp.identifier, 1),
          );
          statements.push(factory.createIfStatement(
            factory.createPrefixUnaryExpression(ts.SyntaxKind.ExclamationToken, hasCall),
            factory.createBlock([updateSize], true),
            undefined,
          ));

          statements.push(factory.createExpressionStatement(
            factory.createCallExpression(
              factory.createPropertyAccessExpression(receiverTemp.identifier, "add"),
              undefined,
              [valueTemp.identifier],
            ),
          ));

          return {
            statements,
            resultExpression: receiverTemp.identifier,
          };
        }

        if (methodName === "delete") {
          const valueExpression = visitedArguments.length >= 1 ? visitedArguments[0] : createUndefinedExpression();
          const valueTemp = createConstTemp("__countedValue", valueExpression);
          statements.push(valueTemp.statement);
          statements.push(...createIgnoredArgumentStatements(visitedArguments, 1));

          const removedTemp = createConstTemp(
            "__countedRemoved",
            factory.createCallExpression(
              factory.createPropertyAccessExpression(receiverTemp.identifier, "delete"),
              undefined,
              [valueTemp.identifier],
            ),
          );
          statements.push(removedTemp.statement);

          const updateSize = createCountedSizeSetStatement(
            "counted-set",
            receiverTemp.identifier,
            createCountedSizeDeltaExpression("counted-set", receiverTemp.identifier, -1),
          );
          statements.push(factory.createIfStatement(
            removedTemp.identifier,
            factory.createBlock([updateSize], true),
            undefined,
          ));

          return {
            statements,
            resultExpression: removedTemp.identifier,
          };
        }

        if (methodName === "clear") {
          statements.push(...createIgnoredArgumentStatements(visitedArguments, 0));
          statements.push(factory.createExpressionStatement(
            factory.createCallExpression(
              factory.createPropertyAccessExpression(receiverTemp.identifier, "clear"),
              undefined,
              [],
            ),
          ));
          statements.push(createCountedSizeSetStatement(
            "counted-set",
            receiverTemp.identifier,
            factory.createNumericLiteral(0),
          ));

          return {
            statements,
            resultExpression: createUndefinedExpression(),
          };
        }
      }

      return undefined;
    }

    function visitNode(node) {
      if (ts.isImportDeclaration(node) && node.moduleSpecifier.text === publicModule) {
        const clause = node.importClause;
        const names = clause.namedBindings;
        const keep = names.elements.filter(s => !["CountedMap", "CountedSet"].includes((s.propertyName ?? s.name).text));
        if (!keep.length) return undefined;
        return factory.updateImportDeclaration(node, node.modifiers, factory.updateImportClause(clause,
          clause.isTypeOnly, clause.name, factory.updateNamedImports(names, keep)), node.moduleSpecifier, node.attributes);
      }
      if (ts.isExpressionStatement(node)) {
        const lowered = tryLowerCountedMutationCall(node.expression);
        if (lowered !== undefined) {
          return lowered.statements;
        }
      }

      if (ts.isVariableStatement(node) && node.declarationList.declarations.length === 1) {
        const declaration = node.declarationList.declarations[0];
        if (declaration.initializer !== undefined && ts.isCallExpression(declaration.initializer)) {
          const lowered = tryLowerCountedMutationCall(declaration.initializer);
          if (lowered !== undefined && lowered.resultExpression !== undefined) {
            const updatedDeclaration = factory.updateVariableDeclaration(
              declaration,
              declaration.name,
              declaration.exclamationToken,
              ts.visitNode(declaration.type, visitNode),
              lowered.resultExpression,
            );
            const updatedDeclarationList = factory.updateVariableDeclarationList(node.declarationList, [updatedDeclaration]);
            const updatedVariableStatement = factory.updateVariableStatement(node, node.modifiers, updatedDeclarationList);
            return [...lowered.statements, updatedVariableStatement];
          }
        }
      }

      if (ts.isTypeReferenceNode(node)) {
        const kind = countedSymbolKind(ts, checker, checker.getSymbolAtLocation(ts.getOriginalNode(node.typeName)));
        if (kind === "counted-map") {
          return ts.setTextRange(factory.updateTypeReferenceNode(node, factory.createIdentifier("Map"), ts.visitNodes(node.typeArguments, visitNode)), node);
        }

        if (kind === "counted-set") {
          return ts.setTextRange(factory.updateTypeReferenceNode(node, factory.createIdentifier("Set"), ts.visitNodes(node.typeArguments, visitNode)), node);
        }
      }

      if (ts.isPropertyAccessExpression(node)) {
        const propertyName = node.name.text;
        // inline 会重建 receiver；类型属于原始程序，代码仍使用访问后的 receiver。
        const expressionType = checker.getTypeAtLocation(ts.getOriginalNode(node).expression);
        const containerKind = getDirectContainerKind(ts, checker, expressionType);
        const visitedExpression = ts.visitNode(node.expression, visitNode);

        if (propertyName === "length") {
          const isLengthCompatible = isArrayType(ts, checker, expressionType) || isStringType(ts, checker, expressionType);
          if (isLengthCompatible && !isWriteAccess(ts, node)) {
            const sizeAccess = ts.isPropertyAccessChain(node)
              ? factory.createPropertyAccessChain(visitedExpression, undefined, factory.createIdentifier("size"))
              : factory.createPropertyAccessExpression(visitedExpression, factory.createIdentifier("size"));
            const replacement = ts.isPropertyAccessChain(node)
              ? factory.createCallChain(sizeAccess, undefined, undefined, [])
              : factory.createCallExpression(sizeAccess, undefined, []);
            return ts.setTextRange(replacement, node);
          }
        }

        const parent = node.parent;
        if (propertyName === "size" && !isWriteAccess(ts, node) && (parent === undefined || !ts.isCallExpression(parent) || parent.expression !== node)) {
          if (containerKind === "counted-map") {
            return ts.setTextRange(createCountedSizeGetExpression("counted-map", visitedExpression), node);
          }

          if (containerKind === "counted-set") {
            return ts.setTextRange(createCountedSizeGetExpression("counted-set", visitedExpression), node);
          }
        }

        return ts.visitEachChild(node, visitNode, context);
      }

      if (ts.isCallExpression(node)) {
        const lowered = tryLowerCountedMutationCall(node);
        if (lowered !== undefined) {
          return ts.setTextRange(createCountedMutationIifeExpression(lowered), node);
        }

        return ts.visitEachChild(node, visitNode, context);
      }

      if (ts.isNewExpression(node)) {
        const directKind = getDirectContainerKind(ts, checker, checker.getTypeAtLocation(node));
        const visitedArguments = node.arguments !== undefined ? node.arguments.map((arg) => ts.visitNode(arg, visitNode)) : [];

        if (directKind === "counted-map") {
          return ts.setTextRange(factory.createCallExpression(getCountedRuntimeAccess("createCountedMap"), ts.visitNodes(node.typeArguments, visitNode), visitedArguments), node);
        }

        if (directKind === "counted-set") {
          return ts.setTextRange(factory.createCallExpression(getCountedRuntimeAccess("createCountedSet"), ts.visitNodes(node.typeArguments, visitNode), visitedArguments), node);
        }

        return ts.visitEachChild(node, visitNode, context);
      }

      return ts.visitEachChild(node, visitNode, context);
    }

    return (sourceFile) => {
      if (sourceFile.isDeclarationFile || !fileMatcher(sourceFile.fileName)) {
        return sourceFile;
      }

      countedRuntimeNamespace = undefined;
      needsCountedRuntimeImport = false;
      countedMapSizesBinding = undefined;
      countedSetSizesBinding = undefined;

      const original = ts.getOriginalNode(sourceFile);
      // rbxtsc rechecks the lowered native types. Retain author diagnostics on public
      // constructors, type arguments and mutating calls before their non-nil bounds disappear.
      const constrained = [];
      function validate(node) {
        if ((ts.isNewExpression(node) || ts.isTypeReferenceNode(node)) && publicCounted(checker.getTypeAtLocation(node)) ||
            ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
            ["set", "add"].includes(node.expression.name.text) && publicCounted(checker.getTypeAtLocation(node.expression.expression))) {
          constrained.push([node.getStart(original), node.end]);
        }
        const message = countedUsageError(ts, checker, node);
        if (message) {
          const {line, character} = original.getLineAndCharacterOfPosition(node.getStart(original));
          throw new Error(original.fileName + ":" + (line + 1) + ":" + (character + 1) + " " + message);
        }
        ts.forEachChild(node, validate);
      }
      validate(original);
      if (constrained.length) {
        const d = program.getSemanticDiagnostics(original).find(d =>
          [2322, 2344, 2345, 2379, 2554, 2558, 2769].includes(d.code) &&
          constrained.some(([start,end]) => start <= d.start && d.start < end));
        if (d) {
          const pos = original.getLineAndCharacterOfPosition(d.start);
          throw Error(original.fileName + ":" + (pos.line+1) + ":" + (pos.character+1) + " TS" + d.code + " " +
            ts.flattenDiagnosticMessageText(d.messageText, " "));
        }
      }
      const transformed = ts.visitNode(sourceFile, visitNode);
      if (!needsCountedRuntimeImport || countedRuntimeNamespace === undefined) {
        return transformed;
      }

      const importDeclaration = factory.createImportDeclaration(
        undefined,
        factory.createImportClause(false, undefined, factory.createNamespaceImport(countedRuntimeNamespace)),
        factory.createStringLiteral(countedRuntimeModule),
      );

      const runtimeBindings = [];
      if (countedMapSizesBinding !== undefined) {
        runtimeBindings.push(factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(
              countedMapSizesBinding,
              undefined,
              undefined,
              getCountedRuntimeAccess("countedMapSizes"),
            ),
          ], ts.NodeFlags.Const),
        ));
      }
      if (countedSetSizesBinding !== undefined) {
        runtimeBindings.push(factory.createVariableStatement(
          undefined,
          factory.createVariableDeclarationList([
            factory.createVariableDeclaration(
              countedSetSizesBinding,
              undefined,
              undefined,
              getCountedRuntimeAccess("countedSetSizes"),
            ),
          ], ts.NodeFlags.Const),
        ));
      }

      return factory.updateSourceFile(transformed, [importDeclaration, ...runtimeBindings, ...transformed.statements]);
    };
  };
}

module.exports = createArrayLengthTransform;
module.exports.createArrayLengthTransform = createArrayLengthTransform;
