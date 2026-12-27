"use strict";

function createFreshAllocator(ts, sourceFile, prefix) {
    const used = new Set();

    function collect(node) {
        if (ts.isIdentifier(node)) {
            used.add(node.text);
        }
        ts.forEachChild(node, collect);
    }
    collect(sourceFile);

    let index = 0;
    return (baseName) => {
        let name = `${prefix}_${baseName}_${index}`;
        index += 1;
        while (used.has(name)) {
            name = `${prefix}_${baseName}_${index}`;
            index += 1;
        }
        used.add(name);
        return name;
    };
}

function createNamespaceImportManager(ts, factory, sourceFile, options = {}) {
    const prefix = options.prefix ?? "__bloxweb_import";
    const nextFreshName = options.nextFreshName ?? createFreshAllocator(ts, sourceFile, prefix);
    const existingNamespaceImports = new Map();
    const pending = new Map();

    for (const statement of sourceFile.statements) {
        if (
            !ts.isImportDeclaration(statement)
            || statement.importClause === undefined
            || statement.importClause.isTypeOnly
            || statement.importClause.namedBindings === undefined
            || !ts.isStringLiteral(statement.moduleSpecifier)
        ) {
            continue;
        }
        if (ts.isNamespaceImport(statement.importClause.namedBindings)) {
            existingNamespaceImports.set(statement.moduleSpecifier.text, statement.importClause.namedBindings.name.text);
        }
    }

    function reserveNamespaceImport(moduleSpecifier, baseName = "module") {
        const existingName = existingNamespaceImports.get(moduleSpecifier);
        if (existingName !== undefined) {
            return existingName;
        }
        const pendingImport = pending.get(moduleSpecifier);
        if (pendingImport !== undefined) {
            return pendingImport.localName;
        }

        const localName = nextFreshName(baseName);
        existingNamespaceImports.set(moduleSpecifier, localName);
        return localName;
    }

    function ensureNamespaceImport(moduleSpecifier, baseName = "module", anchorStatement = undefined) {
        const existingName = existingNamespaceImports.get(moduleSpecifier);
        if (existingName !== undefined) {
            return existingName;
        }
        const pendingImport = pending.get(moduleSpecifier);
        if (pendingImport !== undefined) {
            return pendingImport.localName;
        }

        const localName = nextFreshName(baseName);
        pending.set(moduleSpecifier, {
            anchorStatement,
            localName,
            moduleSpecifier,
        });
        existingNamespaceImports.set(moduleSpecifier, localName);
        return localName;
    }

    function ensureNamespaceImportForImport(importDeclaration, baseName = "module") {
        if (!ts.isStringLiteral(importDeclaration.moduleSpecifier)) {
            throw new Error("namespace import anchor must use a string literal module specifier.");
        }
        return ensureNamespaceImport(importDeclaration.moduleSpecifier.text, baseName, importDeclaration);
    }

    function createNamespaceImport(moduleSpecifier, localName) {
        return factory.createImportDeclaration(
            undefined,
            factory.createImportClause(
                false,
                undefined,
                factory.createNamespaceImport(factory.createIdentifier(localName)),
            ),
            factory.createStringLiteral(moduleSpecifier),
        );
    }

    function inject(statements) {
        if (pending.size === 0) {
            return statements;
        }

        const pendingByAnchor = new Map();
        const unanchored = [];
        for (const pendingImport of pending.values()) {
            if (pendingImport.anchorStatement === undefined) {
                unanchored.push(pendingImport);
                continue;
            }
            let imports = pendingByAnchor.get(pendingImport.anchorStatement);
            if (imports === undefined) {
                imports = [];
                pendingByAnchor.set(pendingImport.anchorStatement, imports);
            }
            imports.push(pendingImport);
        }

        const injected = [];
        let lastImportIndex = -1;
        for (const statement of statements) {
            injected.push(statement);
            if (ts.isImportDeclaration(statement)) {
                lastImportIndex = injected.length - 1;
            }
            const anchoredImports = pendingByAnchor.get(statement);
            if (anchoredImports !== undefined) {
                for (const pendingImport of anchoredImports) {
                    injected.push(createNamespaceImport(pendingImport.moduleSpecifier, pendingImport.localName));
                    lastImportIndex = injected.length - 1;
                }
            }
        }

        if (unanchored.length === 0) {
            return injected;
        }

        const unanchoredImports = unanchored.map((pendingImport) =>
            createNamespaceImport(pendingImport.moduleSpecifier, pendingImport.localName),
        );
        if (lastImportIndex < 0) {
            return [...unanchoredImports, ...injected];
        }
        return [
            ...injected.slice(0, lastImportIndex + 1),
            ...unanchoredImports,
            ...injected.slice(lastImportIndex + 1),
        ];
    }

    return {
        createNamespaceImport,
        ensureNamespaceImport,
        ensureNamespaceImportForImport,
        getNamespaceImportName: (moduleSpecifier) => existingNamespaceImports.get(moduleSpecifier),
        hasPendingImports: () => pending.size > 0,
        inject,
        reserveNamespaceImport,
    };
}

module.exports = {
    createFreshAllocator,
    createNamespaceImportManager,
};
