// @ts-check
"use strict";

/** @import * as TS from "typescript" */
/** @import * as Types from "../transform-types" */

/**
 * 生成字段声明、默认值初始化及继承别名。初始化表达式回到同一访问器。
 * @param {ReturnType<typeof import("./symbols.js")>} symbols
 * @param {ReturnType<typeof import("./mixins.js")>} mixins
 * @param {ReturnType<typeof import("./contracts.js")>} contracts
 * @param {Types.FlattenVisitor} visitNode
 */
function createFields(symbols, mixins, contracts, visitNode) {
  const {
    ts, target, FLATTEN_DEFAULT_VALUE_INIT_PROPERTY_NAME, FLATTEN_OWN_DEFAULT_VALUE_INIT_PROPERTY_NAME,
    FLATTEN_INHERITED_DEFAULT_VALUE_INIT_PREFIX, cloneNode, cloneNodePreservingOriginal,
    markFlattenSyntheticLocal, throwFlattenClassError,
    getDeclarePropertyModifiersPreservingOrdinaryDecorators, getMemberNameText, isTopLevelClassDeclaration,
    isSupportedInstanceProperty, isInstancePropertyDeclaration, isSupportedInstanceMethod,
  } = symbols;
  const { createMixinApplicationLayerInfo } = mixins;
  const {
    getPropertyTypeNode, getInheritedPropertyTypeNode, getMatchingStaticRuntimeValueMirrorName,
    classifyInstanceFieldInitializer, getClassSurface, getFlattenedInstanceFieldMembers,
  } = contracts;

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
    // 沿用两处独立的 ctor 判断，生成路径按字符串标签读取分类结果。
    /** @type {string} */
    const initializerKind = classifyInstanceFieldInitializer(member, member.parent);
    if (initializerKind === "ctor") {
      return undefined;
    }
    const initializer = member.initializer !== undefined && initializerKind !== "ctor"
      ? /** @type {TS.Expression} */ (ts.visitNode(cloneNode(member.initializer), visitNode))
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
    /** @type {Map<string, Types.CtorFieldEntry>} */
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

  /**
   * @param {Types.ClassInfo | undefined} info
   * @param {TS.Expression | undefined} classRuntimeExpression
   * @returns {Types.CtorFieldEntry[]}
   */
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

  /**
   * @param {Map<string, Types.CtorFieldEntry>} entriesByMemberName
   * @param {TS.ClassDeclaration} classNode
   * @param {TS.Expression} classRuntimeExpression
   */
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
    /** @type {Map<string, Types.CtorFieldEntry>} */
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
    /** @type {Map<string, Types.CtorFieldEntry>} */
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
    return /** @type {TS.Expression} */ (ts.visitNode(cloneNode(entry.member.initializer), visitNode));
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

  return {
    createRobloxPropertyAccessFromText, createRobloxPropertyAccessFromNode,
    createRobloxFunctionPropertyAccess, createPropertyNameAccessFromNode, createPropertyNameAccessFromText,
    createDeclareInstancePropertyDeclaration, createSyntheticFlattenConstructorDeclaration,
    createInstanceStorageExpression, createBaseInstanceStorageExpression, createOwnInstanceDefaultAssignment,
    collectFlattenedCtorFieldEntries, getFlattenedCtorFieldEntries, createInheritedDefaultHelperAliases,
    collectCtorFieldEntriesFromClassNode, createFlattenOwnDefaultValueInitAssignment,
    createFlattenDefaultValueInitAssignment, createFlattenDefaultValueInitCallStatements,
    createInheritedInstanceDefaultAssignments, createInstanceMethodAliasAssignments,
    createStaticAliasAssignments, createJsRuntimeChainBreakStatements, createFlattenHeritageClauses,
    getSelectedCurrentMixinInstanceFieldDeclarationMembers, getSelectedCurrentMixinInstanceMethodMembers,
  };
}

module.exports = createFields;
