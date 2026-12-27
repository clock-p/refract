"use strict";

const { createOptionalChainSupport } = require("./optional-support.js");

function createOptionalChainTransform(program, config, extras) {
  const ts = extras !== undefined && extras.ts !== undefined ? extras.ts : require("typescript");
  const target = config !== undefined && typeof config.target === "string"
    ? config.target
    : "roblox";
  const optionalChainSupport = createOptionalChainSupport(ts);

  function parseStatement(sourceText) {
    const file = ts.createSourceFile("refract-optional-helper.ts", sourceText, ts.ScriptTarget.ESNext, true, ts.ScriptKind.TS);
    return file.statements[0];
  }

  const helperCallStatement = parseStatement('function __refractOptionalChainFunctionCall<TFunction extends (...args: never[]) => unknown>(fn: TFunction, receiver: unknown, ...restArgs: unknown[]): TFunction extends (...args: never[]) => infer TResult ? TResult : never { const callable = fn as unknown as (receiver: unknown, ...args: unknown[]) => TFunction extends (...args: never[]) => infer TResult ? TResult : never; return callable(receiver, ...restArgs); }');
  const helperApplyStatement = parseStatement('function __refractOptionalChainFunctionApply<TFunction extends (...args: never[]) => unknown>(fn: TFunction, receiver: unknown, args: unknown[]): TFunction extends (...args: never[]) => infer TResult ? TResult : never { const callable = fn as unknown as (receiver: unknown, ...args: unknown[]) => TFunction extends (...args: never[]) => infer TResult ? TResult : never; return callable(receiver, ...args); }');

  return (context) => {
    const { factory } = context;
    let visitNode;

    function createUnsupportedError(sourceFile, node, message) {
      const location = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile, false));
      return new Error(sourceFile.fileName + ":" + (location.line + 1) + ":" + (location.character + 1) + " " + message);
    }

    function createUndefinedExpression() {
      return factory.createIdentifier("undefined");
    }

    function createNullishCondition(expression) {
      const undefinedCheck = factory.createBinaryExpression(
        expression,
        factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
        createUndefinedExpression(),
      );
      if (target === "roblox") {
        return undefinedCheck;
      }
      return factory.createBinaryExpression(
        undefinedCheck,
        factory.createToken(ts.SyntaxKind.BarBarToken),
        factory.createBinaryExpression(
          expression,
          factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken),
          factory.createNull(),
        ),
      );
    }

    function createConstDeclaration(name, initializer) {
      return factory.createVariableStatement(
        undefined,
        factory.createVariableDeclarationList([
          factory.createVariableDeclaration(name, undefined, undefined, initializer),
        ], ts.NodeFlags.Const),
      );
    }

    function createRobloxCallableIndexType() {
      const stringIndex = factory.createIndexSignature(
        undefined,
        [factory.createParameterDeclaration(
          undefined,
          undefined,
          factory.createIdentifier("key"),
          undefined,
          factory.createKeywordTypeNode(ts.SyntaxKind.StringKeyword),
          undefined,
        )],
        factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword),
      );
      const numberIndex = factory.createIndexSignature(
        undefined,
        [factory.createParameterDeclaration(
          undefined,
          undefined,
          factory.createIdentifier("key"),
          undefined,
          factory.createKeywordTypeNode(ts.SyntaxKind.NumberKeyword),
          undefined,
        )],
        factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword),
      );
      return factory.createTypeLiteralNode([stringIndex, numberIndex]);
    }

    function createRobloxCallableCast(expression) {
      return factory.createAsExpression(
        expression,
        factory.createFunctionTypeNode(
          undefined,
          [factory.createParameterDeclaration(
            undefined,
            factory.createToken(ts.SyntaxKind.DotDotDotToken),
            factory.createIdentifier("args"),
            undefined,
            factory.createArrayTypeNode(factory.createKeywordTypeNode(ts.SyntaxKind.NeverKeyword)),
            undefined,
          )],
          factory.createKeywordTypeNode(ts.SyntaxKind.UnknownKeyword),
        ),
      );
    }

    function createRobloxCallableElementAccess(receiverExpression, argumentExpression) {
      return factory.createElementAccessExpression(
        factory.createAsExpression(receiverExpression, createRobloxCallableIndexType()),
        argumentExpression,
      );
    }

    function createReturnUndefinedIfNullish(name) {
      return factory.createIfStatement(
        createNullishCondition(name),
        factory.createReturnStatement(createUndefinedExpression()),
      );
    }

    function visitExpression(node) {
      return ts.visitNode(node, visitNode);
    }

    function createReceiverCallExpression(calleeExpression, receiverExpression, args, typeArguments) {
      if (target === "js") {
        const hasSpread = args.some((arg) => ts.isSpreadElement(arg));
        if (hasSpread) {
          return factory.createCallExpression(
            factory.createPropertyAccessExpression(calleeExpression, factory.createIdentifier("apply")),
            undefined,
            [receiverExpression, factory.createArrayLiteralExpression(args, false)],
          );
        }
        return factory.createCallExpression(
          factory.createPropertyAccessExpression(calleeExpression, factory.createIdentifier("call")),
          undefined,
          [receiverExpression, ...args],
        );
      }

      const hasSpread = args.some((arg) => ts.isSpreadElement(arg));
      if (hasSpread) {
        return factory.createCallExpression(
          factory.createIdentifier("__refractOptionalChainFunctionApply"),
          undefined,
          [createRobloxCallableCast(calleeExpression), receiverExpression, factory.createArrayLiteralExpression(args, false)],
        );
      }

      return factory.createCallExpression(
        factory.createIdentifier("__refractOptionalChainFunctionCall"),
        undefined,
        [createRobloxCallableCast(calleeExpression), receiverExpression, ...args],
      );
    }

    function lowerChain(parsed) {
      const bodyStatements = [];
      let usesCallHelper = false;
      let usesApplyHelper = false;
      const rootTemp = factory.createUniqueName("refractOptionalRoot");
      bodyStatements.push(createConstDeclaration(rootTemp, visitExpression(parsed.root)));
      let currentValue = rootTemp;
      let currentReceiver = undefined;
      let currentRobloxCallMode = undefined;
      let currentRobloxDirectCallExpression = undefined;

      for (let index = 0; index < parsed.ops.length; index++) {
        const op = parsed.ops[index];
        const nextOp = parsed.ops[index + 1];

        if (op.kind === "prop" || op.kind === "elem") {
          if (op.optional) {
            bodyStatements.push(createReturnUndefinedIfNullish(currentValue));
          }

          if (target === "roblox" && nextOp !== undefined && nextOp.kind === "call" && op.kind === "prop") {
            const memberAccess = factory.createPropertyAccessExpression(currentValue, op.name);
            currentReceiver = currentValue;
            currentRobloxCallMode = "dot-property";
            currentRobloxDirectCallExpression = memberAccess;
            currentValue = memberAccess;
            continue;
          }

          const nextValue = factory.createUniqueName(op.kind === "prop" ? "refractOptionalProp" : "refractOptionalElem");
          const initializer = op.kind === "prop"
            ? factory.createPropertyAccessExpression(currentValue, op.name)
            : target === "roblox" && nextOp !== undefined && nextOp.kind === "call"
              ? createRobloxCallableElementAccess(currentValue, visitExpression(op.argumentExpression))
              : factory.createElementAccessExpression(currentValue, visitExpression(op.argumentExpression));
          bodyStatements.push(createConstDeclaration(nextValue, initializer));
          currentReceiver = currentValue;
          currentValue = nextValue;
          currentRobloxCallMode = undefined;
          currentRobloxDirectCallExpression = undefined;
          continue;
        }

        const args = op.arguments.map((arg) => visitExpression(arg));
        if (op.optional) {
          bodyStatements.push(createReturnUndefinedIfNullish(currentValue));
        }
        const nextValue = factory.createUniqueName("refractOptionalCall");
        const usesRobloxDirectPropertyCall = target === "roblox" && currentRobloxCallMode === "dot-property";
        const initializer = usesRobloxDirectPropertyCall
          ? factory.createCallExpression(factory.createNonNullExpression(currentRobloxDirectCallExpression), op.typeArguments, args)
          : currentReceiver === undefined
            ? factory.createCallExpression(currentValue, op.typeArguments, args)
            : createReceiverCallExpression(currentValue, currentReceiver, args, op.typeArguments);
        if (currentReceiver !== undefined && target === "roblox" && !usesRobloxDirectPropertyCall) {
          if (args.some((arg) => ts.isSpreadElement(arg))) {
            usesApplyHelper = true;
          } else {
            usesCallHelper = true;
          }
        }
        bodyStatements.push(createConstDeclaration(nextValue, initializer));
        currentValue = nextValue;
        currentReceiver = undefined;
        currentRobloxCallMode = undefined;
        currentRobloxDirectCallExpression = undefined;
      }

      bodyStatements.push(factory.createReturnStatement(currentValue));
      const helperStatements = [];
      if (target === "roblox") {
        if (usesCallHelper) {
          helperStatements.push(helperCallStatement);
        }
        if (usesApplyHelper) {
          helperStatements.push(helperApplyStatement);
        }
      }
      const arrow = factory.createArrowFunction(
        undefined,
        undefined,
        [],
        undefined,
        factory.createToken(ts.SyntaxKind.EqualsGreaterThanToken),
        factory.createBlock([...helperStatements, ...bodyStatements], true),
      );
      return factory.createCallExpression(factory.createParenthesizedExpression(arrow), undefined, []);
    }

    function visitSourceFile(sourceFile) {
      visitNode = function visitNodeImpl(node) {
        const analysis = optionalChainSupport.analyzeTopChain(sourceFile, node);
        if (analysis !== undefined) {
          if (analysis.unsupportedMessage !== undefined) {
            throw createUnsupportedError(sourceFile, analysis.node, analysis.unsupportedMessage);
          }
          return lowerChain(analysis.parsed);
        }
        return ts.visitEachChild(node, visitNodeImpl, context);
      };

      return ts.visitNode(sourceFile, visitNode);
    }

    return (sourceFile) => {
      if (sourceFile.isDeclarationFile) {
        return sourceFile;
      }
      return visitSourceFile(sourceFile);
    };
  };
}

function tsJestFactory(compiler, opts) {
  const ts = compiler.configSet !== undefined ? compiler.configSet.compilerModule : undefined;
  return createOptionalChainTransform(undefined, opts, { ts });
}

module.exports = createOptionalChainTransform;
module.exports.createOptionalChainTransform = createOptionalChainTransform;
module.exports.factory = tsJestFactory;
module.exports.version = 1;
Object.defineProperty(module.exports, "name", {
  value: "ts-refract-optional-chain-transform",
});
