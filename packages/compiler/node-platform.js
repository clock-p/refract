"use strict";

const path = require("node:path");

function normalizePath(filePath) {
  return filePath.replace(/\\/g, "/");
}

function escapeRegExp(text) {
  return text.replace(/[|\\{}()[\]^$+?.]/g, "\\$&");
}

function globToRegExp(pattern) {
  const normalized = normalizePath(pattern);
  let output = "^";
  for (let index = 0; index < normalized.length;) {
    const character = normalized[index];
    if (character === "*") {
      if (normalized[index + 1] === "*" && normalized[index + 2] === "/") {
        output += "(?:.*/)?";
        index += 3;
      } else if (normalized[index + 1] === "*") {
        output += ".*";
        index += 2;
      } else {
        output += "[^/]*";
        index += 1;
      }
    } else if (character === "?") {
      output += "[^/]";
      index += 1;
    } else {
      output += escapeRegExp(character);
      index += 1;
    }
  }
  return new RegExp(`${output}$`);
}

function createFileMatcher(config) {
  const projectRoot = path.resolve(config.projectRoot ?? process.cwd());
  const include = Array.isArray(config.include) && config.include.length > 0
    ? config.include.map(globToRegExp)
    : [globToRegExp("src/**/*")];
  const exclude = Array.isArray(config.exclude)
    ? config.exclude.map(globToRegExp)
    : [];
  return (fileName) => {
    const relative = normalizePath(path.relative(projectRoot, path.resolve(fileName)));
    return !relative.startsWith("../")
      && include.some((matcher) => matcher.test(relative))
      && !exclude.some((matcher) => matcher.test(relative));
  };
}

