const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const ts = require("typescript");
const primitives = require("../vite.cjs");
const rewrite = require("../rewrite.cjs");
const transform = require("../transform.js");

const counted = 'import { CountedMap as C, CountedSet as S } from "@clock-p/runtime/containers"; ' +
    'const m=new C<string, number>(); const s=new S<number>(); type View={size:number}; ';
const asyncCases = [
    ["export async function f() {}", /async/],
    ["const f = async function () {}", /async/],
    ["class C { async f() {} }", /async/],
    ["const f = async () => 1", /async/],
    ["export const v = await 1", /await/],
    ["for await (const x of []) {}", /for await/],
    ['import("./driver")', /dynamic import/],
    ["export {Promise as Factory}", /Promise/], ["await using x = resource", /await using/],
    ['import type {Promise} from "./types"; const P=Promise', /Promise/],
    ["new Promise(() => {})", /Promise/],
    ...["resolve", "reject", "all", "is"].map(key => ["Promise." + key + "(1)", /Promise/]),
    ["const P = Promise", /Promise/], ["export const host = { Promise }", /Promise/],
    ["export type Ticket = Promise<string>", /Promise/], ["type P = typeof Promise", /Promise/],
    ["type V<T> = T extends PromiseLike<infer U> ? U : T", /PromiseLike/],
    ["declare const driver: PromiseConstructor", /PromiseConstructor/],
    ["type T = globalThis.Promise<number>", /Promise/],
    ["const {Promise: P} = globalThis", /Promise/],
    ...["spawn", "defer", "delay", "wait", "synchronize", "cancel"].map(key => ["task." + key + "()", /task/]),
    ["const {wait: later} = task", /task/], ['const dispatch = task["spawn"]', /task/],
    ["const c = coroutine; c.resume(thread)", /coroutine/], ["type C = typeof coroutine", /coroutine/],
    ...["wait", "delay", "spawn"].map(key => [key + "()", new RegExp(key)]),
];
const invalid = [
    "window.Date.now()", "window.setTimeout(()=>{},10)", "const {Date:D}=window;D.now()", 'self.fetch("/a")',
    "global.process", "_G.Date.now()", 'eval("1")', 'new Function("return 1")', 'Function("return 1")', "const F=Function",
    "function f(o:object){with(o){return a}}",
    ...["call", "bind", "apply"].map(key => "function run(fn:Function){return fn." + key + "(undefined)}"),
    'const k="size";const m=new Map<string,number>();m[k]',
    'declare const k:"size"|"get";const m=new Map<string,number>();m[k]',
    'const k="prototype";declare const o:{prototype:number};o[k]',
    'const k="call";const fn=(a:number)=>a;fn[k](undefined,1)',
    'const k="length";const a=[1];a[k]=0',
    'declare const k:number|"then";const p=Promise.resolve(1);p[k]',
    ...[
        "const f=():View=>m", "const arr:View[]=[m]", "const box:{m:View}={m}",
        "function f(x:View=m){return x.size}", "class Box{x:View=m}",
        "declare const cond:boolean;const x:View=cond?m:{size:0}",
        "const f=():View=>s", "const w:View=m", "declare function takes(v:View):void;takes(m)",
        "const arr:View[]=([m] satisfies View[])", "const f=(():View=>m) satisfies (()=>View)",
        "m.forEach((v,k,self:View)=>self.size)", 's["forEach"]((v,k,self:View)=>self.size)',
        "declare const x:unknown;const m2=x as C<string,number>", "declare const x:unknown;const s2=<S<number>>x",
        'const k="has";m[k]("x")',
    ].map(code => counted + code),
    "for(const k in {}){}", "tag: while(false)break tag", "debugger;", "const v=null",
    "class X{#hidden=1}", "const v=typeof 1", "const v=/x/g", "const v=1n", "var v=1",
    "class X{get value(){return 1}}", "class X{set value(v:number){}}", "class X{accessor s=1}",
    "1 == 2", "1 != 2", "const f=function named(){}", "const {...copy}=obj", "const [a,...rest]=arr",
    "({a,...others}=obj)", "([a,...rest]=arr)", "f(...xs,1)", "new C(...xs,...ys)", "+value",
    "async function f(){for await(const v of vs){}}", "async function* f(){}",
    "enum X{A} enum X{B=1}", "namespace N{} namespace N{}", "class X{m(){}static m(){}}",
    "const v={prototype:1}; v.prototype", "// @ts-ignore\nf()", "// @ts-expect-error\nf()", "// @ts-nocheck\nf()",
    "const v:any=1", "function f(){return arguments}", "globalThis", "x instanceof Map",
    ...("Date RegExp BigInt Symbol Proxy Reflect WeakRef FinalizationRegistry setTimeout clearTimeout setInterval " +
       "clearInterval queueMicrotask fetch URL URLSearchParams Intl document navigator location localStorage sessionStorage " +
       "requestAnimationFrame cancelAnimationFrame HTMLElement Element EventTarget WebSocket Worker crypto structuredClone atob btoa process")
       .split(" ").map(n=>"const target="+n),
    "const a=[1]; a.size()", "function f(a:readonly number[]){a.size()}", "const s='x'; s.size",
    "function f(s:string){s.size()}", "let a=[1];a.length++", 'new Map()["size"]', "new Set().size()",
    "function f(m:ReadonlyMap<string,number>){m.size}", "function f(s:ReadonlySet<number>){s.size()}",
    'new Map<string,number>().set("x",1).size', 'new Set<number>().add(0).size',
    'const xs=[1]; xs.map(x=>x).size()', 'const P=Promise; P.__observe()',
    "async function f(){}; f().then(()=>1)", "Promise.resolve(1).catch(f)", "Promise.race([])", "Promise.__observe()",
    "function f(p:Promise<string>,k:string){p[k]}", "const {then:next}=Promise.resolve(2)",
    "function f(p:PromiseLike<number>){};f(Promise.resolve(1))",
    "function f(){};f.call(x)", "const fn=()=>1;fn.bind(x)", "function run(f:(x:number)=>number){f.apply(x,args)}",
    "class X{#x=1; f(o:X|undefined){return o?.#x}}","delete x?.a","x?.a\u0060label\u0060","new x?.a()",
    "x?.a=1","x?.()()","class C extends B{f(){return super?.x}}","(x?.a).b", "x?.a().b",
];
const valid = `export {};
type Callable=Function; declare const typed:Function;
function locals(window:{Date:number},self:{fetch():void},global:{process:number},_G:{Date:number},Function:()=>number){
    self.fetch();return window.Date+global.process+_G.Date+Function()
}
const names={window:1,self:2,global:3,_G:4,eval:5,Function:6};names.window;
function business(obj:{call(n:number):number;bind(n:number):number}){const k="call";return obj[k](2)+obj.bind(3)}
type Key="get"|"has";declare const key:Key;new Map<string,number>()[key];
type T=typeof local; const local=1;
class C {static key=1; key=2} const check=new C() instanceof C;
function f(Date:number, fetch:()=>void){fetch();return Date}
const box={size:1,then(){},call(){},bind(){},apply(){},Date:1};box.then();box.call();box.bind();box.apply();box.size;
const symbol=Symbol.iterator; const a=[1];const l=a.length; const s="str".length;
const m=new Map<string,number>();const set=new Set<number>();m.set("x",1);set.add(1);
declare const opt:{v:number}|undefined;const v=opt?.v; delete box["size"];
function ok(){throw new Error(String(v))}
function shadows<PromiseLike>(Promise:{resolve(v:number):number},task:{wait():void},value:PromiseLike){
    task.wait();return {Promise,value,async:Promise.resolve(1)}
}
const fields={Promise:1, PromiseLike:2, task:3, coroutine:4, async(){}, await(){}};
fields.async();fields.await();
const spread={...box};`;
test("Vite classifies author syntax, host bindings, containers, promises and optional chains before lowering", async t => {
    const dir=fs.mkdtempSync(path.join(os.tmpdir(),"clockp-compat-vite-"));
    t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
    const {build}=await import("vite");
    const file=path.join(dir,"entry.ts");
    fs.symlinkSync(path.resolve(__dirname,"../node_modules"),path.join(dir,"node_modules"),"junction");
    async function bundle(code, options={}) {
        fs.writeFileSync(file,code);
        return build({root:dir,configFile:false,logLevel:"silent",plugins:primitives({shared:()=>true,...options}),
            build:{write:false,lib:{entry:file,formats:["es"]}}});
    }
    for (const code of require("./portable-import-cases.cjs")) {
        await assert.rejects(bundle(code), /跨端源码禁止导入单端模块.*src\/roblox\/、web\/ 或 server\//, code);
    }
    const handshake = "export async function connect() {}";
    await assert.rejects(bundle(handshake), /async.*#共享源码速查表/);
    await bundle(handshake, {importsOnly:()=>true});
    await assert.rejects(bundle(handshake + '\nexport type { Hidden } from "@clock-p/world-runtime/roblox"', {importsOnly:()=>true}),
        /跨端源码禁止导入单端模块 @clock-p\/world-runtime\/roblox/);
    await bundle('import type { Unit } from "@clock-p/roblox-world-runtime"; export const ok=1', {shared:()=>false});
    for (const code of invalid) await assert.rejects(bundle(code), /roblox-compat|禁止宿主 API 或类型 Promise/, code);
    for (const [code, diagnostic] of asyncCases) await assert.rejects(bundle(code), diagnostic, code);
    await bundle("export async function host(){await Promise.resolve(1); task.wait()}", {shared:()=>false});
    await bundle(valid);
    await bundle(counted + `
        type M=C<string,number>; const f=():M=>m; const arr:M[]=[m]; const box:{m:M}={m};
        function defaults(x:M=m){return x.size} class Box{x:M=m}
        declare const cond:boolean;const chosen:M=cond?m:m;const same=m satisfies View;
        m.forEach((v,k,self:M)=>self.size);s.forEach((v,k,self)=>self.size);
        const list=[m] satisfies View[]; const checkedBox={m} satisfies {m:View};
        const make=(()=>{return m}) satisfies (()=>View);
        const asserted=m as M; export const count=same.size+list[0].size+checkedBox.m.size+make().size;
    `);
    await bundle("export const epoch=Date.now()", {shared:()=>false});
    await bundle("export const epoch=Date.now()", {robloxCompat:false});
});

test("rewrite and program use the same Web author filter and native Roblox policy", () => {
    const src="export const x=Date.now()";
    assert.throws(()=>rewrite(src,"/shared.ts","web",{shared:()=>true}),/roblox-compat/);
    assert.equal(rewrite(src,"/shared.ts","roblox",{shared:()=>true}),undefined);
    const f=ts.createSourceFile("/shared.ts",src,99,true);
    const opts={noLib:true};const host=ts.createCompilerHost(opts);host.getSourceFile=id=>id===f.fileName?f:undefined;
    const p=ts.createProgram([f.fileName],opts,host);
    assert.throws(()=>ts.transform(f,[transform(p,{target:"web",shared:()=>true},{ts})]),/roblox-compat/);
});

test("纯 Roblox 源码同步允许单端包与历史别名", {timeout: 3000}, () => {
    const source = 'import { Unit } from "@clock-p/roblox-world-runtime"; '
        + 'import { move } from "@roblox-motion/PlanarMotion"; export { Unit, move };';
    assert.equal(rewrite(source, "/roblox-world-runtime/src/example.ts", "roblox", {shared:()=>true}), undefined);
});

test("共享异步禁令覆盖两端源码同步，按作用域保留宿主适配文件和本地绑定", () => {
    for (const target of ["web", "roblox"]) {
        for (const [source, diagnostic] of asyncCases) {
            assert.throws(() => rewrite(source, "/shared.ts", target, {shared:()=>true}), diagnostic, source);
            assert.doesNotThrow(() => rewrite(source, "/driver.ts", target, {shared:()=>false}), source);
        }
        assert.doesNotThrow(() => rewrite(valid, "/shared.ts", target, {shared:()=>true}));
    }
});
