// @ts-check
"use strict";

/** @import * as TS from "typescript" */
/** @import * as Types from "../transform-types" */

/**
 * 解析工厂和 extends 链。混入层、原始类与合成类共用同一份符号缓存。
 * @param {ReturnType<typeof import("./symbols.js")>} symbols
 */
function createMixins(symbols) {
  const {
    program, ts, checker, classInfoBySymbol, mixinFactoryInfoByMethod, validMixinLayerClassNodes,
    flattenMixinFactoryMethodByMemberAccess, NO_FLATTEN_MIXIN_FACTORY_METHOD, FLATTEN_CREATE_METHOD_NAME,
    FLATTEN_INIT_METHOD_NAME, FLATTEN_IS_A_PROPERTY_NAME, FLATTEN_CTOR_PROPERTY_NAME,
    FLATTEN_INIT_DISPATCH_PROPERTY_NAME, FLATTEN_DEFAULT_VALUE_INIT_PROPERTY_NAME,
    FLATTEN_OWN_DEFAULT_VALUE_INIT_PROPERTY_NAME, FLATTEN_INHERITED_DEFAULT_VALUE_INIT_PREFIX, getDecorators,
    throwFlattenClassError, getMemberNameText, getStaticPropertyNameText, unwrapExpression,
    getImmediateResolvedSymbol, resolveValueSymbol, isFlattenDecoratorExpression,
    isFlattenMixinFactoryDecoratorExpression, hasFlattenDecorator, hasFlattenMixinFactoryDecorator,
    isTopLevelClassDeclaration, isStaticMember, isSupportedInstanceProperty, containsSuperReference,
    containsThisReference, getClassSymbol, getBaseExpression,
  } = symbols;

  /** @type {{ names: Set<string>, hasUnknownName: boolean } | undefined} */
  let flattenMixinFactoryMethodNameIndex;

  function getFlattenMixinFactoryMethodNameIndex() {
    if (flattenMixinFactoryMethodNameIndex !== undefined) {
      return flattenMixinFactoryMethodNameIndex;
    }
    if (program === undefined || typeof program.getSourceFiles !== "function") {
      return undefined;
    }

    /** @type {Set<string>} */
    const names = new Set();
    let hasUnknownName = false;
    for (const sourceFile of program.getSourceFiles()) {
      if (sourceFile.isDeclarationFile || !sourceFile.text.includes("@")) {
        continue;
      }
      function visit(node) {
        if (ts.isMethodDeclaration(node) && getDecorators(node).length > 0 && hasFlattenMixinFactoryDecorator(node)) {
          const methodName = node.name !== undefined ? getStaticPropertyNameText(node.name) : undefined;
          if (methodName === undefined) {
            hasUnknownName = true;
          } else {
            names.add(methodName);
          }
        }
        ts.forEachChild(node, visit);
      }
      visit(sourceFile);
    }
    flattenMixinFactoryMethodNameIndex = { names, hasUnknownName };
    return flattenMixinFactoryMethodNameIndex;
  }

  function mayReferenceFlattenMixinFactoryMethod(memberName) {
    const index = getFlattenMixinFactoryMethodNameIndex();
    if (index === undefined || index.hasUnknownName) {
      return true;
    }
    return memberName === undefined ? index.names.size > 0 : index.names.has(memberName);
  }

  function cacheFlattenMixinFactoryMemberAccessResult(expression, method) {
    flattenMixinFactoryMethodByMemberAccess.set(expression, method ?? NO_FLATTEN_MIXIN_FACTORY_METHOD);
    return method;
  }

  function isValidMixinLayerClassNode(node) {
    if (validMixinLayerClassNodes.has(node)) {
      return true;
    }
    const originalNode = typeof ts.getOriginalNode === "function" ? ts.getOriginalNode(node) : node.original;
    return originalNode !== undefined && validMixinLayerClassNodes.has(originalNode);
  }

  function isNodeInside(node, ancestor) {
    for (let current = node; current !== undefined; current = current.parent) {
      if (current === ancestor) {
        return true;
      }
    }
    return false;
  }

  function isIdentifierDeclarationName(node) {
    const parent = node.parent;
    if (parent === undefined) {
      return false;
    }
    if ((ts.isClassDeclaration(parent) || ts.isFunctionDeclaration(parent) || ts.isMethodDeclaration(parent) || ts.isPropertyDeclaration(parent) || ts.isVariableDeclaration(parent) || ts.isParameter(parent) || ts.isEnumDeclaration(parent)) && parent.name === node) {
      return true;
    }
    if (ts.isBindingElement(parent) && parent.name === node) {
      return true;
    }
    if ((ts.isImportSpecifier(parent) || ts.isNamespaceImport(parent) || ts.isImportClause(parent)) && parent.name === node) {
      return true;
    }
    return false;
  }

  function isIdentifierPropertyNameOnly(node) {
    const parent = node.parent;
    if (parent === undefined) {
      return false;
    }
    if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
      return true;
    }
    if (ts.isPropertyAssignment(parent) && parent.name === node) {
      return true;
    }
    if (ts.isMethodDeclaration(parent) && parent.name === node) {
      return true;
    }
    if (ts.isPropertyDeclaration(parent) && parent.name === node) {
      return true;
    }
    return false;
  }

  function isIdentifierInTypeOnlyPosition(node, boundary) {
    for (let current = node.parent; current !== undefined && current !== boundary; current = current.parent) {
      if (typeof ts.isTypeNode === "function" && ts.isTypeNode(current)) {
        return true;
      }
    }
    return false;
  }

  function findDisallowedMixinBaseOrSelfReference(node, method, mixinClass, options = {}) {
    const baseParameter = method.parameters[0];
    const baseSymbol = ts.isIdentifier(baseParameter.name) ? getImmediateResolvedSymbol(baseParameter.name) : undefined;
    const mixinClassSymbol = mixinClass.name !== undefined ? getImmediateResolvedSymbol(mixinClass.name) : undefined;
    const allowBaseReference = options.allowBaseReference === true;
    const allowMixinClassReference = options.allowMixinClassReference === true;
    let found;
    function visit(current) {
      if (found !== undefined) {
        return;
      }
      if (ts.isIdentifier(current) && !isIdentifierInTypeOnlyPosition(current, node) && !isIdentifierDeclarationName(current) && !isIdentifierPropertyNameOnly(current)) {
        const symbol = getImmediateResolvedSymbol(current);
        if (symbol !== undefined && ((!allowBaseReference && symbol === baseSymbol) || (!allowMixinClassReference && symbol === mixinClassSymbol))) {
          found = current;
          return;
        }
      }
      ts.forEachChild(current, visit);
    }
    visit(node);
    return found;
  }

  function isAssignmentOperatorKind(kind) {
    return kind === ts.SyntaxKind.EqualsToken
      || kind === ts.SyntaxKind.PlusEqualsToken
      || kind === ts.SyntaxKind.MinusEqualsToken
      || kind === ts.SyntaxKind.AsteriskAsteriskEqualsToken
      || kind === ts.SyntaxKind.AsteriskEqualsToken
      || kind === ts.SyntaxKind.SlashEqualsToken
      || kind === ts.SyntaxKind.PercentEqualsToken
      || kind === ts.SyntaxKind.LessThanLessThanEqualsToken
      || kind === ts.SyntaxKind.GreaterThanGreaterThanEqualsToken
      || kind === ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken
      || kind === ts.SyntaxKind.AmpersandEqualsToken
      || kind === ts.SyntaxKind.BarEqualsToken
      || kind === ts.SyntaxKind.CaretEqualsToken
      || kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken
      || kind === ts.SyntaxKind.BarBarEqualsToken
      || kind === ts.SyntaxKind.QuestionQuestionEqualsToken;
  }

  function findIdentifierWriteTarget(node, symbol) {
    let found;
    function visitTarget(current) {
      if (found !== undefined) {
        return;
      }
      const unwrapped = unwrapExpression(current);
      if (ts.isIdentifier(unwrapped)) {
        if (getImmediateResolvedSymbol(unwrapped) === symbol) {
          found = unwrapped;
        }
        return;
      }
      if (ts.isPropertyAccessExpression(unwrapped) || ts.isElementAccessExpression(unwrapped)) {
        return;
      }
      ts.forEachChild(unwrapped, visitTarget);
    }
    visitTarget(node);
    return found;
  }

  function findDisallowedMixinLayerRebind(node, mixinClass) {
    const mixinClassSymbol = mixinClass.name !== undefined ? getImmediateResolvedSymbol(mixinClass.name) : undefined;
    if (mixinClassSymbol === undefined) {
      return undefined;
    }
    let found;
    function visit(current) {
      if (found !== undefined) {
        return;
      }
      if (ts.isBinaryExpression(current) && isAssignmentOperatorKind(current.operatorToken.kind)) {
        found = findIdentifierWriteTarget(current.left, mixinClassSymbol);
        if (found !== undefined) {
          return;
        }
      }
      if ((ts.isPrefixUnaryExpression(current) || ts.isPostfixUnaryExpression(current))
        && (current.operator === ts.SyntaxKind.PlusPlusToken || current.operator === ts.SyntaxKind.MinusMinusToken)) {
        found = findIdentifierWriteTarget(current.operand, mixinClassSymbol);
        if (found !== undefined) {
          return;
        }
      }
      ts.forEachChild(current, visit);
    }
    visit(node);
    return found;
  }

  function validateFlattenMixinFactoryLocalDeclaration(statement) {
    if (ts.isFunctionDeclaration(statement)) {
      if (statement.name === undefined) {
        throwFlattenClassError(statement, "FlattenMixinFactory mixin method local function declarations must be named.");
      }
      return;
    }
    if (!ts.isVariableStatement(statement) || (statement.declarationList.flags & ts.NodeFlags.Const) === 0) {
      throwFlattenClassError(statement, "FlattenMixinFactory mixin method local declarations only support const variables and function declarations before the mixin layer class.");
    }
    for (const declaration of statement.declarationList.declarations) {
      if (!ts.isIdentifier(declaration.name)) {
        throwFlattenClassError(declaration.name, "FlattenMixinFactory mixin method local const declarations must use direct identifiers.");
      }
    }
  }

  function validateMixinLayerClassMember(member, method, mixinClass) {
    if (ts.isConstructorDeclaration(member)) {
      throwFlattenClassError(member, "mixin layer class does not support constructors.");
    }
    if (ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member) || (ts.isAutoAccessorPropertyDeclaration !== undefined && ts.isAutoAccessorPropertyDeclaration(member))) {
      throwFlattenClassError(member, "mixin layer class does not support accessors.");
    }
    if (ts.isClassStaticBlockDeclaration?.(member)) {
      throwFlattenClassError(member, "mixin layer class does not support static blocks.");
    }
    if ((ts.isPropertyDeclaration(member) || ts.isMethodDeclaration(member)) && member.name !== undefined) {
      if (ts.isPrivateIdentifier(member.name)) {
        throwFlattenClassError(member.name, "mixin layer class does not support private identifiers.");
      }
      const memberName = getMemberNameText(member.name);
      if (memberName === undefined) {
        throwFlattenClassError(member.name, "mixin layer class does not support computed member names.");
      }
      if (memberName === FLATTEN_IS_A_PROPERTY_NAME || memberName === FLATTEN_CTOR_PROPERTY_NAME || memberName === FLATTEN_INIT_DISPATCH_PROPERTY_NAME || memberName === FLATTEN_DEFAULT_VALUE_INIT_PROPERTY_NAME || memberName === FLATTEN_OWN_DEFAULT_VALUE_INIT_PROPERTY_NAME || memberName.startsWith(FLATTEN_INHERITED_DEFAULT_VALUE_INIT_PREFIX)) {
        throwFlattenClassError(member.name, "mixin layer class reserves internal member names __flatten_is_a, __flatten_ctor, __flatten_init_dispatch, __flatten_init_default_value, and __flatten_init_own_default_value, plus the __flatten_init_inherited_default_value_ prefix.");
      }
      if (isStaticMember(member) && (memberName === FLATTEN_CREATE_METHOD_NAME || memberName === FLATTEN_INIT_METHOD_NAME)) {
        throwFlattenClassError(member.name, "mixin layer class does not support static Create or static Init.");
      }
    }
    const memberDecorators = getDecorators(member);
    if (memberDecorators.length > 0 && (!ts.isPropertyDeclaration(member) || isStaticMember(member))) {
      throwFlattenClassError(memberDecorators[0], "mixin layer class only supports ordinary decorators on instance fields.");
    }
    if (ts.isMethodDeclaration(member)) {
      for (const parameter of member.parameters) {
        const parameterDecorators = getDecorators(parameter);
        if (parameterDecorators.length > 0) {
          throwFlattenClassError(parameterDecorators[0], "FlattenClass does not support parameter decorators.");
        }
      }
    }
    if (containsSuperReference(member)) {
      throwFlattenClassError(member, "mixin layer class does not support super references.");
    }
    if (isSupportedInstanceProperty(member) && member.initializer !== undefined && containsThisReference(member.initializer)) {
      throwFlattenClassError(member.initializer, "mixin layer class does not support 'this' in instance field initializers.");
    }
    if (ts.isPropertyDeclaration(member) || ts.isMethodDeclaration(member)) {
      const allowStaticRuntimeInitializerReference = ts.isPropertyDeclaration(member) && isStaticMember(member) && member.initializer !== undefined;
      const disallowedReference = findDisallowedMixinBaseOrSelfReference(member, method, mixinClass, {
        allowBaseReference: allowStaticRuntimeInitializerReference,
        allowMixinClassReference: allowStaticRuntimeInitializerReference,
      });
      if (disallowedReference !== undefined) {
        throwFlattenClassError(disallowedReference, "mixin layer class members must not reference the mixin method base parameter or their own runtime class value.");
      }
    }
  }

  function getFlattenMixinFactoryMethodFromExpression(expression) {
    const current = unwrapExpression(expression);
    if (!ts.isPropertyAccessExpression(current) || checker === undefined) {
      return undefined;
    }
    const symbol = checker.getSymbolAtLocation(current.name);
    const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    if (declaration === undefined || !ts.isMethodDeclaration(declaration) || !hasFlattenMixinFactoryDecorator(declaration)) {
      return undefined;
    }
    return declaration;
  }

  function getFlattenMixinFactoryApplicationMethodFromExpression(expression) {
    const current = unwrapExpression(expression);
    if (!ts.isPropertyAccessExpression(current)) {
      return undefined;
    }
    const ownerSymbol = resolveValueSymbol(current.expression);
    const ownerClass = ownerSymbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    if (ownerClass === undefined) {
      throwFlattenClassError(current.expression, "FlattenMixinFactory calls in FlattenClass extends must use a statically resolvable class owner or const class alias.");
    }
    return getFlattenMixinFactoryMethodFromOwnerProperty(ownerClass, current.expression, current.name.text);
  }

  function getFlattenMixinFactoryMethodFromClassMember(classDeclaration, memberName) {
    if (memberName === undefined) {
      return undefined;
    }
    return classDeclaration.members.find((member) => ts.isMethodDeclaration(member)
      && isStaticMember(member)
      && member.name !== undefined
      && getMemberNameText(member.name) === memberName
      && hasFlattenMixinFactoryDecorator(member));
  }

  function getAnyFlattenMixinFactoryMethodFromClass(classDeclaration) {
    return classDeclaration.members.find((member) => ts.isMethodDeclaration(member)
      && isStaticMember(member)
      && hasFlattenMixinFactoryDecorator(member));
  }

  function getFlattenMixinFactoryMethodFromOwnerTypeProperty(ownerExpression, memberName) {
    if (checker === undefined) {
      return undefined;
    }
    const ownerType = checker.getTypeAtLocation(ownerExpression);
    const propertySymbol = ownerType.getProperty(memberName);
    const propertyDeclaration = propertySymbol?.valueDeclaration ?? propertySymbol?.declarations?.[0];
    return propertyDeclaration !== undefined && ts.isMethodDeclaration(propertyDeclaration) && hasFlattenMixinFactoryDecorator(propertyDeclaration) ? propertyDeclaration : undefined;
  }

  function getAnyFlattenMixinFactoryMethodFromOwnerType(ownerExpression) {
    if (checker === undefined) {
      return undefined;
    }
    const ownerType = checker.getTypeAtLocation(ownerExpression);
    for (const property of ownerType.getProperties()) {
      const propertyDeclaration = property.valueDeclaration ?? property.declarations?.[0];
      if (propertyDeclaration !== undefined && ts.isMethodDeclaration(propertyDeclaration) && hasFlattenMixinFactoryDecorator(propertyDeclaration)) {
        return propertyDeclaration;
      }
    }
    return undefined;
  }

  function getFlattenMixinFactoryMethodFromOwnerProperty(ownerClass, ownerExpression, memberName) {
    if (!mayReferenceFlattenMixinFactoryMethod(memberName)) {
      return undefined;
    }
    if (ownerClass !== undefined) {
      const directMethod = getFlattenMixinFactoryMethodFromClassMember(ownerClass, memberName);
      if (directMethod !== undefined) {
        return directMethod;
      }
    }
    return getFlattenMixinFactoryMethodFromOwnerTypeProperty(ownerExpression, memberName);
  }

  function getAnyFlattenMixinFactoryMethodFromOwner(ownerClass, ownerExpression) {
    if (!mayReferenceFlattenMixinFactoryMethod(undefined)) {
      return undefined;
    }
    return (ownerClass !== undefined ? getAnyFlattenMixinFactoryMethodFromClass(ownerClass) : undefined) ?? getAnyFlattenMixinFactoryMethodFromOwnerType(ownerExpression);
  }

  function getFlattenMixinFactoryMethodFromAnyMemberAccess(expression) {
    const current = unwrapExpression(expression);
    if (checker === undefined) {
      return undefined;
    }
    const cached = flattenMixinFactoryMethodByMemberAccess.get(current);
    if (cached !== undefined) {
      return cached === NO_FLATTEN_MIXIN_FACTORY_METHOD ? undefined : cached;
    }
    let ownerExpression;
    let memberName;
    if (ts.isPropertyAccessExpression(current)) {
      ownerExpression = current.expression;
      memberName = current.name.text;
    } else if (ts.isElementAccessExpression(current) && current.argumentExpression !== undefined) {
      ownerExpression = current.expression;
      const argument = unwrapExpression(current.argumentExpression);
      memberName = ts.isStringLiteral(argument) || ts.isNumericLiteral(argument) ? argument.text : undefined;
    } else {
      return undefined;
    }
    if (!mayReferenceFlattenMixinFactoryMethod(memberName)) {
      return cacheFlattenMixinFactoryMemberAccessResult(current, undefined);
    }
    const ownerSymbol = resolveValueSymbol(ownerExpression);
    const ownerClass = ownerSymbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    if (memberName !== undefined) {
      const method = getFlattenMixinFactoryMethodFromOwnerProperty(ownerClass, ownerExpression, memberName);
      if (method !== undefined) {
        return cacheFlattenMixinFactoryMemberAccessResult(current, method);
      }
    } else if (ts.isElementAccessExpression(current)) {
      return cacheFlattenMixinFactoryMemberAccessResult(current, getAnyFlattenMixinFactoryMethodFromOwner(ownerClass, ownerExpression));
    }
    if (ts.isPropertyAccessExpression(current)) {
      return cacheFlattenMixinFactoryMemberAccessResult(current, getFlattenMixinFactoryMethodFromExpression(current));
    }
    const symbol = checker.getSymbolAtLocation(current.argumentExpression) ?? checker.getSymbolAtLocation(current);
    const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0];
    return cacheFlattenMixinFactoryMemberAccessResult(
      current,
      declaration !== undefined && ts.isMethodDeclaration(declaration) && hasFlattenMixinFactoryDecorator(declaration) ? declaration : undefined,
    );
  }

  function getFlattenMixinFactoryMethodFromBindingElement(element) {
    if (!ts.isObjectBindingPattern(element.parent)) {
      return undefined;
    }
    const declaration = element.parent.parent;
    if (!ts.isVariableDeclaration(declaration) || declaration.initializer === undefined) {
      return undefined;
    }
    if (element.dotDotDotToken !== undefined) {
      if (!mayReferenceFlattenMixinFactoryMethod(undefined)) {
        return undefined;
      }
      const ownerSymbol = resolveValueSymbol(declaration.initializer);
      const ownerClass = ownerSymbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
      return getAnyFlattenMixinFactoryMethodFromOwner(ownerClass, declaration.initializer);
    }
    const propertyName = element.propertyName ?? element.name;
    const propertyNameText = getStaticPropertyNameText(propertyName);
    if (!mayReferenceFlattenMixinFactoryMethod(propertyNameText)) {
      return undefined;
    }
    const ownerSymbol = resolveValueSymbol(declaration.initializer);
    const ownerClass = ownerSymbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    if (propertyNameText === undefined) {
      return getAnyFlattenMixinFactoryMethodFromOwner(ownerClass, declaration.initializer);
    }
    return getFlattenMixinFactoryMethodFromOwnerProperty(ownerClass, declaration.initializer, propertyNameText);
  }

  function getFlattenMixinFactoryMethodFromAssignmentProperty(property) {
    const parent = property.parent;
    if (parent === undefined || !ts.isObjectLiteralExpression(parent)) {
      return undefined;
    }
    const parentExpression = parent.parent;
    if (parentExpression === undefined) {
      return undefined;
    }
    const assignment = ts.isParenthesizedExpression(parentExpression) ? parentExpression.parent : parentExpression;
    if (!ts.isBinaryExpression(assignment) || unwrapExpression(assignment.left) !== parent || assignment.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
      return undefined;
    }
    if (ts.isSpreadAssignment(property)) {
      if (!mayReferenceFlattenMixinFactoryMethod(undefined)) {
        return undefined;
      }
      const ownerSymbol = resolveValueSymbol(assignment.right);
      const ownerClass = ownerSymbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
      return getAnyFlattenMixinFactoryMethodFromOwner(ownerClass, assignment.right);
    }
    if (!ts.isShorthandPropertyAssignment(property) && !ts.isPropertyAssignment(property)) {
      return undefined;
    }
    const propertyName = property.name;
    const propertyNameText = getStaticPropertyNameText(propertyName);
    if (!mayReferenceFlattenMixinFactoryMethod(propertyNameText)) {
      return undefined;
    }
    const ownerSymbol = resolveValueSymbol(assignment.right);
    const ownerClass = ownerSymbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    if (propertyNameText === undefined) {
      return getAnyFlattenMixinFactoryMethodFromOwner(ownerClass, assignment.right);
    }
    return getFlattenMixinFactoryMethodFromOwnerProperty(ownerClass, assignment.right, propertyNameText);
  }

  function getFlattenMixinFactoryInfo(method) {
    const cached = mixinFactoryInfoByMethod.get(method);
    if (cached !== undefined) {
      return cached;
    }
    const ownerClass = method.parent;
    if (!ts.isClassDeclaration(ownerClass) || !isTopLevelClassDeclaration(ownerClass)) {
      throwFlattenClassError(method, "FlattenMixinFactory only supports mixin methods on top-level class declarations.");
    }
    const methodDecorators = getDecorators(method);
    const nonMixinFactoryDecorators = methodDecorators.filter((decorator) => !isFlattenMixinFactoryDecoratorExpression(decorator.expression));
    if (nonMixinFactoryDecorators.length > 0) {
      throwFlattenClassError(nonMixinFactoryDecorators[0], "FlattenMixinFactory does not support mixing with other method decorators.");
    }
    if (!isStaticMember(method)) {
      throwFlattenClassError(method, "FlattenMixinFactory only supports static mixin methods.");
    }
    if (method.parameters.length !== 1) {
      throwFlattenClassError(method, "FlattenMixinFactory mixin method must declare exactly one base parameter.");
    }
    const parameter = method.parameters[0];
    const parameterDecorators = getDecorators(parameter);
    if (parameterDecorators.length > 0) {
      throwFlattenClassError(parameterDecorators[0], "FlattenClass does not support parameter decorators.");
    }
    if (!ts.isIdentifier(parameter.name)) {
      throwFlattenClassError(parameter.name, "FlattenMixinFactory mixin method base parameter must be a direct identifier.");
    }
    if (method.body === undefined) {
      throwFlattenClassError(method, "FlattenMixinFactory mixin method must have a method body.");
    }
    const statements = method.body.statements;
    if (statements.length < 2) {
      throwFlattenClassError(method.body, "FlattenMixinFactory mixin method body must contain local declarations, one local @FlattenClass layer class declaration, and one return statement.");
    }
    const classIndex = statements.findIndex((statement) => ts.isClassDeclaration(statement) && hasFlattenDecorator(statement));
    if (classIndex < 0) {
      throwFlattenClassError(method.body, "FlattenMixinFactory mixin method must declare exactly one named local @FlattenClass layer class.");
    }
    const classStatement = statements[classIndex];
    const returnStatement = statements[statements.length - 1];
    for (let index = 0; index < classIndex; index++) {
      const statement = statements[index];
      validateFlattenMixinFactoryLocalDeclaration(statement);
    }
    for (let index = classIndex + 1; index < statements.length - 1; index++) {
      const statement = statements[index];
      if (!ts.isExpressionStatement(statement)) {
        throwFlattenClassError(statement, "FlattenMixinFactory mixin method only supports expression statements after its mixin layer class declaration.");
      }
      const disallowedRebind = findDisallowedMixinLayerRebind(statement, classStatement);
      if (disallowedRebind !== undefined) {
        throwFlattenClassError(disallowedRebind, "FlattenMixinFactory mixin method expression statements must not rebind the mixin layer class.");
      }
    }
    if (statements.some((statement, index) => index !== classIndex && ts.isClassDeclaration(statement) && hasFlattenDecorator(statement))) {
      throwFlattenClassError(method.body, "FlattenMixinFactory mixin method must declare exactly one named local @FlattenClass layer class.");
    }
    if (!ts.isClassDeclaration(classStatement) || classStatement.name === undefined || !hasFlattenDecorator(classStatement)) {
      throwFlattenClassError(classStatement, "FlattenMixinFactory mixin method must declare a named local @FlattenClass layer class.");
    }
    const returnedExpression = returnStatement.expression !== undefined ? unwrapExpression(returnStatement.expression) : undefined;
    if (!ts.isReturnStatement(returnStatement) || returnedExpression === undefined || !ts.isIdentifier(returnedExpression) || returnedExpression.text !== classStatement.name.text) {
      throwFlattenClassError(returnStatement, "FlattenMixinFactory mixin method must directly return its mixin layer class.");
    }
    const baseExpression = getBaseExpression(classStatement);
    const unwrappedBaseExpression = baseExpression !== undefined ? unwrapExpression(baseExpression) : undefined;
    const extendsBaseParameter = unwrappedBaseExpression !== undefined
      && ts.isIdentifier(unwrappedBaseExpression)
      && unwrappedBaseExpression.text === parameter.name.text;
    if (!extendsBaseParameter) {
      const intrinsicBaseChain = baseExpression !== undefined ? getFlattenBaseChainFromExpression(baseExpression) : undefined;
      if (parameter.initializer === undefined || intrinsicBaseChain === undefined || intrinsicBaseChain.baseInfo === undefined || !intrinsicBaseChain.baseInfo.decorated) {
        throwFlattenClassError(classStatement, "mixin layer class must directly extend the mixin method base parameter, or extend a FlattenClass intrinsic base when the mixin method declares a default base.");
      }
    }
    const classDecorators = getDecorators(classStatement);
    const nonFlattenDecorators = classDecorators.filter((decorator) => !isFlattenDecoratorExpression(decorator.expression));
    if (nonFlattenDecorators.length > 0) {
      throwFlattenClassError(nonFlattenDecorators[0], "mixin layer class does not support mixing @FlattenClass with other class decorators.");
    }
    for (let index = 0; index < classIndex; index++) {
      const disallowedReference = findDisallowedMixinBaseOrSelfReference(statements[index], method, classStatement);
      if (disallowedReference !== undefined) {
        throwFlattenClassError(disallowedReference, "FlattenMixinFactory mixin method local declarations must not reference the mixin method base parameter or mixin layer runtime class value.");
      }
    }
    for (const member of classStatement.members) {
      validateMixinLayerClassMember(member, method, classStatement);
    }
    validMixinLayerClassNodes.add(classStatement);
    const info = { method, classNode: classStatement, parameterName: parameter.name.text };
    mixinFactoryInfoByMethod.set(method, info);
    return info;
  }

  /**
   * @param {TS.Expression} expression
   * @returns {Types.BaseChain | undefined}
   */
  function getFlattenBaseChainFromExpression(expression) {
    const current = unwrapExpression(expression);
    if (ts.isCallExpression(current)) {
      const method = getFlattenMixinFactoryApplicationMethodFromExpression(current.expression);
      if (method === undefined) {
        return undefined;
      }
      if (current.arguments.length > 1) {
        throwFlattenClassError(current, "FlattenMixinFactory calls in FlattenClass extends must pass at most one base argument.");
      }
      const mixinInfo = getFlattenMixinFactoryInfo(method);
      const parameter = method.parameters[0];
      const baseExpression = current.arguments[0] ?? parameter.initializer;
      if (baseExpression === undefined) {
        throwFlattenClassError(current, "FlattenMixinFactory calls in FlattenClass extends must pass a base argument unless the mixin method declares a default base.");
      }
      const baseChain = getFlattenBaseChainFromExpression(baseExpression);
      if (baseChain === undefined) {
        throwFlattenClassError(baseExpression, "FlattenMixinFactory base argument must resolve to a FlattenClass chain.");
      }
      return {
        baseInfo: baseChain.baseInfo,
        baseRuntimeExpression: baseChain.baseRuntimeExpression,
        mixinLayers: baseChain.mixinLayers.concat([{
          kind: "mixin",
          method,
          node: mixinInfo.classNode,
          factoryExpression: current.expression,
          typeArguments: current.typeArguments,
          usesDefaultBase: current.arguments.length === 0,
        }]),
      };
    }
    const symbol = resolveValueSymbol(current);
    const declaration = symbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    if (declaration === undefined) {
      return undefined;
    }
    const baseInfo = getClassInfo(declaration);
    return {
      baseInfo,
      baseRuntimeExpression: current,
      mixinLayers: [],
    };
  }

  /**
   * @param {TS.ClassDeclaration} node
   * @returns {Types.ClassInfo}
   */
  function getClassInfo(node) {
    const symbol = getClassSymbol(node);
    if (symbol !== undefined) {
      const cached = classInfoBySymbol.get(symbol);
      if (cached !== undefined) {
        return cached;
      }
    }

    const originalDeclaration = symbol?.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    const classNode = originalDeclaration ?? node;
    const baseExpression = getBaseExpression(classNode);
    const baseChain = baseExpression !== undefined ? getFlattenBaseChainFromExpression(baseExpression) : undefined;
    const info = {
      node,
      decorated: hasFlattenDecorator(classNode),
      baseExpression,
      baseRuntimeExpression: baseChain?.baseRuntimeExpression,
      baseDeclaration: baseChain?.baseInfo?.node,
      baseInfo: baseChain?.baseInfo,
      mixinLayers: baseChain?.mixinLayers ?? [],
    };

    if (symbol !== undefined) {
      classInfoBySymbol.set(symbol, info);
    }
    return info;
  }

  function getClassInfoFromExpression(node) {
    const symbol = resolveValueSymbol(node);
    if (symbol === undefined) {
      return undefined;
    }
    const declaration = symbol.declarations?.find((candidate) => ts.isClassDeclaration(candidate));
    return declaration !== undefined ? getClassInfo(declaration) : undefined;
  }

  function createMixinApplicationLayerBase(layer, fallbackBaseInfo, fallbackBaseRuntimeExpression) {
    const baseExpression = getBaseExpression(layer.node);
    if (baseExpression === undefined) {
      return { baseInfo: fallbackBaseInfo, baseRuntimeExpression: fallbackBaseRuntimeExpression };
    }

    const parameter = layer.method.parameters[0];
    const unwrappedBaseExpression = unwrapExpression(baseExpression);
    const extendsBaseParameter = ts.isIdentifier(unwrappedBaseExpression)
      && ts.isIdentifier(parameter.name)
      && unwrappedBaseExpression.text === parameter.name.text;
    if (extendsBaseParameter) {
      return { baseInfo: fallbackBaseInfo, baseRuntimeExpression: fallbackBaseRuntimeExpression };
    }

    const intrinsicBaseChain = getFlattenBaseChainFromExpression(baseExpression);
    if (intrinsicBaseChain !== undefined && intrinsicBaseChain.baseInfo !== undefined && intrinsicBaseChain.baseInfo.decorated) {
      return {
        baseInfo: intrinsicBaseChain.baseInfo,
        baseRuntimeExpression: intrinsicBaseChain.baseRuntimeExpression,
      };
    }

    throwFlattenClassError(layer.node, "mixin layer class base must resolve to the mixin method base parameter or a FlattenClass intrinsic base.");
  }

  function isIntrinsicMixinLayer(layer) {
    return getFlattenBaseChainFromExpression(getBaseExpression(layer.node)) !== undefined;
  }

  /**
   * @param {Types.MixinLayer} layer
   * @param {Types.ClassInfo} baseInfo
   * @param {TS.Expression} baseRuntimeExpression
   * @returns {Types.ClassInfo}
   */
  function createMixinApplicationLayerInfo(layer, baseInfo, baseRuntimeExpression) {
    const layerBase = createMixinApplicationLayerBase(layer, baseInfo, baseRuntimeExpression);
    return {
      node: layer.node,
      decorated: true,
      baseExpression: getBaseExpression(layer.node),
      baseRuntimeExpression: layerBase.baseRuntimeExpression,
      baseDeclaration: layerBase.baseInfo?.node,
      baseInfo: layerBase.baseInfo,
      mixinLayers: [],
      synthetic: true,
      materializedInFactory: isIntrinsicMixinLayer(layer),
    };
  }

  return {
    isValidMixinLayerClassNode, getFlattenMixinFactoryMethodFromAnyMemberAccess,
    getFlattenMixinFactoryMethodFromBindingElement, getFlattenMixinFactoryMethodFromAssignmentProperty,
    getFlattenMixinFactoryInfo, getFlattenBaseChainFromExpression, getClassInfo, getClassInfoFromExpression,
    isIntrinsicMixinLayer, createMixinApplicationLayerInfo,
  };
}

module.exports = createMixins;
