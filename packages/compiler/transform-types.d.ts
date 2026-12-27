import type * as ts from "typescript";

// 宿主传入的 TypeScript 实例还提供这些未出现在公开声明中的 API。
export type CompilerModule = typeof ts & {
  factory: ts.NodeFactory & { cloneNode<T extends ts.Node>(node: T): T };
  NodeFlags: typeof ts.NodeFlags & { Ambient: number; Var?: number };
  isIdentifierText(text: string, target: ts.ScriptTarget): boolean;
  isThis(node: ts.Node): boolean;
  isInstantiationExpression?(node: ts.Node): node is ts.ExpressionWithTypeArguments;
};

export interface CompilerExtras {
  ts?: typeof ts;
}

// TS 5.9 建立模板时保留的原始标记，转换器按原样传给宿主工厂。
declare module "typescript" {
  interface TemplateLiteralLikeNode {
    readonly templateFlags?: TokenFlags;
  }
  interface NodeFactory {
    createNoSubstitutionTemplateLiteral(text: string, rawText: string | undefined,
      templateFlags: TokenFlags | undefined): NoSubstitutionTemplateLiteral;
  }
}

export interface FlattenOptions {
  projectRoot?: string;
  include?: string[];
  exclude?: string[];
  target?: string;
}

export interface FlattenEmitState {
  context: ts.TransformationContext | undefined;
  needsFlattenAssertHelper: boolean;
}

export type FlattenVisitor = ts.Visitor;

export interface ClassInfo {
  node: ts.ClassDeclaration;
  decorated: boolean;
  baseExpression?: ts.Expression;
  baseRuntimeExpression?: ts.Expression;
  baseDeclaration?: ts.ClassDeclaration;
  baseInfo?: ClassInfo;
  mixinLayers: MixinLayer[];
  synthetic?: boolean;
  materializedInFactory?: boolean;
}

export interface MixinLayer {
  kind: "mixin";
  method: ts.MethodDeclaration;
  node: ts.ClassDeclaration;
  factoryExpression: ts.Expression;
  typeArguments?: ts.NodeArray<ts.TypeNode>;
  usesDefaultBase: boolean;
}

export interface MixinFactory {
  method: ts.MethodDeclaration;
  classNode: ts.ClassDeclaration;
  parameterName: string;
}

export interface BaseChain {
  baseInfo: ClassInfo;
  baseRuntimeExpression: ts.Expression;
  mixinLayers: MixinLayer[];
}

export interface ClassSurface {
  instanceMethodNames: Set<string>;
  staticNames: Set<string>;
}

export interface CtorFieldEntry {
  member: ts.PropertyDeclaration;
  ownerClassNode: ts.ClassDeclaration;
  ownerRuntimeExpression: ts.Expression;
  ownerHelperName?: string;
}

export type InlineVisitor = ts.Visitor;

// validateInlineDeclarationShape 已检查方法体和形参的形状。
export interface InlineMethod extends ts.MethodDeclaration {
  body: ts.Block;
  parameters: ts.NodeArray<ts.ParameterDeclaration & { name: ts.Identifier }>;
}

export interface InlineInfo {
  key: string;
  node: InlineMethod;
  classNode: ts.ClassDeclaration;
  classKey: string;
  className: string;
  methodName: string;
  sourceFile: ts.SourceFile;
  inlineOptions: { maxStatements: number };
  inlineCalls: InlineCall[];
  summary?: InlineSummary;
}

export interface InlineCall {
  callExpression: ts.CallExpression;
  calleeKey: string;
  context: "expression" | "statement";
}

export interface AmbientGlobal {
  name: string;
  symbol: ts.Symbol;
  originalNode: ts.Identifier;
  declarationFiles: string[];
}

export interface InlineSummary {
  classification: "expression" | "statement" | "invalid";
  hasThrow: boolean;
  inlineCalls: InlineCall[];
  parameterCount: number;
  baseCost: number;
  recursiveBaseCostLowerBound: number;
  maxStatements: number;
  runtimeDependencies: SourceDefinition[];
  ambientGlobalDependencies: AmbientGlobal[];
  invalidReason?: string;
  expressionShape: boolean;
  finalized: boolean;
}

export interface InlineFileState {
  sourceFile: ts.SourceFile;
  nextFreshName(base: string): string;
  ambientAliasBySymbol: Map<ts.Symbol, string>;
  ambientAliasStatements: ts.VariableStatement[];
  importManager: ReturnType<typeof import("./import-manager.js").createNamespaceImportManager>;
}

export interface Expansion {
  info: InlineInfo;
  state: InlineFileState;
  stack: string[];
  renameBySymbol: Map<ts.Symbol, string | ts.Expression>;
  renameByName: Map<string, string | ts.Expression>;
  ultimateUseSite: ts.Node;
}

export interface InlineHosts {
  visitNode: InlineVisitor;
  tryExpandStatementInline(statement: ts.Statement, state: InlineFileState, stack: string[],
    parentExpansion?: Expansion): ts.Statement[] | undefined;
  tryExpandIfConditionInline(statement: ts.IfStatement, state: InlineFileState, stack: string[],
    parentExpansion?: Expansion, resultTarget?: string, didReturnName?: string): ts.Statement | undefined;
}

export interface InlinePass {
  noteLoweredMath?(call: ts.CallExpression): void;
  noteExpansion?(info: InlineInfo, statements: ts.Statement[], state: InlineFileState): void;
  afterMethod?(method: ts.MethodDeclaration): ts.MethodDeclaration;
  finishSource?(statements: ts.Statement[], state: InlineFileState): ts.Statement[] | undefined;
}

export interface InlineExtras extends CompilerExtras {
  createPass?(options: {
    ts: CompilerModule;
    context: ts.TransformationContext;
    checker: ts.TypeChecker;
    getAmbientGlobalInfo(identifier: ts.Identifier): AmbientGlobal | undefined;
  }): InlinePass | undefined;
}

export interface InlineRun {
  context: ts.TransformationContext;
  factory: ts.NodeFactory;
  pass: InlinePass | undefined;
}

export interface SourceDefinition {
  filePath: string;
  pathFromModuleRoot: string[];
}

export interface ParameterFacts {
  reads: number;
  written: boolean;
  firstReadPrecedesEffects?: boolean;
}

export type StatementTarget = { prefixStatements?: ts.Statement[] } & (
  | { kind: "variable"; name: string; flags: ts.NodeFlags; modifiers?: readonly ts.ModifierLike[] }
  | { kind: "return" | "void" }
  | { kind: "assign"; name?: string; expression?: ts.Expression;
      compoundOperator?: ts.BinaryOperator; previousValueName?: string }
);
