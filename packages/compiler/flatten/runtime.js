// @ts-check
"use strict";

/** @import * as TS from "typescript" */
/** @import * as Types from "../transform-types" */

/**
 * 生成两端的构造、分派、类型元数据与辅助函数。记录当前文件的断言需求。
 * @param {ReturnType<typeof import("./symbols.js")>} symbols
 * @param {ReturnType<typeof import("./contracts.js")>} contracts
 * @param {ReturnType<typeof import("./fields.js")>} fields
 * @param {Types.FlattenVisitor} visitNode
 * @param {Types.FlattenEmitState} emit
 */
function createRuntime(symbols, contracts, fields, visitNode, emit) {
  const {
    ts, target, FLATTEN_ASSERT_RUNTIME_HELPER_NAME, FLATTEN_INSTANCEOF_RUNTIME_HELPER_NAME,
    FLATTEN_IS_A_PROPERTY_NAME, FLATTEN_INIT_DISPATCH_PROPERTY_NAME, cloneNode, markFlattenSyntheticLocal,
    cloneNodeArray, getModifiersPreservingInlineDecorators, getModifiersPreservingOrdinaryDecorators,
    getImmediateResolvedSymbol,
  } = symbols;
  const { hasFlattenedSpecialInit, getOwnSpecialInitMethod, getSelectedFlattenInitTarget } = contracts;
  const {
    createRobloxPropertyAccessFromText, createRobloxPropertyAccessFromNode,
    createRobloxFunctionPropertyAccess, createPropertyNameAccessFromNode, createPropertyNameAccessFromText,
    createInstanceStorageExpression, createBaseInstanceStorageExpression,
    createFlattenDefaultValueInitCallStatements,
  } = fields;

  function markFlattenSyntheticLocalReferences(node, localName) {
    function visit(current) {
      if (ts.isIdentifier(current) && current.text === localName) {
        return markFlattenSyntheticLocal(current);
      }
      return ts.visitEachChild(current, visit, emit.context);
    }
    return /** @type {TS.Block} */ (ts.visitNode(node, visit));
  }

  function renameResolvedIdentifierReferences(node, fromSymbol, nextName) {
    function visitor(current) {
      if (ts.isIdentifier(current) && fromSymbol !== undefined) {
        const currentSymbol = getImmediateResolvedSymbol(current);
        if (currentSymbol !== undefined && currentSymbol === fromSymbol) {
          return ts.factory.createIdentifier(nextName);
        }
      }
      return ts.visitEachChild(current, visitor, emit.context);
    }
    return ts.visitNode(node, visitor);
  }

  function sanitizeMixinInstanceMethodDeclaration(member) {
    return sanitizeMethodDeclaration(member);
  }

  function createOwnStaticPropertyAssignment(className, member) {
    const initializer = member.initializer !== undefined ? /** @type {TS.Expression} */ (ts.visitNode(cloneNode(member.initializer), visitNode)) : ts.factory.createIdentifier("undefined");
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
      : (member.body !== undefined ? /** @type {TS.Block} */ (ts.visitNode(cloneNode(member.body), visitNode)) : ts.factory.createBlock([], true));
    return ts.factory.createExpressionStatement(
      ts.factory.createAssignment(
        target === "js" ? createPropertyNameAccessFromNode(cloneNode(className), member.name) : createRobloxPropertyAccessFromNode(cloneNode(className), member.name),
        createMethodFunctionExpression(member, className, body, true),
      ),
    );
  }

  function sanitizeStaticPropertyDeclaration(member) {
    return ts.setOriginalNode(
      ts.factory.updatePropertyDeclaration(
        cloneNode(member),
        getModifiersPreservingOrdinaryDecorators(member),
        cloneNode(member.name),
        member.questionToken !== undefined ? cloneNode(member.questionToken) : (member.exclamationToken !== undefined ? cloneNode(member.exclamationToken) : undefined),
        member.type !== undefined ? cloneNode(member.type) : undefined,
        member.initializer !== undefined ? /** @type {TS.Expression} */ (ts.visitNode(cloneNode(member.initializer), visitNode)) : undefined,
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
    emit.needsFlattenAssertHelper = true;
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
      ? /** @type {TS.Block} */ (ts.visitNode(renameResolvedIdentifierReferences(cloneNode(member.body), parameterSymbol, nextParameterName.text), visitNode))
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
        member.body !== undefined ? /** @type {TS.Block} */ (ts.visitNode(cloneNode(member.body), visitNode)) : undefined,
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

  /**
   * @param {TS.Identifier} className
   * @param {Types.ClassInfo} info
   * @param {boolean} [includeOwnIdentity]
   * @returns {TS.Statement[]}
   */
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
      /** @type {TS.Statement[]} */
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

  return {
    sanitizeMixinInstanceMethodDeclaration, sanitizeStaticPropertyDeclaration,
    sanitizeFlattenCreateMethodDeclaration, sanitizeFlattenInitMethodDeclaration, sanitizeMethodDeclaration,
    createJsFlattenAssertHelperDeclaration, createFlattenInitDispatchPropertyAccess,
    createFlattenMetadataStatements, createFlattenInstanceofHelperDeclaration,
  };
}

module.exports = createRuntime;
