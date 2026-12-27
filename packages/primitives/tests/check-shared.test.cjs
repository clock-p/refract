const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const {execFileSync, spawnSync} = require("node:child_process");
const portableImportCases = require("./portable-import-cases.cjs");
const {checkShared} = require("../check-shared.js");

test("check-shared runs isolated rbxtsc and rejects absent or unloadable full-mode layers", t => {
    const cwd=fs.mkdtempSync(path.join(os.tmpdir(),"clockp-gate-"));
    t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
    fs.mkdirSync(path.join(cwd,"src"));
    fs.symlinkSync(path.resolve(__dirname,"../node_modules"),path.join(cwd,"node_modules"),"junction");
    const project=path.join(cwd,"tsconfig.json");
    const opts={noLib:true,skipLibCheck:true,strict:true,target:"esnext",module:"commonjs",moduleResolution:"node",
        moduleDetection:"force",allowSyntheticDefaultImports:true,typeRoots:["node_modules/@rbxts"],types:["compiler-types","types"],rootDir:"src"};
    fs.writeFileSync(project,JSON.stringify({compilerOptions:opts,include:["src"]}));
    const main=path.join(cwd,"src/main.ts");
    fs.writeFileSync(main,"export const count=1");
    const result=checkShared({cwd,tsconfig:"tsconfig.json"});
    assert.equal(result.mode,"basic");assert.ok(result.enabled.includes("rbxtsc"));assert.ok(result.disabled.includes("no-promise-chain"));
    assert.deepEqual(fs.readdirSync(cwd).sort(),["node_modules","src","tsconfig.json"]);
    assert.throws(()=>checkShared({cwd,tsconfig:"tsconfig.json",mode:"full",containerTransform:"absent-container-rules"}),/container-rules/);
    assert.equal(checkShared({cwd,files:["src"],mode:"basic"}).files,1);
    // 宿主驱动参与类型解析，仅对显式选中的共享作者文件执行门禁。
    fs.writeFileSync(path.join(cwd,"src/driver.ts"), "export function load():Promise<number>{return Promise.resolve(1)}");
    for (const [code, message] of [
        ...portableImportCases.map(code => [code, /跨端源码禁止导入单端模块/]),
        ["export async function f(){}", /async.*#共享源码速查表/], ["export const v=await 1", /await/],
        ["for await(const v of []){}", /for await/], ["export type T=PromiseLike<number>", /PromiseLike/],
        ["export const make=Promise.resolve", /Promise/], ["export const waitFor=task.wait", /task/],
        ['import {load} from "./driver"; export const result=load()', /Promise/],
    ]) {
        fs.writeFileSync(main,code);
        assert.throws(() => checkShared({cwd,tsconfig:project,files:[main],mode:"basic"}),message,code);
    }
    fs.writeFileSync(path.join(cwd,"src/driver.ts"), "export function run(){task.wait();return 1}");
    fs.writeFileSync(main,'import {run} from "./driver";export const read=()=>run()');
    assert.equal(checkShared({cwd,tsconfig:project,files:[main],mode:"basic"}).files,1);
    fs.rmSync(path.join(cwd,"src/driver.ts"));
    fs.writeFileSync(main,"export function f(x:{step():void}){return x.step}");
    assert.throws(()=>checkShared({cwd,tsconfig:"tsconfig.json"}),/Cannot index a method/);
    fs.writeFileSync(main,"export const count=1");
    fs.writeFileSync(path.join(cwd,"bad.js"),'module.exports=()=>{throw Error("broken factory")}');
    fs.writeFileSync(project,JSON.stringify({compilerOptions:{...opts,plugins:[{transform:"./bad.js",type:"program"}]},include:["src"]}));
    const run=spawnSync(process.execPath,[require.resolve("../check-shared"),"--tsconfig",project,"--mode","basic"],{cwd,encoding:"utf8"});
    assert.notEqual(run.status,0);assert.match(run.stderr,/broken factory|transformer/i);
});

test("consumer gate checks cross-file Map.size before rbxtsc and lowers both public constructors", t => {
    const promise = require.resolve("@clock-p/primitives/no-promise-chain-transform");
    const cwd=fs.mkdtempSync(path.join(os.tmpdir(),"clockp-counted-"));
    t.after(()=>fs.rmSync(cwd,{recursive:true,force:true}));
    fs.mkdirSync(path.join(cwd,"src"));
    fs.symlinkSync(path.resolve(__dirname,"../node_modules"),path.join(cwd,"node_modules"),"junction");
    fs.writeFileSync(path.join(cwd,"package.json"),'{"name":"counted-consumer","private":true}');
    const src=path.join(cwd,"src");
    fs.copyFileSync(path.join(path.dirname(require.resolve("@clock-p/runtime/package.json")), "counted-runtime.ts"),path.join(src,"store.ts"));
    const container=require.resolve("@clock-p/compiler/containers");
    const plugins=[
        {transform:require.resolve("../transform.js"),type:"program"},
        {transform:container,type:"program",projectRoot:cwd,include:["src/**/*.ts"],countedRuntimeModule:"@store"},
    ];
    const config=path.join(cwd,"tsconfig.json");
    fs.writeFileSync(config,JSON.stringify({compilerOptions:{noLib:true,strict:true,skipLibCheck:true,target:"esnext",
        module:"commonjs",moduleResolution:"node",moduleDetection:"force",allowSyntheticDefaultImports:true,rootDir:"src",outDir:"out",
        baseUrl:".",paths:{"@store":["src/store"],"@factory":["src/factory"]},typeRoots:["node_modules/@rbxts"],types:["compiler-types","types"],plugins},
        include:["src"],rbxts:{luau:true}}));
    const main=path.join(src,"main.ts");
    fs.writeFileSync(path.join(src,"factory.ts"),"export function get(){return new Map<string,number>()}");
    fs.writeFileSync(main,'import {get} from "@factory";export const n=get().size();');
    const check=()=>checkShared({cwd,tsconfig:config,files:[main]});
    assert.throws(check,/main\.ts:1:\d+ 92002/);
    for (const code of portableImportCases) {
        fs.writeFileSync(main, code);
        assert.throws(check, /跨端源码禁止导入单端模块/, code);
    }
    const view = path.join(src, "projection/view.ts");
    fs.mkdirSync(path.dirname(view));
    const checkView = () => checkShared({cwd, tsconfig:config, files:[src], importsOnly:[view]});
    fs.writeFileSync(main, "export const ready=true");
    fs.writeFileSync(view, "export async function connect() {}");
    assert.equal(checkView().mode, "full");
    fs.appendFileSync(view, '\nexport type { Hidden } from "@clock-p/world-runtime/roblox"');
    assert.throws(checkView, /view\.ts:2:\d+ 跨端源码禁止导入单端模块 @clock-p\/world-runtime\/roblox/);
    fs.unlinkSync(view);
    const header='import {CountedMap as C,CountedSet as S} from "@clock-p/runtime/containers";';
    const valid=header+'function container(m:C<string,S<number>>){return m.size} export function nested(){'+
        'const n=new C<string,S<number>>();const alias:C<string,S<number>>=n.set("s",new S([1]));return container(alias)}'+
        'function size(m:C<string,number>){return m.size} export function sample(){const m=new C<string,number>();' +
        'const s=new S([1,1]);m.set("a",1);m.set("a",2);s.add(2);s.delete(1);return size(m)+s.size}';
    fs.writeFileSync(main,valid);
    assert.equal(check().mode,"full");
    const configs=path.join(cwd,"configs");
    fs.mkdirSync(configs);
    fs.symlinkSync(require.resolve("../transform.js"),path.join(configs,"primitives.js"));
    fs.symlinkSync(path.dirname(container),path.join(cwd,"containers"),"junction");
    fs.symlinkSync(promise,path.join(cwd,"promise.js"));
    const nested=JSON.parse(fs.readFileSync(config,"utf8"));
    Object.assign(nested.compilerOptions,{baseUrl:"..",rootDir:"../src",typeRoots:["../node_modules/@rbxts"],
        plugins:[{transform:"./primitives.js",type:"program"}]});
    nested.include=["../src"];
    fs.writeFileSync(path.join(configs,"tsconfig.json"),JSON.stringify(nested));
    const cli=execFileSync(process.execPath,[require.resolve("../check-shared"),"--cwd",cwd,
        "--tsconfig","configs/tsconfig.json","--mode","full","--compiler","./node_modules/roblox-ts/package.json",
        "--container-transform","./containers/containers.js","--container-plugin","containers/container-plugin.js",
        "--promise-transform","./promise.js","--counted-runtime-module","@store","src/main.ts"],{encoding:"utf8"});
    const nestedResult=JSON.parse(cli);
    assert.deepEqual(nestedResult.disabled,[]);
    assert.equal(nestedResult.files,1);
    assert.equal(fs.existsSync(path.join(cwd,"out")),false);
    execFileSync(process.execPath,[require.resolve("roblox-ts/out/CLI/cli.js"),"-p",config,"--type","package"],{cwd,stdio:"pipe"});
    const output=fs.readFileSync(path.join(cwd,"out/main.luau"),"utf8");
    assert.doesNotMatch(output,/@clock-p|runtime\/containers/);
    assert.match(output,/createCountedMap/);assert.match(output,/countedMapSizes/);assert.match(output,/countedSetSizes/);
    const store=fs.readFileSync(path.join(cwd,"out/store.luau"),"utf8");
    const run=['local script={Parent={}};local TS={};local _G={[script]=TS}','local function store()',store,'end',
        'local counted=store();TS.import=function() return counted end','local function main()',output,'end','local m=main(); assert(m.nested()==1); print(m.sample())'].join("\n");
    assert.equal(execFileSync("lune",["run","-"],{input:run,encoding:"utf8"}).trim(),"2");
    for (const [body,error] of [
        ['const m=new C<string,number>();m["set"]("x",1)',/indexed Counted/],
        ['declare const m:C<string,number>|undefined;m?.size',/optional Counted/],
        ['export const factory=C',/Counted constructor/],
        ['const m=new C<string,number|undefined>();m.set("x",undefined)',/TS2344/],
        ['const m=new C<string,number>();m.set("x",undefined)',/TS2345/],
        ['const m=new C<string,number>();const w:{set(k:string,v:number):unknown}=m;',/widen/],
        ['const m=new C<string,number>();const w:{size:number}=m;w.size',/widen/],
        ['declare const x:unknown;const m=x as C<string,number>;m.size',/unregistered/],
    ]) {
        fs.writeFileSync(main,header+body);
        assert.throws(check,error);
    }
});
