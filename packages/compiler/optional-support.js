"use strict";

const PRIVATE_FIELD_MESSAGE = "private field optional chain is not supported in v1.";
const DELETE_MESSAGE = "delete optional chain is not supported in v1.";
const TAGGED_TEMPLATE_MESSAGE = "tagged template optional chain is not supported in v1.";
const NEW_MESSAGE = "new optional chain is not supported in v1.";
const ASSIGNMENT_TARGET_MESSAGE = "assignment target optional chain is not supported in v1.";
const CALL_CONTINUATION_MESSAGE = "optional chain call continuation is not supported in v1.";
const SUPER_MESSAGE = "super optional chain is not supported in v1.";
const PARENTHESIZED_CONTINUATION_MESSAGE = "parenthesized optional chain continuation is not supported in v1.";

function createOptionalChainSupport(ts) {
  function isTypeOnlyTransparentWrapper(node) {
    return ts.isAsExpression(node)
      || ts.isTypeAssertionExpression(node)
      || ts.isNonNullExpression(node)
      || ts.isSatisfiesExpression(node)
      || ts.isPartiallyEmittedExpression(node);
  }

  function isAnyTransparentWrapper(node) {
    return ts.isParenthesizedExpression(node) || isTypeOnlyTransparentWrapper(node);
  }

  function stripTypeOnlyTransparentWrappers(node) {
    let current = node;
    while (isTypeOnlyTransparentWrapper(current)) {
      current = current.expression;
    }
    return current;
  }

  function isChainLikeExpression(node) {
    return ts.isPropertyAccessExpression(node)
      || ts.isElementAccessExpression(node)
      || ts.isCallExpression(node);
  }

  function unwrapContinuation(node, includeParentheses) {
    let current = node;
    let parent = node.parent;
    while (parent !== undefined && (includeParentheses ? isAnyTransparentWrapper(parent) : isTypeOnlyTransparentWrapper(parent))) {
      current = parent;
      parent = parent.parent;
    }
    return { current, parent };
  }

  function parseChain(node) {
    const ops = [];
    let current = node;
    let containsPrivateField = false;

    while (true) {
      const unwrapped = stripTypeOnlyTransparentWrappers(current);
      if (ts.isCallExpression(unwrapped)) {
        ops.unshift({
          kind: "call",
          optional: unwrapped.questionDotToken !== undefined,
          questionDotToken: unwrapped.questionDotToken,
          arguments: unwrapped.arguments.slice(),
          typeArguments: unwrapped.typeArguments,
        });
        current = unwrapped.expression;
        continue;
      }
      if (ts.isPropertyAccessExpression(unwrapped)) {
        containsPrivateField = containsPrivateField || ts.isPrivateIdentifier(unwrapped.name);
        ops.unshift({
          kind: "prop",
          optional: unwrapped.questionDotToken !== undefined,
          questionDotToken: unwrapped.questionDotToken,
          name: unwrapped.name.text,
          originalNode: unwrapped,
        });
        current = unwrapped.expression;
        continue;
      }
      if (ts.isElementAccessExpression(unwrapped)) {
        ops.unshift({
          kind: "elem",
          optional: unwrapped.questionDotToken !== undefined,
          questionDotToken: unwrapped.questionDotToken,
          argumentExpression: unwrapped.argumentExpression,
          originalNode: unwrapped,
        });
        current = unwrapped.expression;
        continue;
      }
      break;
    }

    return { root: current, ops, containsPrivateField };
  }

  function findFirstOptionalToken(parsed) {
    for (const op of parsed.ops) {
      if (op.optional) {
        return op.questionDotToken;
      }
    }
    return undefined;
  }

  function hasParenthesizedContinuation(node) {
    const unwrapped = unwrapContinuation(node, true);
    if (unwrapped.parent === undefined || !isChainLikeExpression(unwrapped.parent)) {
      return false;
    }
    if (unwrapped.parent.expression !== unwrapped.current) {
      return false;
    }

    let current = node;
    let parent = node.parent;
    while (parent !== undefined && parent !== unwrapped.parent) {
      if (ts.isParenthesizedExpression(parent)) {
        return true;
      }
      current = parent;
      parent = parent.parent;
    }
    return false;
  }

  function getUnsupportedMessage(node, parsed) {
    if (parsed.containsPrivateField) {
      return PRIVATE_FIELD_MESSAGE;
    }
    if (hasParenthesizedContinuation(node)) {
      return PARENTHESIZED_CONTINUATION_MESSAGE;
    }
    if (ts.isAssignmentTarget(node)) {
      return ASSIGNMENT_TARGET_MESSAGE;
    }

    const topUsage = unwrapContinuation(node, true);
    const parent = topUsage.parent;
    if (parent !== undefined) {
      if (ts.isDeleteExpression(parent) && parent.expression === topUsage.current) {
        return DELETE_MESSAGE;
      }
      if (ts.isTaggedTemplateExpression(parent) && parent.tag === topUsage.current) {
        return TAGGED_TEMPLATE_MESSAGE;
      }
      if (ts.isNewExpression(parent) && parent.expression === topUsage.current) {
        return NEW_MESSAGE;
      }
    }

    let hasOptionalBefore = false;
    for (let index = 0; index < parsed.ops.length - 1; index++) {
      const op = parsed.ops[index];
      if (op.kind === "call" && (op.optional || hasOptionalBefore)) {
        return CALL_CONTINUATION_MESSAGE;
      }
      hasOptionalBefore = hasOptionalBefore || op.optional;
    }

    const root = stripTypeOnlyTransparentWrappers(parsed.root);
    if (ts.isNewExpression(root) && root.arguments === undefined) {
      return NEW_MESSAGE;
    }
    if (root.kind === ts.SyntaxKind.SuperKeyword) {
      return SUPER_MESSAGE;
    }
    return undefined;
  }

  function analyzeTopChain(sourceFile, node) {
    if (!isChainLikeExpression(node)) {
      return undefined;
    }
    const parsed = parseChain(node);
    const questionDotToken = findFirstOptionalToken(parsed);
    if (questionDotToken === undefined) {
      return undefined;
    }

    const continuation = unwrapContinuation(node, false);
    if (continuation.parent !== undefined
      && isChainLikeExpression(continuation.parent)
      && continuation.parent.expression === continuation.current) {
      return undefined;
    }

    return {
      sourceFile,
      node,
      parsed,
      questionDotToken,
      unsupportedMessage: getUnsupportedMessage(node, parsed),
    };
  }

  function collectUnsupported(sourceFile) {
    const unsupported = [];
    function visit(node) {
      const analysis = analyzeTopChain(sourceFile, node);
      if (analysis !== undefined && analysis.unsupportedMessage !== undefined) {
        unsupported.push(analysis);
      }
      ts.forEachChild(node, visit);
    }
    visit(sourceFile);
    return unsupported;
  }

  return {
    analyzeTopChain,
    collectUnsupported,
  };
}

function collectUnsupportedOptionalChains(ts, sourceFile) {
  return createOptionalChainSupport(ts).collectUnsupported(sourceFile);
}

module.exports = {
  ASSIGNMENT_TARGET_MESSAGE,
  CALL_CONTINUATION_MESSAGE,
  DELETE_MESSAGE,
  NEW_MESSAGE,
  PARENTHESIZED_CONTINUATION_MESSAGE,
  PRIVATE_FIELD_MESSAGE,
  SUPER_MESSAGE,
  TAGGED_TEMPLATE_MESSAGE,
  collectUnsupportedOptionalChains,
  createOptionalChainSupport,
};
