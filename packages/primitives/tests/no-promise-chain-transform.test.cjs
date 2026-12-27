"use strict";

const assert = require("node:assert");
const path = require("node:path");
const ts = require("typescript");
const createTransform = require("@clock-p/primitives/no-promise-chain-transform");

const compilerOptions = {
    strict: true,
    target: ts.ScriptTarget.ESNext,
    module: ts.ModuleKind.CommonJS,
    noEmitOnError: false,
};

function createProgramForSource(sourceText) {
    const fileName = path.resolve("fixture.ts");
    const host = ts.createCompilerHost(compilerOptions);
    const defaultGetSourceFile = host.getSourceFile.bind(host);
    const defaultFileExists = host.fileExists.bind(host);
    const defaultReadFile = host.readFile.bind(host);

    host.getSourceFile = (requestedFileName, languageVersion, onError, shouldCreateNewSourceFile) => {
        if (path.resolve(requestedFileName) === fileName) {
            return ts.createSourceFile(fileName, sourceText, languageVersion, true, ts.ScriptKind.TS);
        }
        return defaultGetSourceFile(requestedFileName, languageVersion, onError, shouldCreateNewSourceFile);
    };
    host.fileExists = (requestedFileName) => path.resolve(requestedFileName) === fileName || defaultFileExists(requestedFileName);
    host.readFile = (requestedFileName) => path.resolve(requestedFileName) === fileName ? sourceText : defaultReadFile(requestedFileName);
    host.writeFile = () => undefined;

    return ts.createProgram([fileName], compilerOptions, host);
}

function emitWithTransform(sourceText) {
    const program = createProgramForSource(sourceText);
    const transformer = createTransform(program, {}, { ts });
    program.emit(undefined, undefined, undefined, undefined, { before: [transformer] });
}

function assertFails(label, sourceText, expectedName) {
    assert.throws(
        () => emitWithTransform(sourceText),
        (error) => error instanceof Error && error.message.includes(expectedName),
        label,
    );
}

function assertPasses(label, sourceText) {
    assert.doesNotThrow(() => emitWithTransform(sourceText), label);
}

assertFails(
    "direct then call is banned",
    "declare const p: Promise<number>; p.then((value) => value);",
    "'then'",
);

assertFails(
    "element catch access is banned",
    "declare const p: Promise<number>; const c = p['catch'];",
    "'catch'",
);

assertFails(
    "then destructuring is banned",
    "declare const p: Promise<number>; const { then } = p;",
    "'then'",
);

assertFails(
    "dynamic promise property access is banned",
    "declare const p: Promise<number>; declare const key: string; const value = p[key];",
    "Dynamic Promise property access",
);

assertFails(
    "direct private runtime access is banned",
    "Promise.__runAsync(() => 1);",
    "'__runAsync'",
);

assertFails(
    "casted direct private runtime access is banned",
    "(Promise as unknown as PromiseConstructor).__awaitValue(Promise.resolve(1));",
    "'__awaitValue'",
);

assertFails(
    "PromiseLike argument leak is banned",
    "declare const p: Promise<number>; function sinkPromiseLike(value: PromiseLike<number>): void { void value; } sinkPromiseLike(p);",
    "PromiseLike/thenable",
);

assertFails(
    "casted PromiseLike argument leak is banned",
    "declare const p: Promise<number>; function sinkPromiseLike(value: PromiseLike<number>): void { void value; } sinkPromiseLike(p as PromiseLike<number>);",
    "PromiseLike/thenable",
);

assertFails(
    "platform PromiseRuntime import is banned outside runtime",
    "import { promiseObserve } from '@vendor/PromiseRuntime'; promiseObserve;",
    "PromiseRuntime",
);

assertPasses(
    "Promise.resolve adoption is allowed",
    "declare const p: Promise<number>; Promise.resolve(p);",
);

assertPasses(
    "Promise expect is allowed",
    "declare const p: Promise<number>; const value = p.expect(); void value;",
);

assertPasses(
    "non-promise cancel is allowed",
    "declare const task: { cancel(value: unknown): void }; task.cancel(undefined);",
);

process.stdout.write("no-promise-chain-transform ok\n");
