import textmate from "vscode-textmate";

const { Registry, parseRawGrammar } = textmate;

import oniguruma from "vscode-oniguruma";

const { loadWASM, OnigScanner, OnigString } = oniguruma;

import rubyGrammar from "./ruby.tmLanguage.json" with { type: "json" };

const onigLib = (async () => {
    let wasm;

    if (typeof process !== "undefined" && process.versions?.node) {
        const { readFile } = await import("node:fs/promises");

        wasm = await readFile(
            new URL("./onig.wasm", import.meta.url)
        );
    } else {
        const response = await fetch(
            new URL("./onig.wasm", import.meta.url)
        );

        if (!response.ok) {
            throw new Error("Unable to load Oniguruma WASM");
        }

        wasm = await response.arrayBuffer();
    }

    await loadWASM(wasm);

    return {
        createOnigScanner(patterns) {
            return new OnigScanner(patterns);
        },

        createOnigString(value) {
            return new OnigString(value);
        }
    };
})();

const grammarScope = rubyGrammar.scopeName;

const registry = new Registry({
    onigLib,

    loadGrammar(scopeName) {
        if (scopeName !== grammarScope) {
            return null;
        }

        return parseRawGrammar(
            JSON.stringify(rubyGrammar),
            "ruby.tmLanguage.json"
        );
    }
});

const grammarPromise = registry.loadGrammar(grammarScope);

function escapeHTML(text) {
    return text
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#39;");
}

function classForScopes(scopes) {
    const mappings = [
        ["comment", "comment"],
        ["string", "string"],
        ["constant.numeric", "constant-numeric"],
        ["constant.language", "constant-language"],
        ["constant.character", "constant-character"],
        ["keyword", "keyword"],
        ["storage", "storage"],
        ["entity.name.function", "entity-name-function"],
        ["entity.name.type", "entity-name-type"],
        ["support.function", "support-function"],
        ["support.class", "support-type"],
        ["support.type", "support-type"],
        ["variable", "variable"],
        ["punctuation", "punctuation"],
        ["invalid", "invalid"]
    ];

    for (const [scope, className] of mappings) {
        if (
            scopes.some(
                item => item.startsWith(scope + ".") || item === scope
            )
        ) {
            return className;
        }
    }

    return "";
}

function renderToken(text, scopes, bracketDepth) {
    const className = classForScopes(scopes);
    const classAttribute = className
        ? ` class="${className}"`
        : "";

    let result = "";
    let ordinary = "";

    function flush() {
        if (!ordinary) {
            return;
        }

        result += `<span${classAttribute}>${escapeHTML(ordinary)}</span>`;
        ordinary = "";
    }

    for (const character of text) {
        if (
            "()[]{}".includes(character) &&
            !className?.includes("comment") &&
            !className?.includes("string")
        ) {
            flush();

            const bracketClass = `bracket-${bracketDepth.depth % 3}`;

            result += `<span class="${bracketClass}">${escapeHTML(character)}</span>`;

            if ("([{".includes(character)) {
                bracketDepth.depth++;
            } else {
                bracketDepth.depth = Math.max(
                    0,
                    bracketDepth.depth - 1
                );
            }
        } else {
            ordinary += character;
        }
    }

    flush();

    return result;
}

export async function highlight(source) {
    const grammar = await grammarPromise;

    const lines = source.split("\n");

    let ruleStack = null;

    const bracketDepth = { depth: 0 };
    const output = [];

    for (const line of lines) {
        const result = grammar.tokenizeLine(line, ruleStack);

        ruleStack = result.ruleStack;

        let rendered = "";

        for (let i = 0; i < result.tokens.length; i++) {
            const token = result.tokens[i];

            const end = i + 1 < result.tokens.length
                ? result.tokens[i + 1].startIndex
                : line.length;

            const text = line.slice(token.startIndex, end);

            rendered += renderToken(
                text,
                token.scopes,
                bracketDepth
            );
        }

        output.push(rendered);
    }

    return output.join("\n");
}