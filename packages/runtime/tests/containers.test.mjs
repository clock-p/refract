import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import ts from "typescript";
import { CountedMap, CountedSet } from "@clock-p/runtime/containers";

test("counted constructors preserve native identity and counts", () => {
    assert.equal(CountedMap, Map);
    assert.equal(CountedSet, Set);
    const m = new CountedMap([["x", 1], ["x", 2]]);
    assert.equal(m.size, 1);
    assert.deepEqual([...m], [["x", 2]]);
    assert.equal(new CountedSet([1, 1, 2]).size, 2);
});

test("public declarations accept iteration, fluent methods and numeric sizes, and exclude nil and native widening", t => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "counted-types-"));
    t.after(() => rmSync(dir, {recursive:true, force:true}));
    const name = path.join(dir, "sample.ts");
    writeFileSync(name, [
        'import {CountedMap as C, CountedSet} from "@clock-p/runtime/containers";',
        'const m = new C([["x",1]] as const); const s = new CountedSet([1,2]);',
        'for (const [k,v] of m) { m.set(k,v); } for (const v of s) { s.add(v); }',
        'const total:number=m.size+s.size; m.forEach((v,k,self)=>self.set(k,v));',
        '// @ts-expect-error nil cannot be stored', 'new C<string,undefined>();',
        '// @ts-expect-error nil cannot be a key', 'new CountedSet<null>();',
        '// @ts-expect-error numeric size is read-only', 'm.size=2;',
        '// @ts-expect-error counted values cannot widen to mutable native maps', 'const widened:Map<string,number>=m;',
    ].join("\n"));
    const p=ts.createProgram([name],{strict:true,target:ts.ScriptTarget.ESNext,noEmit:true,types:[],
        paths:{"@clock-p/runtime/containers":[fileURLToPath(new URL("../containers.d.ts",import.meta.url))]}});
    assert.deepEqual(ts.getPreEmitDiagnostics(p).map(d=>[d.code,d.messageText]),[]);
});
