// @ts-check
"use strict";

/** @import * as TS from "typescript" */
/** @import * as Types from "../transform-types" */

const createFields = require("./fields.js");
const createRuntime = require("./runtime.js");

/**
 * 按源文件顺序改写类和混入层，最后按需插入运行时辅助声明。
 * @param {ReturnType<typeof import("./symbols.js")>} symbols
 * @param {ReturnType<typeof import("./mixins.js")>} mixins
 * @param {ReturnType<typeof import("./contracts.js")>} contracts
 * @returns {TS.TransformerFactory<TS.SourceFile>}
 */
function createClasses(symbols, mixins, contracts) {
  // visitNode 和运行时生成器共享当前上下文。切换文件时只重置辅助声明需求。
  /** @type {Types.FlattenEmitState} */
  const emit = { context: undefined, needsFlattenAssertHelper: false };
  const fields = createFields(symbols, mixins, contracts, visitNode);
  const runtime = createRuntime(symbols, contracts, fields, visitNode, emit);
  const {
    program, ts, FLATTEN_CLASS_MODULE_SPECIFIER, FLATTEN_CREATE_API_NAME, FLATTEN_EMPTY_OBJECT_NAME,
    FLATTEN_ASSERT_RUNTIME_HELPER_NAME, FLATTEN_INSTANCEOF_RUNTIME_HELPER_NAME, fileMatcher, cloneNode,
    cloneNodeArray, throwFlattenClassError, getModifiersWithoutDecorators, getMemberNameText,
    hasDeclareModifier, hasRuntimeTopLevelBindingNamed, expressionContainsIdentifier,
    isCanonicalFlattenApiReference, hasFlattenMixinFactoryDecorator, isStaticMember,
    isSupportedInstanceProperty, getBaseExpression,
  } = symbols;
  const {
    isValidMixinLayerClassNode, getFlattenMixinFactoryMethodFromAnyMemberAccess,
    getFlattenMixinFactoryMethodFromBindingElement, getFlattenMixinFactoryMethodFromAssignmentProperty,
    getFlattenMixinFactoryInfo, getFlattenBaseChainFromExpression, getClassInfo, getClassInfoFromExpression,
    isIntrinsicMixinLayer, createMixinApplicationLayerInfo,
  } = mixins;
  const {
    validateFlattenSuperTargets, validateDecoratedClassExpression, validateFlattenClassContract,
    isSpecialFlattenCreateMethod, hasFlattenedSpecialInit, hasOwnSpecialInitMethod,
    getSpecialFlattenInitMethod, hasOwnFlattenCreateMethod, getFlattenCreateCallTargetInfo,
    getFlattenInitCallTargetInfo, validateUnsupportedFlattenCreateMember,
  } = contracts;
  const {
    createDeclareInstancePropertyDeclaration, createSyntheticFlattenConstructorDeclaration,
    createOwnInstanceDefaultAssignment, collectFlattenedCtorFieldEntries, getFlattenedCtorFieldEntries,
    createInheritedDefaultHelperAliases, collectCtorFieldEntriesFromClassNode,
    createFlattenOwnDefaultValueInitAssignment, createFlattenDefaultValueInitAssignment,
    createInheritedInstanceDefaultAssignments, createInstanceMethodAliasAssignments,
    createStaticAliasAssignments, createJsRuntimeChainBreakStatements, createFlattenHeritageClauses,
    getSelectedCurrentMixinInstanceFieldDeclarationMembers, getSelectedCurrentMixinInstanceMethodMembers,
  } = fields;
  const {
    sanitizeMixinInstanceMethodDeclaration, sanitizeStaticPropertyDeclaration,
    sanitizeFlattenCreateMethodDeclaration, sanitizeFlattenInitMethodDeclaration, sanitizeMethodDeclaration,
    createJsFlattenAssertHelperDeclaration, createFlattenInitDispatchPropertyAccess,
    createFlattenMetadataStatements, createFlattenInstanceofHelperDeclaration,
  } = runtime;

  let needsFlattenInstanceofHelper = false;
  let needsFlattenEmptyObjectImport = false;

  function sanitizeNonFlattenClassMembers(members) {
    const nextMembers = [];
    for (const member of members) {
      if (ts.isMethodDeclaration(member) && hasFlattenMixinFactoryDecorator(member)) {
        getFlattenMixinFactoryInfo(member);
        nextMembers.push(sanitizeMethodDeclaration(member));
        continue;
      }
      nextMembers.push(ts.visitEachChild(member, visitNode, emit.context));
    }
    return nextMembers;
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
    /** @type {TS.Statement[]} */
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
      node.members.map((member) => ts.visitEachChild(member, visitNode, emit.context)),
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
    /** @type {TS.Statement[]} */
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

  /**
   * @param {TS.Identifier} finalClassName
   * @param {Types.ClassInfo} info
   */
  function createMixinApplicationLayerMaterializationStatements(finalClassName, info) {
    if (info.mixinLayers.length === 0 || info.baseInfo === undefined || info.baseRuntimeExpression === undefined) {
      return { statements: [], info, forcedBaseRuntimeExpression: false, ownDefaultEntries: [] };
    }

    const statements = [];
    /** @type {Map<string, Types.CtorFieldEntry>} */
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

  /**
   * @param {TS.ClassDeclaration} node
   * @returns {{statements: TS.Statement[]}}
   */
  function transformTopLevelClassDeclaration(node) {
    const info = getClassInfo(node);
    validateFlattenClassContract(info);

    if (!info.decorated) {
      const nextHeritageClauses = node.heritageClauses?.map((clause) => /** @type {TS.HeritageClause} */ (ts.visitNode(clause, visitNode)));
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

  /**
   * @param {TS.Node} node
   * @returns {TS.VisitResult<TS.Node>}
   */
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
            /** @type {TS.Expression} */ (ts.visitNode(node.expression, visitNode)),
            node.typeArguments,
            node.arguments.map((argument) => /** @type {TS.Expression} */ (ts.visitNode(argument, visitNode))),
          );
        }
        if (!hasFlattenedSpecialInit(initCallTargetInfo.classInfo)) {
          throwFlattenClassError(initCallTargetInfo.node, "FlattenClass static Init call target must resolve to a declared Init in its inheritance chain.");
        }
        return ts.factory.updateCallExpression(
          node,
          createFlattenInitDispatchPropertyAccess(ts.visitNode(initCallTargetInfo.classExpression, visitNode)),
          node.typeArguments,
          node.arguments.map((argument) => /** @type {TS.Expression} */ (ts.visitNode(argument, visitNode))),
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
          /** @type {TS.Expression[]} */ ([ts.visitNode(node.left, visitNode), ts.visitNode(node.right, visitNode)]),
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
    return ts.visitEachChild(node, visitNode, emit.context);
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
    emit.context = nextContext;
    return (sourceFile) => {
      const lookedUpProgramSourceFile = program !== undefined && typeof program.getSourceFile === "function" ? program.getSourceFile(sourceFile.fileName) : undefined;
      const programSourceFile = lookedUpProgramSourceFile ?? sourceFile;
      if (programSourceFile.isDeclarationFile || !fileMatcher(programSourceFile.fileName)) {
        return sourceFile;
      }

      emit.needsFlattenAssertHelper = false;
      needsFlattenInstanceofHelper = false;
      needsFlattenEmptyObjectImport = false;
      /** @type {TS.Statement[]} */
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
          const visitedStatement = /** @type {TS.Statement | undefined} */ (ts.visitNode(statement, visitNode));
          if (visitedStatement !== undefined) {
            nextStatements.push(visitedStatement);
          }
        }
      }

      if (emit.needsFlattenAssertHelper) {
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

module.exports = createClasses;
