// @ts-check
"use strict";

/** @import * as TS from "typescript" */
/** @import * as Types from "../transform-types" */

/**
 * 校验类与继承契约，计算字段和方法集合以及 Create、Init 的实际目标。
 * @param {ReturnType<typeof import("./symbols.js")>} symbols
 * @param {ReturnType<typeof import("./mixins.js")>} mixins
 */
function createContracts(symbols, mixins) {
  const {
    getMathOperation, ts, checker, target, classSurfaceBySymbol, classFieldNamesBySymbol,
    classFieldMembersBySymbol, flattenSuperMembersByClassNode, FLATTEN_CREATE_API_NAME,
    FLATTEN_CREATE_METHOD_NAME, FLATTEN_INIT_METHOD_NAME, FLATTEN_IS_A_PROPERTY_NAME,
    FLATTEN_CTOR_PROPERTY_NAME, FLATTEN_INIT_DISPATCH_PROPERTY_NAME,
    FLATTEN_DEFAULT_VALUE_INIT_PROPERTY_NAME, FLATTEN_OWN_DEFAULT_VALUE_INIT_PROPERTY_NAME,
    FLATTEN_INHERITED_DEFAULT_VALUE_INIT_PREFIX, fileMatcher, getDecorators, cloneNode,
    cloneNodePreservingOriginal, isInlineDecoratorExpression,
    getOrdinaryMemberDecorators, getMemberNameText, hasDeclareModifier, unwrapExpression,
    getImmediateResolvedSymbol, isCanonicalFlattenCreateSymbol, isCanonicalFlattenApiReference,
    isFlattenDecoratorExpression, isFlattenMixinFactoryDecoratorExpression, hasFlattenDecorator,
    isTopLevelClassDeclaration, isStaticMember, hasOverrideModifier, isSupportedInstanceProperty,
    isSupportedStaticMember, isSupportedInstanceMethod, containsSuperReference, containsThisReference,
    getClassSymbol,
  } = symbols;
  /** @type {typeof symbols.throwFlattenClassError} */
  const throwFlattenClassError = symbols.throwFlattenClassError;
  const {
    getFlattenMixinFactoryInfo, getClassInfoFromExpression, createMixinApplicationLayerInfo,
  } = mixins;

  function getPropertyTypeNode(member) {
    if (member.type !== undefined) {
      return cloneNode(member.type);
    }
    if (checker === undefined) {
      return ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword);
    }
    const inferredType = checker.getTypeAtLocation(member);
    if (inferredType === undefined) {
      return ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword);
    }
    return checker.typeToTypeNode(inferredType, undefined, ts.NodeBuilderFlags.NoTruncation) ?? ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword);
  }

  function isFlattenPrimitiveLikeType(type) {
    if (type === undefined) {
      return false;
    }
    if ((type.flags & (ts.TypeFlags.StringLike | ts.TypeFlags.NumberLike | ts.TypeFlags.BooleanLike | ts.TypeFlags.Undefined | ts.TypeFlags.Null)) !== 0) {
      return true;
    }
    if (type.isUnion?.()) {
      return type.types.every((member) => isFlattenPrimitiveLikeType(member));
    }
    return false;
  }

  function getInheritedPropertyTypeNode(member) {
    if (checker === undefined) {
      return ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword);
    }
    const inheritedType = checker.getTypeAtLocation(member);
    if (!isFlattenPrimitiveLikeType(inheritedType)) {
      return ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword);
    }
    return checker.typeToTypeNode(inheritedType, undefined, ts.NodeBuilderFlags.NoTruncation) ?? ts.factory.createKeywordTypeNode(ts.SyntaxKind.AnyKeyword);
  }

  function isSimpleValueInitializer(node) {
    if (node === undefined) {
      return false;
    }
    if (ts.isStringLiteral(node) || ts.isNumericLiteral(node)) {
      return true;
    }
    if (ts.isIdentifier(node) && node.text === "undefined") {
      return true;
    }
    switch (node.kind) {
      case ts.SyntaxKind.TrueKeyword:
      case ts.SyntaxKind.FalseKeyword:
      case ts.SyntaxKind.UndefinedKeyword:
        return true;
      default:
        break;
    }
    if (ts.isNoSubstitutionTemplateLiteral(node)) {
      return true;
    }
    if (ts.isPrefixUnaryExpression(node)
      && (node.operator === ts.SyntaxKind.PlusToken || node.operator === ts.SyntaxKind.MinusToken)
      && ts.isNumericLiteral(node.operand)) {
      return true;
    }
    return false;
  }

  function isSupportedNonValueInitializer(node) {
    if (ts.isArrayLiteralExpression(node)) {
      return node.elements.every((element) => ts.isExpression(element) && !ts.isSpreadElement(element) && isSupportedCtorInitializer(element));
    }
    if (ts.isObjectLiteralExpression(node)) {
      return node.properties.every((property) => {
        if (!ts.isPropertyAssignment(property) || property.name === undefined) {
          return false;
        }
        if (getMemberNameText(property.name) === undefined) {
          return false;
        }
        return isSupportedCtorInitializer(property.initializer);
      });
    }
    return false;
  }

  function isSupportedStaticMemberReadInitializer(node) {
    return ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression) && ts.isIdentifier(node.name);
  }

  /**
   * @param {TS.Expression} node
   * @returns {node is TS.Identifier}
   */
  function isRuntimeValueIdentifierInitializer(node) {
    return ts.isIdentifier(node) && node.text !== "undefined";
  }

  function getMatchingStaticRuntimeValueMirrorName(member, classNode) {
    if (!ts.isPropertyDeclaration(member) || member.name === undefined || member.initializer === undefined || !isRuntimeValueIdentifierInitializer(member.initializer)) {
      return undefined;
    }
    const memberName = getMemberNameText(member.name);
    if (memberName === undefined) {
      return undefined;
    }
    const initializerSymbol = getImmediateResolvedSymbol(member.initializer);
    for (const candidate of classNode.members) {
      if (!ts.isPropertyDeclaration(candidate) || !isStaticMember(candidate) || candidate.name === undefined || candidate.initializer === undefined) {
        continue;
      }
      if (getMemberNameText(candidate.name) !== memberName || !isRuntimeValueIdentifierInitializer(candidate.initializer)) {
        continue;
      }
      const candidateSymbol = getImmediateResolvedSymbol(candidate.initializer);
      if ((initializerSymbol !== undefined && candidateSymbol !== undefined && initializerSymbol === candidateSymbol) || member.initializer.text === candidate.initializer.text) {
        return memberName;
      }
    }
    return undefined;
  }

  function isSupportedRobloxScalarValueInitializer(node) {
    const operation = getMathOperation(ts, checker, node);
    if (operation?.api && !operation.api.handle) {
      return operation.kind === "constant" || (operation.key === "create"
        && node.arguments.every((argument) => isSupportedCtorInitializer(argument)));
    }
    if (ts.isNewExpression(node) && isSupportedConstructorExpression(node.expression)) {
      const ctorName = getConstructorExpressionText(node.expression);
      if (ctorName !== "Vector3" && ctorName !== "CFrame" && ctorName !== "Color3") {
        return false;
      }
      return (node.arguments ?? []).every((argument) => isSupportedCtorInitializer(argument));
    }
    if (!ts.isPropertyAccessExpression(node)) {
      return false;
    }
    return ts.isIdentifier(node.expression) && node.expression.text === "CFrame" && ts.isIdentifier(node.name) && node.name.text === "identity";
  }

  function isSupportedConstructorExpression(node) {
    if (ts.isIdentifier(node)) {
      return true;
    }
    if (ts.isPropertyAccessExpression(node)) {
      return isSupportedConstructorExpression(node.expression) && ts.isIdentifier(node.name);
    }
    return false;
  }

  function getConstructorExpressionText(node) {
    if (ts.isIdentifier(node)) {
      return node.text;
    }
    if (ts.isPropertyAccessExpression(node)) {
      const left = getConstructorExpressionText(node.expression);
      return left === undefined ? undefined : `${left}.${node.name.text}`;
    }
    return undefined;
  }

  function isSupportedNewExpressionInitializer(node) {
    if (!ts.isNewExpression(node) || !isSupportedConstructorExpression(node.expression)) {
      return false;
    }
    return (node.arguments ?? []).every((argument) => isSupportedCtorInitializer(argument));
  }

  function isSupportedCtorInitializer(node) {
    return isSimpleValueInitializer(node) || isSupportedRobloxScalarValueInitializer(node) || isSupportedNonValueInitializer(node) || isSupportedStaticMemberReadInitializer(node) || isSupportedNewExpressionInitializer(node);
  }

  function classifyInstanceInitializer(node) {
    if (node === undefined || isSimpleValueInitializer(node) || isSupportedRobloxScalarValueInitializer(node)) {
      return "value";
    }
    if (isSupportedNonValueInitializer(node) || isSupportedStaticMemberReadInitializer(node) || isSupportedNewExpressionInitializer(node)) {
      return "ctor";
    }
    return "unsupported";
  }

  /**
   * @param {TS.PropertyDeclaration} member
   * @param {TS.ClassLikeDeclaration} classNode
   * @returns {"value" | "ctor"}
   */
  function classifyInstanceFieldInitializer(member, classNode) {
    const kind = classifyInstanceInitializer(member.initializer);
    if (kind !== "unsupported") {
      return kind;
    }
    if (getMatchingStaticRuntimeValueMirrorName(member, classNode) !== undefined) {
      return "ctor";
    }
    return "ctor";
  }

  function isNestedSuperBoundary(node) {
    return ts.isFunctionLike(node) || ts.isClassDeclaration(node) || ts.isClassExpression(node);
  }

  function validateFlattenSuperMember(member) {
    if (!containsSuperReference(member)) {
      return undefined;
    }
    if (!ts.isMethodDeclaration(member)) {
      throwFlattenClassError(member, "FlattenClass instance super only supports non-static override methods.");
    }
    if (isStaticMember(member)) {
      throwFlattenClassError(member, "FlattenClass instance super does not support static methods, static Create, or static Init.");
    }
    if (!hasOverrideModifier(member)) {
      throwFlattenClassError(member, "FlattenClass instance super requires an explicit override modifier.");
    }
    const memberName = member.name !== undefined ? getMemberNameText(member.name) : undefined;
    if (memberName === undefined) {
      throwFlattenClassError(member, "FlattenClass instance super requires a direct non-computed method name.");
    }
    if (member.body === undefined) {
      throwFlattenClassError(member, "FlattenClass instance super requires a method body.");
    }

    function visit(current, insideMethodBody, crossedNestedBoundary) {
      const nextInsideMethodBody = insideMethodBody || current === member.body;
      const nextCrossedNestedBoundary = crossedNestedBoundary
        || (nextInsideMethodBody && current !== member.body && isNestedSuperBoundary(current));
      if (current.kind === ts.SyntaxKind.SuperKeyword) {
        if (!nextInsideMethodBody) {
          throwFlattenClassError(current, "FlattenClass instance super calls must appear in the current override method body.");
        }
        if (nextCrossedNestedBoundary) {
          throwFlattenClassError(current, "FlattenClass instance super does not support nested function or class boundaries.");
        }
        const access = current.parent;
        const call = access?.parent;
        if (
          access === undefined
          || !ts.isPropertyAccessExpression(access)
          || access.expression !== current
          || access.questionDotToken !== undefined
          || call === undefined
          || !ts.isCallExpression(call)
          || call.expression !== access
          || call.questionDotToken !== undefined
        ) {
          throwFlattenClassError(current, "FlattenClass instance super only supports direct dot calls: super.sameMethod(...).");
        }
        if (access.name.text !== memberName) {
          throwFlattenClassError(access.name, "FlattenClass instance super must call the current override method: '" + memberName + "'.");
        }
        return;
      }
      ts.forEachChild(current, (child) => visit(child, nextInsideMethodBody, nextCrossedNestedBoundary));
    }

    visit(member, false, false);
    return memberName;
  }

  function getValidatedFlattenSuperMembers(node) {
    const cached = flattenSuperMembersByClassNode.get(node);
    if (cached !== undefined) {
      return cached;
    }
    const superMembers = [];
    for (const member of node.members) {
      const memberName = validateFlattenSuperMember(member);
      if (memberName !== undefined) {
        superMembers.push({ member, memberName });
      }
    }
    flattenSuperMembersByClassNode.set(node, superMembers);
    return superMembers;
  }

  function validateFlattenSuperTargets(node, info) {
    const superMembers = getValidatedFlattenSuperMembers(node);
    if (superMembers.length === 0) {
      return;
    }
    const baseInfo = info.baseInfo !== undefined && info.baseInfo.decorated ? info.baseInfo : undefined;
    if (baseInfo === undefined) {
      throwFlattenClassError(superMembers[0].member, "FlattenClass instance super requires an effective FlattenClass parent.");
    }
    const parentMethodNames = getClassSurface(baseInfo).instanceMethodNames;
    for (const { member, memberName } of superMembers) {
      if (!parentMethodNames.has(memberName)) {
        throwFlattenClassError(
          member.name ?? member,
          "FlattenClass instance super target must exist on the effective parent instance method surface: '" + memberName + "'.",
        );
      }
    }
  }

  function validateDecoratedClassExpression(node) {
    if (hasFlattenDecorator(node)) {
      throwFlattenClassError(node, "FlattenClass does not support class expressions.");
    }
  }

  /**
   * @param {Types.ClassInfo} info
   * @returns {void}
   */
  function validateFlattenClassContract(info) {
    const node = info.node;
    if (!info.decorated) {
      if (info.mixinLayers.length > 0) {
        throwFlattenClassError(info.baseExpression ?? node, "mixin method calls are only supported directly inside FlattenClass extends clauses.");
      }
      if (info.baseInfo !== undefined && info.baseInfo.decorated) {
        throwFlattenClassError(node, "Class extending FlattenClass must also be decorated with @FlattenClass.");
      }
      return;
    }
    if (!isTopLevelClassDeclaration(node)) {
      throwFlattenClassError(node, "FlattenClass only supports top-level class declarations.");
    }
    if (node.name === undefined) {
      throwFlattenClassError(node, "FlattenClass only supports named class declarations.");
    }
    const nonFlattenDecorators = getDecorators(node).filter((decorator) => !isFlattenDecoratorExpression(decorator.expression));
    if (nonFlattenDecorators.length > 0) {
      throwFlattenClassError(nonFlattenDecorators[0], "FlattenClass does not support mixing with other class decorators.");
    }
    if (info.baseExpression !== undefined && (info.baseInfo === undefined || !info.baseInfo.decorated)) {
      throwFlattenClassError(info.baseExpression, "FlattenClass can only extend another FlattenClass.");
    }
    for (let currentBaseInfo = info.baseInfo; currentBaseInfo !== undefined && currentBaseInfo.decorated; currentBaseInfo = currentBaseInfo.baseInfo) {
      if (!fileMatcher(currentBaseInfo.node.getSourceFile().fileName)) {
        throwFlattenClassError(info.baseExpression ?? node, "FlattenClass base chain must be fully included in the transform include set.");
      }
    }
    for (const layer of info.mixinLayers) {
      if (!fileMatcher(layer.node.getSourceFile().fileName)) {
        throwFlattenClassError(layer.node, "FlattenClass mixin chain must be fully included in the transform include set.");
      }
    }
    validateInstanceFieldShadowSemantics(info);
    validateInstanceMemberNameConflicts(info);

    for (const member of node.members) {
      const memberDecorators = getDecorators(member);
      const ordinaryDecorators = getOrdinaryMemberDecorators(member);
      const inlineDecorators = memberDecorators.filter((decorator) => isInlineDecoratorExpression(decorator.expression));
      if (inlineDecorators.length > 0 && (!ts.isMethodDeclaration(member) || !isStaticMember(member) || member.name === undefined || getMemberNameText(member.name) !== FLATTEN_INIT_METHOD_NAME)) {
        throwFlattenClassError(inlineDecorators[0], "FlattenClass only allows @inline on static Init.");
      }
      const mixinFactoryDecorators = memberDecorators.filter((decorator) => isFlattenMixinFactoryDecoratorExpression(decorator.expression));
      if (mixinFactoryDecorators.length > 0) {
        if (!ts.isMethodDeclaration(member) || !isStaticMember(member)) {
          throwFlattenClassError(mixinFactoryDecorators[0], "FlattenMixinFactory only supports static mixin methods.");
        }
        getFlattenMixinFactoryInfo(member);
      }
      if (ts.isMethodDeclaration(member)) {
        for (const parameter of member.parameters) {
          const parameterDecorators = getDecorators(parameter);
          if (parameterDecorators.length > 0) {
            throwFlattenClassError(parameterDecorators[0], "FlattenClass does not support parameter decorators.");
          }
        }
      }
      if (ts.isConstructorDeclaration(member)) {
        throwFlattenClassError(member, "FlattenClass does not support constructors.");
      }
      if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member) || (ts.isAutoAccessorPropertyDeclaration !== undefined && ts.isAutoAccessorPropertyDeclaration(member))) {
        throwFlattenClassError(member, "FlattenClass does not support accessors.");
      }
      if (ts.isClassStaticBlockDeclaration?.(member)) {
        throwFlattenClassError(member, "FlattenClass does not support static blocks.");
      }
      if ((ts.isPropertyDeclaration(member) || ts.isMethodDeclaration(member)) && member.name !== undefined) {
        if (ts.isPrivateIdentifier(member.name)) {
          throwFlattenClassError(member.name, "FlattenClass does not support private identifiers.");
        }
        const memberName = getMemberNameText(member.name);
        if (memberName === undefined) {
          throwFlattenClassError(member.name, "FlattenClass does not support computed member names.");
        }
        if (memberName === FLATTEN_IS_A_PROPERTY_NAME || memberName === FLATTEN_CTOR_PROPERTY_NAME || memberName === FLATTEN_INIT_DISPATCH_PROPERTY_NAME || memberName === FLATTEN_DEFAULT_VALUE_INIT_PROPERTY_NAME || memberName === FLATTEN_OWN_DEFAULT_VALUE_INIT_PROPERTY_NAME || memberName.startsWith(FLATTEN_INHERITED_DEFAULT_VALUE_INIT_PREFIX)) {
          throwFlattenClassError(member.name, "FlattenClass reserves internal member names __flatten_is_a, __flatten_ctor, __flatten_init_dispatch, __flatten_init_default_value, and __flatten_init_own_default_value, plus the __flatten_init_inherited_default_value_ prefix.");
        }
        if (isStaticMember(member) && ordinaryDecorators.length > 0 && (memberName === FLATTEN_CREATE_METHOD_NAME || memberName === FLATTEN_INIT_METHOD_NAME)) {
          throwFlattenClassError(ordinaryDecorators[0], "FlattenClass does not support ordinary decorators on static Create or static Init.");
        }
      }
      if (isSupportedInstanceProperty(member) && member.initializer !== undefined && containsThisReference(member.initializer)) {
        throwFlattenClassError(member.initializer, "FlattenClass does not support 'this' in instance field initializers.");
      }
      if (ts.isMethodDeclaration(member) && isStaticMember(member) && member.name !== undefined && getMemberNameText(member.name) === FLATTEN_INIT_METHOD_NAME) {
        getSpecialFlattenInitMethod(member);
      }
    }
    getValidatedFlattenSuperMembers(node);
  }

  function getInfoCacheSymbol(info) {
    return info.synthetic ? undefined : getClassSymbol(info.node);
  }

  /**
   * @param {Types.ClassInfo} info
   * @returns {Types.ClassSurface}
   */
  function getClassSurface(info) {
    const symbol = getInfoCacheSymbol(info);
    if (symbol !== undefined) {
      const cached = classSurfaceBySymbol.get(symbol);
      if (cached !== undefined) {
        return cached;
      }
    }

    /** @type {Set<string>} */
    const instanceMethodNames = new Set();
    /** @type {Set<string>} */
    const staticNames = new Set();
    if (info.baseInfo !== undefined && info.baseInfo.decorated) {
      const baseSurface = getClassSurface(info.baseInfo);
      for (const name of baseSurface.instanceMethodNames) {
        instanceMethodNames.add(name);
      }
      for (const name of baseSurface.staticNames) {
        staticNames.add(name);
      }
    }
    for (const layer of info.mixinLayers) {
      for (const member of layer.node.members) {
        if (isSupportedInstanceMethod(member) && member.name !== undefined) {
          instanceMethodNames.add(getMemberNameText(member.name));
        }
        if (isSupportedStaticMember(member) && member.name !== undefined) {
          const memberName = getMemberNameText(member.name);
          if (memberName === FLATTEN_INIT_METHOD_NAME || memberName === FLATTEN_CREATE_METHOD_NAME) {
            continue;
          }
          staticNames.add(memberName);
        }
      }
    }

    for (const member of info.node.members) {
      if (isSupportedInstanceMethod(member) && member.name !== undefined) {
        instanceMethodNames.add(getMemberNameText(member.name));
      }
      if (isSupportedStaticMember(member) && member.name !== undefined) {
        if (getMemberNameText(member.name) === FLATTEN_INIT_METHOD_NAME) {
          continue;
        }
        if (isSpecialFlattenCreateMethod(member, info.node)) {
          continue;
        }
        staticNames.add(getMemberNameText(member.name));
      }
    }

    const surface = { instanceMethodNames, staticNames };
    if (symbol !== undefined) {
      classSurfaceBySymbol.set(symbol, surface);
    }
    return surface;
  }

  /**
   * @param {Types.ClassInfo} info
   * @returns {Map<string, TS.PropertyDeclaration>}
   */
  function getFlattenedInstanceFieldMembers(info) {
    const symbol = getInfoCacheSymbol(info);
    if (symbol !== undefined) {
      const cached = classFieldMembersBySymbol.get(symbol);
      if (cached !== undefined) {
        return cached;
      }
    }

    /** @type {Map<string, TS.PropertyDeclaration>} */
    const instanceFieldMembers = new Map();
    if (info.baseInfo !== undefined && info.baseInfo.decorated) {
      for (const [name, member] of getFlattenedInstanceFieldMembers(info.baseInfo)) {
        instanceFieldMembers.set(name, member);
      }
    }
    for (const layer of info.mixinLayers) {
      for (const member of layer.node.members) {
        if (isSupportedInstanceProperty(member) && member.name !== undefined) {
          const memberName = getMemberNameText(member.name);
          if (instanceFieldMembers.has(memberName)) {
            instanceFieldMembers.delete(memberName);
          }
          instanceFieldMembers.set(memberName, member);
        }
      }
    }
    for (const member of info.node.members) {
      if (isSupportedInstanceProperty(member) && member.name !== undefined) {
        const memberName = getMemberNameText(member.name);
        if (instanceFieldMembers.has(memberName)) {
          instanceFieldMembers.delete(memberName);
        }
        instanceFieldMembers.set(memberName, member);
      }
    }

    if (symbol !== undefined) {
      classFieldMembersBySymbol.set(symbol, instanceFieldMembers);
    }
    return instanceFieldMembers;
  }

  function getInstanceFieldNames(info) {
    const symbol = getClassSymbol(info.node);
    if (symbol !== undefined) {
      const cached = classFieldNamesBySymbol.get(symbol);
      if (cached !== undefined) {
        return cached;
      }
    }

    const instanceFieldNames = new Set(getFlattenedInstanceFieldMembers(info).keys());
    if (symbol !== undefined) {
      classFieldNamesBySymbol.set(symbol, instanceFieldNames);
    }
    return instanceFieldNames;
  }

  function validateInstanceMemberNameConflicts(info) {
    const seenMembers = new Map();
    const chain = [];
    for (let currentInfo = info; currentInfo !== undefined && currentInfo.decorated; currentInfo = currentInfo.baseInfo) {
      chain.unshift(currentInfo);
    }
    const layers = [];
    for (const chainInfo of chain) {
      for (const layer of chainInfo.mixinLayers) {
        layers.push(layer);
      }
      layers.push({ node: chainInfo.node });
    }
    for (const chainLayer of layers) {
      for (const member of chainLayer.node.members) {
        if ((!isSupportedInstanceProperty(member) && !isSupportedInstanceMethod(member)) || member.name === undefined) {
          continue;
        }
        const memberName = getMemberNameText(member.name);
        const memberKind = isSupportedInstanceProperty(member) ? "field" : "method";
        const previous = seenMembers.get(memberName);
        if (previous !== undefined && previous.kind !== memberKind) {
          throwFlattenClassError(
            member.name,
            "FlattenClass does not support instance field/method name conflicts across the closed inheritance view: '" + memberName + "'.",
          );
        }
        seenMembers.set(memberName, { kind: memberKind, member });
      }
    }
  }

  function validateInstanceFieldShadowSemantics(info) {
    const seenFieldNames = new Set();
    const chain = [];
    for (let currentInfo = info; currentInfo !== undefined && currentInfo.decorated; currentInfo = currentInfo.baseInfo) {
      chain.unshift(currentInfo);
    }
    const layers = [];
    for (const chainInfo of chain) {
      for (const layer of chainInfo.mixinLayers) {
        layers.push(layer.node);
      }
      layers.push(chainInfo.node);
    }
    for (const layerNode of layers) {
      const currentLayerFieldNames = new Set();
      for (const member of layerNode.members) {
        if (!ts.isPropertyDeclaration(member) || isStaticMember(member) || member.name === undefined) {
          continue;
        }
        const memberName = getMemberNameText(member.name);
        if (memberName === undefined) {
          continue;
        }
        const shadowsInheritedField = seenFieldNames.has(memberName);
        if (shadowsInheritedField && !hasDeclareModifier(member) && member.initializer === undefined) {
          throwFlattenClassError(
            member.name,
            "FlattenClass instance field shadowing requires declare or an explicit initializer: '" + memberName + "'.",
          );
        }
        currentLayerFieldNames.add(memberName);
      }
      for (const memberName of currentLayerFieldNames) {
        seenFieldNames.add(memberName);
      }
    }
  }

  function isCanonicalDirectFlattenCreateReference(node) {
    if (!ts.isIdentifier(node) || node.text !== FLATTEN_CREATE_API_NAME) {
      return false;
    }
    const symbol = checker !== undefined ? checker.getSymbolAtLocation(node) : undefined;
    return isCanonicalFlattenCreateSymbol(symbol);
  }

  function getDirectFlattenCreateCall(node, classNode, parameterName) {
    if (!ts.isCallExpression(node) || !isCanonicalDirectFlattenCreateReference(node.expression)) {
      return undefined;
    }
    if (node.arguments.length !== 2) {
      throwFlattenClassError(node, "FlattenCreate currently expects exactly two arguments.");
    }
    const targetExpression = node.arguments[0];
    const targetIdentifier = ts.isIdentifier(targetExpression)
      ? targetExpression
      : (ts.isExpressionWithTypeArguments?.(targetExpression) && ts.isIdentifier(targetExpression.expression)
        ? targetExpression.expression
        : (ts.isInstantiationExpression?.(targetExpression) && ts.isIdentifier(targetExpression.expression)
          ? targetExpression.expression
          : undefined));
    if (targetIdentifier === undefined || classNode.name === undefined || targetIdentifier.text !== classNode.name.text) {
      throwFlattenClassError(targetExpression, "FlattenCreate target must be the current class name.");
    }
    const classSymbol = getClassSymbol(classNode);
    const targetSymbol = getImmediateResolvedSymbol(targetIdentifier);
    if (classSymbol === undefined || targetSymbol === undefined || targetSymbol !== classSymbol) {
      throwFlattenClassError(targetExpression, "FlattenCreate target must be the current class name.");
    }
    const initExpression = node.arguments[1];
    if (!ts.isIdentifier(initExpression) || initExpression.text !== parameterName.text) {
      throwFlattenClassError(initExpression, "FlattenCreate init must be the current Create parameter.");
    }
    const parameterSymbol = getImmediateResolvedSymbol(parameterName);
    const initSymbol = getImmediateResolvedSymbol(initExpression);
    if (parameterSymbol === undefined || initSymbol === undefined || initSymbol !== parameterSymbol) {
      throwFlattenClassError(initExpression, "FlattenCreate init must be the current Create parameter.");
    }
    return node;
  }

  function getSpecialFlattenCreateMethod(member, classNode) {
    if (!ts.isMethodDeclaration(member) || !isStaticMember(member) || member.name === undefined) {
      return undefined;
    }
    const memberName = getMemberNameText(member.name);
    if (memberName !== FLATTEN_CREATE_METHOD_NAME) {
      return undefined;
    }
    if (member.body === undefined) {
      throwFlattenClassError(member, "FlattenClass static Create must have a method body.");
    }
    if (member.parameters.length !== 1) {
      throwFlattenClassError(member, "FlattenClass static Create must declare exactly one parameter.");
    }
    const parameter = member.parameters[0];
    if (!ts.isIdentifier(parameter.name)) {
      throwFlattenClassError(parameter.name, "FlattenClass static Create parameter must be a direct identifier.");
    }
    if (member.body.statements.length !== 1) {
      throwFlattenClassError(member.body, "FlattenClass static Create only supports a single return statement.");
    }
    const [statement] = member.body.statements;
    if (!ts.isReturnStatement(statement) || statement.expression === undefined) {
      throwFlattenClassError(member.body, "FlattenClass static Create only supports a single return statement.");
    }
    if (getDirectFlattenCreateCall(statement.expression, classNode, parameter.name) === undefined) {
      throwFlattenClassError(statement.expression, "FlattenCreate only supports direct return FlattenCreate(CurrentClass, init) inside static Create(init).");
    }
    return member;
  }

  function isSpecialFlattenCreateMethod(member, classNode) {
    return getSpecialFlattenCreateMethod(member, classNode) !== undefined;
  }

  function getFlattenedSpecialInitMethod(info) {
    for (let currentInfo = info; currentInfo !== undefined && currentInfo.decorated; currentInfo = currentInfo.baseInfo) {
      const initMethod = getOwnSpecialInitMethod(currentInfo);
      if (initMethod !== undefined) {
        return initMethod;
      }
    }
    return undefined;
  }

  function hasFlattenedSpecialInit(info, seen = new Set()) {
    if (info === undefined || !info.decorated) {
      return false;
    }
    if (seen.has(info)) {
      return false;
    }
    seen.add(info);

    if (getOwnSpecialInitMethod(info) !== undefined) {
      return true;
    }

    if (info.mixinLayers.length !== 0 && info.baseInfo !== undefined && info.baseRuntimeExpression !== undefined) {
      let currentBaseInfo = info.baseInfo;
      const fallbackBaseRuntimeExpression = info.baseRuntimeExpression;
      for (const layer of info.mixinLayers) {
        const layerInfo = createMixinApplicationLayerInfo(layer, currentBaseInfo, fallbackBaseRuntimeExpression);
        if (hasFlattenedSpecialInit(layerInfo, seen)) {
          return true;
        }
        currentBaseInfo = layerInfo;
      }
    }

    return hasFlattenedSpecialInit(info.baseInfo, seen);
  }

  function hasOwnSpecialInitMethod(info) {
    return getOwnSpecialInitMethod(info) !== undefined;
  }

  function getOwnSpecialInitMethod(info) {
    for (const member of info.node.members) {
      const initMethod = getSpecialFlattenInitMethod(member);
      if (initMethod !== undefined) {
        return initMethod;
      }
    }
    return undefined;
  }

  /**
   * @param {Types.ClassInfo} info
   * @param {TS.Identifier} className
   */
  function getSelectedFlattenInitTarget(info, className) {
    const ownInitMethod = getOwnSpecialInitMethod(info);
    if (ownInitMethod !== undefined) {
      return {
        kind: "direct",
        method: ownInitMethod,
        ownerExpression: cloneNodePreservingOriginal(className),
      };
    }
    const baseInfo = info.baseInfo !== undefined && info.baseInfo.decorated ? info.baseInfo : undefined;
    if (baseInfo === undefined || info.baseRuntimeExpression === undefined) {
      return undefined;
    }
    const directBaseInitMethod = getOwnSpecialInitMethod(baseInfo);
    if (directBaseInitMethod !== undefined) {
      return {
        kind: "direct",
        method: directBaseInitMethod,
        ownerExpression: cloneNodePreservingOriginal(info.baseRuntimeExpression),
      };
    }
    if (hasFlattenedSpecialInit(baseInfo)) {
      return {
        kind: "dispatch",
        ownerExpression: cloneNodePreservingOriginal(className),
      };
    }
    return undefined;
  }

  function getSpecialFlattenInitMethod(member) {
    if (!ts.isMethodDeclaration(member) || !isStaticMember(member) || member.name === undefined) {
      return undefined;
    }
    if (getMemberNameText(member.name) !== FLATTEN_INIT_METHOD_NAME) {
      return undefined;
    }
    if (member.body === undefined) {
      throwFlattenClassError(member, "FlattenClass static Init must have a method body.");
    }
    if (member.parameters.length !== 1) {
      throwFlattenClassError(member, "FlattenClass static Init must declare exactly one parameter.");
    }
    if (member.type !== undefined && member.type.kind !== ts.SyntaxKind.VoidKeyword) {
      throwFlattenClassError(member.type, "FlattenClass static Init only supports void return type or omitted return type.");
    }
    const parameter = member.parameters[0];
    if (!ts.isIdentifier(parameter.name)) {
      throwFlattenClassError(parameter.name, "FlattenClass static Init parameter must be a direct identifier.");
    }
    if (parameter.dotDotDotToken !== undefined) {
      throwFlattenClassError(parameter, "FlattenClass static Init does not support rest parameters.");
    }
    if (parameter.questionToken !== undefined) {
      throwFlattenClassError(parameter, "FlattenClass static Init does not support optional parameters.");
    }
    if (parameter.initializer !== undefined) {
      throwFlattenClassError(parameter.initializer, "FlattenClass static Init does not support default parameter values.");
    }
    return member;
  }

  function hasOwnFlattenCreateMethod(classNode) {
    return classNode.members.some((member) => isSpecialFlattenCreateMethod(member, classNode));
  }

  function isCreateElementAccess(node) {
    return ts.isElementAccessExpression(node)
      && ts.isStringLiteral(node.argumentExpression)
      && node.argumentExpression.text === FLATTEN_CREATE_METHOD_NAME;
  }

  function getFlattenCreateCallTargetInfo(expression, seenDeclarations = new Set()) {
    const current = unwrapExpression(expression);
    if (ts.isPropertyAccessExpression(current) && current.name.text === FLATTEN_CREATE_METHOD_NAME) {
      const classInfo = getClassInfoFromExpression(current.expression);
      return classInfo !== undefined && classInfo.decorated ? { classInfo, node: current.name } : undefined;
    }
    if (isCreateElementAccess(current)) {
      const classInfo = getClassInfoFromExpression(current.expression);
      return classInfo !== undefined && classInfo.decorated ? { classInfo, node: current.argumentExpression } : undefined;
    }
    if (ts.isIdentifier(current)) {
      const symbol = checker !== undefined ? checker.getSymbolAtLocation(current) : undefined;
      const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      if (declaration !== undefined && !seenDeclarations.has(declaration) && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
        const declarationList = declaration.parent;
        const isConstAlias = ts.isVariableDeclarationList(declarationList) && (declarationList.flags & ts.NodeFlags.Const) !== 0;
        if (isConstAlias) {
          seenDeclarations.add(declaration);
          return getFlattenCreateCallTargetInfo(declaration.initializer, seenDeclarations);
        }
      }
      if (declaration !== undefined && !seenDeclarations.has(declaration) && ts.isBindingElement(declaration) && ts.isIdentifier(declaration.name)) {
        const bindingPattern = declaration.parent;
        const variableDeclaration = bindingPattern.parent;
        const declarationList = variableDeclaration.parent;
        const isConstAlias = ts.isObjectBindingPattern(bindingPattern)
          && ts.isVariableDeclaration(variableDeclaration)
          && variableDeclaration.initializer !== undefined
          && ts.isVariableDeclarationList(declarationList)
          && (declarationList.flags & ts.NodeFlags.Const) !== 0;
        if (isConstAlias) {
          const propertyName = declaration.propertyName !== undefined ? getMemberNameText(declaration.propertyName) : declaration.name.text;
          if (propertyName === FLATTEN_CREATE_METHOD_NAME) {
            seenDeclarations.add(declaration);
            const sourceTarget = variableDeclaration.initializer;
            const sourceClassInfo = getClassInfoFromExpression(sourceTarget);
            if (sourceClassInfo !== undefined && sourceClassInfo.decorated) {
              return { classInfo: sourceClassInfo, node: declaration.name };
            }
            return getFlattenCreateCallTargetInfo(
              ts.factory.createPropertyAccessExpression(cloneNode(sourceTarget), ts.factory.createIdentifier(FLATTEN_CREATE_METHOD_NAME)),
              seenDeclarations,
            );
          }
        }
      }
    }
    return undefined;
  }

  function getFlattenInitCallTargetInfo(expression) {
    const current = unwrapExpression(expression);
    if (ts.isPropertyAccessExpression(current) && current.name.text === FLATTEN_INIT_METHOD_NAME) {
      const classInfo = getClassInfoFromExpression(current.expression);
      return classInfo !== undefined && classInfo.decorated ? { classInfo, node: current.name, classExpression: current.expression } : undefined;
    }
    if (ts.isElementAccessExpression(current)
      && ts.isStringLiteral(current.argumentExpression)
      && current.argumentExpression.text === FLATTEN_INIT_METHOD_NAME) {
      const classInfo = getClassInfoFromExpression(current.expression);
      return classInfo !== undefined && classInfo.decorated ? { classInfo, node: current.argumentExpression, classExpression: current.expression } : undefined;
    }
    return undefined;
  }

  function expressionContainsFlattenCreateUsage(node, seenDeclarations = new Set()) {
    if (ts.isCallExpression(node) && isCanonicalFlattenApiReference(node.expression, FLATTEN_CREATE_API_NAME)) {
      return true;
    }
    if (ts.isIdentifier(node)) {
      const symbol = checker !== undefined ? checker.getSymbolAtLocation(node) : undefined;
      const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
      if (declaration !== undefined && !seenDeclarations.has(declaration) && ts.isVariableDeclaration(declaration) && ts.isIdentifier(declaration.name) && declaration.initializer !== undefined) {
        const declarationList = declaration.parent;
        const isConstAlias = ts.isVariableDeclarationList(declarationList) && (declarationList.flags & ts.NodeFlags.Const) !== 0;
        if (isConstAlias) {
          seenDeclarations.add(declaration);
          return expressionContainsFlattenCreateUsage(declaration.initializer, seenDeclarations);
        }
      }
    }
    let found = false;
    ts.forEachChild(node, (child) => {
      if (found) {
        return;
      }
      if (ts.isExpression(child) && expressionContainsFlattenCreateUsage(child, seenDeclarations)) {
        found = true;
      }
    });
    return found;
  }

  function validateUnsupportedFlattenCreateMember(member, classNode) {
    if (ts.isPropertyDeclaration(member) && isStaticMember(member) && member.name !== undefined && getMemberNameText(member.name) === FLATTEN_CREATE_METHOD_NAME) {
      throwFlattenClassError(member, "FlattenClass static Create only supports method declaration form.");
    }
    if (ts.isPropertyDeclaration(member) && isStaticMember(member) && member.name !== undefined && getMemberNameText(member.name) === FLATTEN_INIT_METHOD_NAME) {
      throwFlattenClassError(member, "FlattenClass static Init only supports method declaration form.");
    }
    if (ts.isMethodDeclaration(member) && isStaticMember(member) && member.name !== undefined && getMemberNameText(member.name) === FLATTEN_CREATE_METHOD_NAME) {
      getSpecialFlattenCreateMethod(member, classNode);
      return;
    }
    if (ts.isMethodDeclaration(member) && isStaticMember(member) && member.name !== undefined && getMemberNameText(member.name) === FLATTEN_INIT_METHOD_NAME) {
      getSpecialFlattenInitMethod(member);
      return;
    }
    if ((ts.isMethodDeclaration(member) && member.body !== undefined && expressionContainsFlattenCreateUsage(member.body))
      || (ts.isPropertyDeclaration(member) && member.initializer !== undefined && expressionContainsFlattenCreateUsage(member.initializer))) {
      throwFlattenClassError(member, "FlattenCreate only supports direct return FlattenCreate(CurrentClass, init) inside static Create(init).");
    }
  }

  return {
    getPropertyTypeNode, getInheritedPropertyTypeNode, getMatchingStaticRuntimeValueMirrorName,
    classifyInstanceFieldInitializer, validateFlattenSuperTargets, validateDecoratedClassExpression,
    validateFlattenClassContract, getClassSurface, getFlattenedInstanceFieldMembers,
    isSpecialFlattenCreateMethod, hasFlattenedSpecialInit, hasOwnSpecialInitMethod, getOwnSpecialInitMethod,
    getSelectedFlattenInitTarget, getSpecialFlattenInitMethod, hasOwnFlattenCreateMethod,
    getFlattenCreateCallTargetInfo, getFlattenInitCallTargetInfo, validateUnsupportedFlattenCreateMember,
  };
}

module.exports = createContracts;
