"use strict";
// Run the compiler in a fresh process: its diagnostics and transformer state are module globals.
// The CLI also recursively copies non-TS assets from rootDir. A source gate only needs the compiler emit.
const {createRequire} = require("node:module");
const [, , compiler, config] = process.argv;
const rbxts = createRequire(compiler);
const ts = rbxts("typescript");
const {DEFAULT_PROJECT_OPTIONS} = rbxts("./out/Shared/constants");
const {createProjectData} = rbxts("./out/Project/functions/createProjectData");
const {createProjectProgram} = rbxts("./out/Project/functions/createProjectProgram");
const {createPathTranslator} = rbxts("./out/Project/functions/createPathTranslator");
const {compileFiles} = rbxts("./out/Project/functions/compileFiles");
const {getChangedSourceFiles} = rbxts("./out/Project/functions/getChangedSourceFiles");
const data = createProjectData(config, {...DEFAULT_PROJECT_OPTIONS,type:"package",luau:true});
try {
    const builder = createProjectProgram(data);
    const result = compileFiles(builder.getProgram(), data, createPathTranslator(builder, data), getChangedSourceFiles(builder));
    const report = ts.createDiagnosticReporter(ts.sys, false);
    for (const d of result.diagnostics) report(d);
    if (result.emitSkipped || result.diagnostics.some(d=>d.category === ts.DiagnosticCategory.Error)) process.exitCode=1;
} catch (error) {
    if (error.diagnostics) {
        const report = ts.createDiagnosticReporter(ts.sys, false);
        for (const d of error.diagnostics) report(d);
    } else console.error(error.message);
    process.exitCode=1;
}
