#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createRequire } = require("node:module");
const { spawnSync } = require("node:child_process");
const { checkNativeAccess, checkRobloxCompat } = require("@clock-p/platform-math/transform");

const { checkPortableImports, sharedRulesHint } = require("./portable-imports.cjs");

function checkShared(options = {}) {
    const cwd = path.resolve(options.cwd ?? process.cwd());
    const config = options.tsconfig && path.resolve(cwd, options.tsconfig);
    const root = config ? path.dirname(config) : cwd;
    const consumer = createRequire(path.join(root, "package.json"));
    const resolve = consumer.resolve;
    const caller = createRequire(path.join(cwd, "package.json"));
    function resolveOption(spec) {
        const localPath = path.resolve(cwd, spec);
        return caller.resolve(fs.existsSync(localPath) ? localPath : spec);
    }
    const compiler = options.compiler ? resolveOption(options.compiler) : resolve("roblox-ts/package.json");
    const rbxts = createRequire(compiler);
    rbxts.resolve("./out/Project/functions/compileFiles");
    const ts = rbxts("typescript");
    const format = d => {
        const pos = d.file && d.start !== undefined && d.file.getLineAndCharacterOfPosition(d.start);
        return (pos ? d.file.fileName + ":" + (pos.line + 1) + ":" + (pos.character + 1) + " " : "") +
            d.code + " " + ts.flattenDiagnosticMessageText(d.messageText, "\n");
    };
    const parsed = config && ts.getParsedCommandLineOfConfigFile(config, {}, {
        ...ts.sys, onUnRecoverableConfigFileDiagnostic(d) { throw Error(format(d)); },
    });
    if (parsed?.errors.length) throw Error(parsed.errors.map(format).join("\n"));
    const fileInputs = options.files?.flatMap(input => {
        const p = path.resolve(cwd, input);
        return fs.statSync(p).isDirectory() ? ts.sys.readDirectory(p, [".ts", ".tsx", ".js", ".jsx", ".mts", ".cts", ".mjs", ".cjs"],
            ["**/node_modules/**", "**/out/**", "**/.ts-out/**"]) : [p];
    });
    const authors = [...new Set(fileInputs ?? parsed?.fileNames ?? [])].filter(f => !f.split(path.sep).includes("node_modules"));
    const importsOnly = new Set((options.importsOnly ?? []).map(file => path.resolve(cwd, file)));
    for (const file of importsOnly) {
        if (!authors.includes(file)) throw Error("--imports-only requires a selected author file: " + file);
    }
    if (!authors.length) throw Error("check-shared requires author files, a directory or a tsconfig");
    const plugins = (config ? rbxts("./out/Project/transformers/getPluginConfigs").getPluginConfigs(config) : [])
        .map(p => ({ ...p, transform: resolve(p.transform) }));
    const mode = options.mode ?? (plugins.length || options.containerTransform || options.promiseTransform ? "full" : "basic");
    if (mode !== "basic" && mode !== "full") throw Error("invalid check-shared mode " + mode);
    const primitives = require.resolve("./transform.js");
    if (!plugins.some(p => p.transform === primitives)) plugins.unshift({transform: primitives, type: "program"});
    const enabled = ["portable-imports", "native-access", "roblox-compat", "primitives", "rbxtsc"];
    const containerPattern = /\/compiler\/containers\.js$/;
    const promisePattern = /\/no-promise-chain-transform\.(?:c?js)$/;
    function layer(provided, pattern, fallback, name) {
        const existing = plugins.find(p => pattern.test(p.transform.replaceAll("\\", "/")));
        let file = provided ? resolveOption(provided) : existing?.transform;
        if (!file && mode === "full") {
            file = resolve(fallback);
        }
        if (!file) return;
        if (!plugins.some(p => p.transform === file)) plugins.push({transform:file, type:"program", projectRoot:cwd,
            ...(name === "container-rules" ? { include:["**/*"], countedRuntimeModule: options.countedRuntimeModule } : {})});
        enabled.push(name);
        return createRequire(file);
    }
    const containers = layer(options.containerTransform, containerPattern, "@clock-p/compiler/containers", "container-rules");
    const container = containers?.(options.containerPlugin ? resolveOption(options.containerPlugin) : "@clock-p/compiler/container-plugin");
    layer(options.promiseTransform, promisePattern, require.resolve("./no-promise-chain-transform.js"), "no-promise-chain");
    // Resolve relative consumer plugins and their factories before rbxtsc can downgrade a load error.
    for (const p of plugins) {
        const mod = require(p.transform);
        if (typeof (p.import ? mod[p.import] : mod.default ?? mod) !== "function")
            throw Error("invalid transformer factory " + p.transform);
    }

    const typesRoot = parsed?.options.typeRoots ?? [path.dirname(path.dirname(resolve("@rbxts/compiler-types/package.json")))];
    const compilerOptions = parsed?.options ?? {noLib:true, strict:true, skipLibCheck:true, target:ts.ScriptTarget.ESNext,
        module:ts.ModuleKind.CommonJS, moduleResolution:ts.ModuleResolutionKind.Node10, moduleDetection:ts.ModuleDetectionKind.Force,
        allowJs:authors.some(f => /\.[cm]?jsx?$/.test(f)),
        allowSyntheticDefaultImports:true, types:["compiler-types", "types"], rootDir:root};
    const roots = [...new Set([...authors, ...(parsed?.fileNames.filter(f => /\.d\.[cm]?ts$/.test(f)) ?? [])])];
    const program = ts.createProgram(roots, { ...compilerOptions, typeRoots:typesRoot });
    const checker = program.getTypeChecker();
    const fail = (f,n,message) => {
        const pos = f.getLineAndCharacterOfPosition(n.getStart(f));
        throw Error(f.fileName + ":" + (pos.line+1) + ":" + (pos.character+1) + " " + message + sharedRulesHint);
    };
    for (const name of authors) {
        const f = program.getSourceFile(name);
        if (!f) throw Error("missing author source " + name);
        if (program.isSourceFileFromExternalLibrary(f)) continue;
        checkPortableImports(ts, f);
        const diag = container?.collectContainerDiagnostics(ts, f, checker).diagnostics;
        if (diag?.length) throw Error(diag.map(format).join("\n") + sharedRulesHint);
        if (!importsOnly.has(name)) {
            checkRobloxCompat(ts, checker, f, fail);
            checkNativeAccess(ts, checker, f, fail);
        }
    }

    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "clockp-check-shared-"));
    try {
        const tempConfig = path.join(temp,"tsconfig.json");
        const isolated = { ...compilerOptions, typeRoots:typesRoot, plugins, noEmit:false, emitDeclarationOnly:false,
            declaration:false, declarationMap:false, composite:false, incremental:false, outDir:path.join(temp,"out") };
        delete isolated.tsBuildInfoFile;
        delete isolated.declarationDir;
        delete isolated.configFile;
        delete isolated.configFilePath;
        if (isolated.paths && !isolated.baseUrl) isolated.baseUrl = isolated.pathsBasePath ?? root;
        const json = ts.convertToTSConfig({options:isolated, fileNames:roots}, tempConfig, ts.sys);
        json.compilerOptions.plugins = plugins;
        // rbxtsc validates this lexical path against its package root (realpath equivalence is insufficient).
        const modules = consumer.resolve.paths("@rbxts/compiler-types").find(p => fs.existsSync(path.join(p,"@rbxts")));
        if (!modules) throw Error("missing consumer @rbxts type roots");
        const localTypes = fs.realpathSync(path.join(modules, "@rbxts"));
        const alias = "node_modules/@rbxts";
        json.compilerOptions.typeRoots = typesRoot.map(p => fs.existsSync(p) && fs.realpathSync(p) === localTypes ? alias : p);
        if (!json.compilerOptions.typeRoots.includes(alias)) json.compilerOptions.typeRoots.push(alias);
        // Scoped runtime imports must resolve under the same lexical node_modules as rbxtsc's project.
        for (const targets of Object.values(json.compilerOptions.paths ?? {})) {
            for (let i = 0; i < targets.length; i++) {
                const absolute = path.resolve(isolated.baseUrl ?? root, targets[i]);
                const relative = path.relative(modules, absolute);
                if (!relative.startsWith(".." + path.sep) && !path.isAbsolute(relative)) {
                    targets[i] = path.join(temp, "node_modules", relative);
                }
            }
        }
        json.files = roots;
        json.rbxts = { luau:true };
        fs.writeFileSync(tempConfig, JSON.stringify(json));
        fs.writeFileSync(path.join(temp,"package.json"), '{"name":"@clock-p/check-shared-project","private":true}');
        // rbxtsc maps installed packages against the consumer's node_modules directory.
        fs.symlinkSync(modules,path.join(temp,"node_modules"),"junction");
        const run = spawnSync(process.execPath, [require.resolve("./emit-shared.cjs"), compiler, tempConfig], {
            cwd, encoding:"utf8", maxBuffer:32*1024*1024,
        });
        if (run.error) throw run.error;
        const output = (run.stdout + run.stderr).replace(/\x1b\[[0-9;]*m/g,"");
        if (run.status !== 0 || /transformer[^\n]*not found/i.test(output)) throw Error(output ? output + "\n" + sharedRulesHint : "rbxtsc failed");
        return { mode, files:authors.length, enabled, disabled:["container-rules", "no-promise-chain"].filter(name => !enabled.includes(name)) };
    } finally { fs.rmSync(temp, {recursive:true, force:true}); }
}

module.exports = { checkShared };
if (require.main === module) {
    try {
        const options = {files:[]};
        const flags = {"--tsconfig":"tsconfig","--mode":"mode","--cwd":"cwd","--compiler":"compiler","--container-transform":"containerTransform",
            "--container-plugin":"containerPlugin","--promise-transform":"promiseTransform","--counted-runtime-module":"countedRuntimeModule"};
        const argv = process.argv.slice(2);
        for (let i=0; i<argv.length; i++) {
            const flag = argv[i];
            if (flag === "--imports-only") {
                if (!argv[i+1] || argv[i+1].startsWith("--")) throw Error("missing value for " + flag);
                (options.importsOnly ??= []).push(argv[++i]);
            } else if (Object.hasOwn(flags,flag)) {
                if (!argv[i+1] || argv[i+1].startsWith("--")) throw Error("missing value for " + flag);
                options[flags[flag]] = argv[++i];
            } else if (flag.startsWith("--")) throw Error("unknown option " + flag);
            else options.files.push(flag);
        }
        if (!options.files.length) delete options.files;
        console.log(JSON.stringify(checkShared(options)));
    } catch (e) { console.error(e.message); process.exitCode=1; }
}