function createNodePlatformTransform(program, config, extras) {
  const ts = extras?.ts ?? require("typescript");
  const checker = program.getTypeChecker();
  const fileMatcher = createFileMatcher(config ?? {});
  const runtimeImportPath = config?.runtimeImportPath;
  const runtimeModuleFile = config?.runtimeModuleFile;
  const runtimeIdentifierText = config?.runtimeIdentifier ?? "__nodeRuntime";
  const globalMembers = config?.globalMembers ?? {};
  const arrayClearMember = config?.arrayClearMember;
  const lowerRange = config?.lowerRange !== false;

  function fail(node, message) {
    const source = node.getSourceFile();
    const position = source.getLineAndCharacterOfPosition(node.getStart(source));
    throw new Error(`[Refract NodePlatform] ${source.fileName}:${position.line + 1}:${position.character + 1} ${message}`);
  }

  function isAmbientGlobal(identifier) {
    const original = identifier.__refractAmbientGlobalOriginal
      ?? (typeof ts.getOriginalNode === "function" ? ts.getOriginalNode(identifier) : identifier);
    function getValueSymbol(current) {
      if (current.parent !== undefined
        && ts.isShorthandPropertyAssignment(current.parent)
        && current.parent.name === current) {
        return checker.getShorthandAssignmentValueSymbol(current.parent) ?? checker.getSymbolAtLocation(current);
      }
      return checker.getSymbolAtLocation(current);
    }
    const symbol = getValueSymbol(identifier)
      ?? (original !== identifier ? getValueSymbol(original) : undefined);
    const declarations = (symbol?.declarations ?? []).filter((declaration) => ts.isVariableDeclaration(declaration)
      || ts.isFunctionDeclaration(declaration)
      || ts.isClassDeclaration(declaration)
      || ts.isEnumDeclaration(declaration)
      || ts.isModuleDeclaration(declaration));
    return declarations.length > 0 && declarations.every((declaration) => {
      let topLevel = declaration;
      while (topLevel.parent !== undefined
        && (ts.isVariableDeclarationList(topLevel.parent)
          || ts.isVariableStatement(topLevel.parent)
          || ts.isExportAssignment(topLevel.parent))) {
        topLevel = topLevel.parent;
      }
      const parent = topLevel.parent;
      const isAmbient = topLevel.getSourceFile().isDeclarationFile
        || (ts.getCombinedNodeFlags(topLevel) & ts.NodeFlags.Ambient) !== 0
        || topLevel.modifiers?.some((modifier) => modifier.kind === ts.SyntaxKind.DeclareKeyword) === true;
      if (ts.isSourceFile(parent)) {
        return !ts.isExternalModule(parent) && isAmbient;
      }
      return ts.isModuleBlock(parent)
        && ts.isModuleDeclaration(parent.parent)
        && (parent.parent.flags & ts.NodeFlags.GlobalAugmentation) !== 0
        && (isAmbient
          || parent.parent.getSourceFile().isDeclarationFile
          || (ts.getCombinedNodeFlags(parent.parent) & ts.NodeFlags.Ambient) !== 0);
    });
  }

  function isRangeCall(node) {
    return ts.isCallExpression(node)
      && ts.isIdentifier(node.expression)
      && node.expression.text === "$range"
      && isAmbientGlobal(node.expression);
  }

  function readNumericLiteral(node) {
    if (ts.isNumericLiteral(node)) {
      return Number(node.text);
    }
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken && ts.isNumericLiteral(node.operand)) {
      return -Number(node.operand.text);
    }
    return undefined;
  }

  return (context) => {
    const { factory } = context;
    return (sourceFile) => {
      if (!fileMatcher(sourceFile.fileName) || sourceFile.isDeclarationFile) {
        return sourceFile;
      }

      let usesRuntime = false;
      const runtimeIdentifier = factory.createUniqueName(runtimeIdentifierText);
      const resolveRuntimeImportPath = () => {
        if (typeof runtimeImportPath === "string" && runtimeImportPath.length > 0) {
          return runtimeImportPath;
        }
        if (typeof runtimeModuleFile === "string" && runtimeModuleFile.length > 0) {
          const absoluteRuntimeFile = path.resolve(config.projectRoot ?? process.cwd(), runtimeModuleFile);
          let relative = normalizePath(path.relative(path.dirname(sourceFile.fileName), absoluteRuntimeFile));
          relative = relative.replace(/\.(?:d\.)?[cm]?tsx?$/, "");
          return relative.startsWith(".") ? relative : `./${relative}`;
        }
        fail(sourceFile, "runtimeImportPath or runtimeModuleFile is required for configured platform bindings.");
      };
      const runtimeMember = (name) => {
        usesRuntime = true;
        return factory.createPropertyAccessExpression(runtimeIdentifier, name);
      };

      const visit = (node) => {
        if (lowerRange && ts.isForOfStatement(node) && isRangeCall(node.expression)) {
          if (node.awaitModifier !== undefined) {
            fail(node, "for-await $range loops are not supported.");
          }
          if (ts.isLabeledStatement(node.parent)) {
            fail(node, "labeled $range loops are not supported.");
          }
          if (!ts.isVariableDeclarationList(node.initializer) || node.initializer.declarations.length !== 1) {
            fail(node, "$range loop initializer must contain exactly one variable declaration.");
          }
          if ((node.initializer.flags & ts.NodeFlags.BlockScoped) === 0) {
            fail(node, "$range loop variable must use let or const.");
          }
          const declaration = node.initializer.declarations[0];
          if (!ts.isIdentifier(declaration.name)) {
            fail(node, "$range loop variable must be an identifier.");
          }
          const args = node.expression.arguments;
          if (args.length < 2 || args.length > 3) {
            fail(node, "$range requires start, finish, and an optional step.");
          }

          const startName = factory.createUniqueName("rangeStart");
          const finishName = factory.createUniqueName("rangeFinish");
          const stepName = factory.createUniqueName("rangeStep");
          const loopName = factory.createIdentifier(declaration.name.text);
          const staticStep = args.length === 2 ? 1 : readNumericLiteral(args[2]);
          if (staticStep === 0) {
            fail(args[2], "$range step cannot be 0.");
          }
          const stepExpression = staticStep !== undefined
            ? factory.createNumericLiteral(Math.abs(staticStep))
            : factory.createBinaryExpression(ts.visitNode(args[2], visit), factory.createToken(ts.SyntaxKind.QuestionQuestionToken), factory.createNumericLiteral(1));
          const emittedStepExpression = staticStep !== undefined && staticStep < 0
            ? factory.createPrefixUnaryExpression(ts.SyntaxKind.MinusToken, stepExpression)
            : stepExpression;
          const constantDeclarations = [
            factory.createVariableDeclaration(startName, undefined, undefined, ts.visitNode(args[0], visit)),
            factory.createVariableDeclaration(finishName, undefined, undefined, ts.visitNode(args[1], visit)),
          ];
          if (staticStep === undefined) {
            constantDeclarations.push(factory.createVariableDeclaration(stepName, undefined, undefined, emittedStepExpression));
          }
          const constants = factory.createVariableStatement(
            undefined,
            factory.createVariableDeclarationList(constantDeclarations, ts.NodeFlags.Const),
          );
          const zeroStepCheck = staticStep === undefined
            ? factory.createIfStatement(
              factory.createBinaryExpression(
                factory.createPrefixUnaryExpression(
                  ts.SyntaxKind.ExclamationToken,
                  factory.createCallExpression(
                    factory.createPropertyAccessExpression(factory.createIdentifier("Number"), "isFinite"),
                    undefined,
                    [stepName],
                  ),
                ),
                factory.createToken(ts.SyntaxKind.BarBarToken),
                factory.createBinaryExpression(stepName, factory.createToken(ts.SyntaxKind.EqualsEqualsEqualsToken), factory.createNumericLiteral(0)),
              ),
              factory.createThrowStatement(factory.createNewExpression(factory.createIdentifier("Error"), undefined, [factory.createStringLiteral("$range step must be finite and non-zero.")])),
            )
            : undefined;
          const ascendingCondition = factory.createBinaryExpression(loopName, factory.createToken(ts.SyntaxKind.LessThanEqualsToken), finishName);
          const descendingCondition = factory.createBinaryExpression(loopName, factory.createToken(ts.SyntaxKind.GreaterThanEqualsToken), finishName);
          const condition = staticStep !== undefined
            ? staticStep > 0 ? ascendingCondition : descendingCondition
            : factory.createConditionalExpression(
              factory.createBinaryExpression(stepName, factory.createToken(ts.SyntaxKind.GreaterThanToken), factory.createNumericLiteral(0)),
              factory.createToken(ts.SyntaxKind.QuestionToken),
              ascendingCondition,
              factory.createToken(ts.SyntaxKind.ColonToken),
              descendingCondition,
            );
          const increment = staticStep === 1
            ? factory.createPostfixUnaryExpression(loopName, ts.SyntaxKind.PlusPlusToken)
            : staticStep === -1
              ? factory.createPostfixUnaryExpression(loopName, ts.SyntaxKind.MinusMinusToken)
              : factory.createBinaryExpression(
                loopName,
                factory.createToken(ts.SyntaxKind.PlusEqualsToken),
                staticStep !== undefined ? emittedStepExpression : stepName,
              );
          const loop = factory.createForStatement(
            factory.createVariableDeclarationList([
              factory.createVariableDeclaration(loopName, undefined, undefined, startName),
            ], ts.NodeFlags.Let),
            condition,
            increment,
            ts.visitNode(node.statement, visit),
          );
          return factory.createBlock(zeroStepCheck === undefined ? [constants, loop] : [constants, zeroStepCheck, loop], true);
        }

        if (
          arrayClearMember !== undefined
          && ts.isCallExpression(node)
          && ts.isPropertyAccessExpression(node.expression)
          && node.expression.name.text === "clear"
        ) {
          if (node.questionDotToken !== undefined || node.expression.questionDotToken !== undefined) {
            fail(node, "optional array clear calls are not supported.");
          }
          const receiver = node.expression.expression;
          const receiverType = checker.getTypeAtLocation(receiver);
          if (checker.isArrayType(receiverType) || checker.isTupleType(receiverType)) {
            if (node.arguments.length !== 0) {
              fail(node, "array clear lowering only supports zero arguments.");
            }
            return factory.createCallExpression(runtimeMember(arrayClearMember), undefined, [ts.visitNode(receiver, visit)]);
          }
        }

        if (ts.isShorthandPropertyAssignment(node)) {
          const memberName = globalMembers[node.name.text];
          if (memberName !== undefined
            && node.__refractAmbientGlobalOriginal !== undefined
            && isAmbientGlobal(node.__refractAmbientGlobalOriginal)) {
            return factory.createPropertyAssignment(factory.createIdentifier(node.name.text), runtimeMember(memberName));
          }
        }

        if (ts.isIdentifier(node)) {
          const memberName = globalMembers[node.text];
          const original = node.__refractAmbientGlobalOriginal
            ?? (typeof ts.getOriginalNode === "function" ? ts.getOriginalNode(node) : node);
          const parent = node.parent ?? (original !== node ? original.parent : undefined);
          if (
            memberName !== undefined
            && isAmbientGlobal(node)
            && (node.__refractAmbientGlobalOriginal !== undefined
              || (ts.isPropertyAccessExpression(parent) && parent.expression === node)
              || (ts.isCallExpression(parent) && parent.expression === node))
          ) {
            return runtimeMember(memberName);
          }
        }
        return ts.visitEachChild(node, visit, context);
      };

      const transformed = ts.visitEachChild(sourceFile, visit, context);
      if (!usesRuntime) {
        return transformed;
      }
      const runtimeImport = factory.createImportDeclaration(
        undefined,
        factory.createImportClause(false, undefined, factory.createNamespaceImport(runtimeIdentifier)),
        factory.createStringLiteral(resolveRuntimeImportPath()),
      );
      return factory.updateSourceFile(transformed, [runtimeImport, ...transformed.statements]);
    };
  };
}

module.exports = createNodePlatformTransform;
module.exports.createNodePlatformTransform = createNodePlatformTransform;
