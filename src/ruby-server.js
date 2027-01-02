import { RubyVM } from "@ruby/wasm-wasi";
import { WASIShim } from "@bytecodealliance/preview1-shim";

import { mountVFS } from "./vfs.js";
import { highlight } from "./ruby-highlighter.js";

async function loadRubyModule() {
    // Node.js: load the WASM binary from node_modules.
    if (
        typeof process !== "undefined" &&
        process.versions?.node
    ) {
        const { createRequire } = await import("node:module");
        const { readFile } = await import("node:fs/promises");

        const require = createRequire(import.meta.url);

        const binary = await readFile(
            require.resolve(
                "@ruby/4.0-wasm-wasi/dist/ruby.wasm"
            )
        );

        return WebAssembly.compile(binary);
    }

    // Browser: let Vite resolve the WASM asset URL.
    const { default: wasmUrl } = await import(
        "@ruby/4.0-wasm-wasi/dist/ruby.wasm?url"
    );

    const response = await fetch(wasmUrl);

    if (!response.ok) {
        throw new Error(
            `Unable to load Ruby WASM: ${response.status}`
        );
    }

    return WebAssembly.compile(
        await response.arrayBuffer()
    );
}

function decode(chunks) {
    const length = chunks.reduce(
        (total, chunk) => total + chunk.length,
        0
    );

    const bytes = new Uint8Array(length);
    let offset = 0;

    for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
    }

    return new TextDecoder().decode(bytes);
}

function makeDiagnostic(error) {
    let sourceFile = error.source_file ?? null;

    if (
        sourceFile === "=stdin" ||
        sourceFile?.startsWith("(eval")
    ) {
        sourceFile = null;
    } else if (sourceFile) {
        sourceFile = sourceFile.replace(/^\.\//, "");
    }

    const line = Number(error.line) || 1;

    return {
        errorCode: error.error_class
            ? error.error_class.toUpperCase()
            : "RUBY_ERROR",

        message: convertRubyQuotes(error.message),
        explanation: "",

        sourceFile,

        startLine: line,
        startPosition: 1,
        endLine: line,
        endPosition: 1
    };
}

export async function initialize(filepath, vfs) {
    // Klee requests syntax-only initialization with a null VFS.
    if (vfs === null) {
        const unavailable = () => {
            throw new Error(
                "Ruby execution is unavailable without a VFS."
            );
        };

        return {
            errorReport: [],

            initializationResult: {
                result: "",
                errorReport: []
            },

            do: unavailable,
            say: unavailable,

            highlight
        };
    }

    if (vfs === undefined) {
        throw new Error("initialize requires a VFS argument.");
    }

    const stdout = [];
    const stderr = [];

    function takeOutput() {
        const output = decode(stdout);
        const errors = decode(stderr);

        stdout.length = 0;
        stderr.length = 0;

        return output + errors;
    }

    try {
        const { filesystem } = mountVFS(vfs);

        const wasi = new WASIShim({
            filesystem,

            stdout(bytes) {
                stdout.push(bytes.slice());
            },

            stderr(bytes) {
                stderr.push(bytes.slice());
            }
        });

        const module = await loadRubyModule();

        const wasip1 = {
            wasiImport: wasi.getImportObject().wasi_snapshot_preview1,

            initialize(instance) {
                wasi.initialize(instance);
            }
        };

        const { vm } = await RubyVM.instantiateModule({
            module,
            wasip1
        });

        vm.eval('require "js"');

        vm.eval('Dir.chdir("/klee")');

        // Establish the shared binding used by the document and REPL.
        vm.eval("$_klee_binding = TOPLEVEL_BINDING");

        function evaluate(source, filename, readFile = false) {
            const sourceExpression = readFile
                ? `File.read(${JSON.stringify(source)})`
                : JSON.stringify(source);

            const code = `
                begin
                    _klee_source = ${sourceExpression}

                    _klee_value = eval(
                        _klee_source,
                        $_klee_binding,
                        ${JSON.stringify(filename)}
                    )

                    [
                        true,
                        _klee_value.nil? ? "" : _klee_value.to_s
                    ]
                rescue Exception => _klee_error
                    _klee_location =
                        _klee_error.backtrace_locations&.first

                    [
                        false,
                        _klee_error.class.name,
                        _klee_error.message,
                        (
                            _klee_location&.path ||
                            (
                                _klee_error.respond_to?(:path) ?
                                _klee_error.path : ""
                            )
                        ).to_s,
                        (
                            _klee_location&.lineno ||
                            (
                                _klee_error.respond_to?(:lineno) ?
                                _klee_error.lineno : 1
                            )
                        )
                    ]
                end
            `;

            const response = vm.eval(code);

            function get(index) {
                return response.call("[]", vm.eval(String(index)));
            }

            const output = takeOutput();

            if (get(0).toString() === "true") {
                return {
                    result: output + get(1).toString(),
                    errorReport: []
                };
            }

            const diagnostic = makeDiagnostic({
                error_class: get(1).toString(),
                message: get(2).toString(),
                source_file: get(3).toString(),
                line: Number(get(4).toString()) || 1
            });

            return {
                result: output,
                errorReport: [diagnostic]
            };
        }

        // Execute the document Klee opened.
        const rubyFilepath = filepath.startsWith("/")
            ? filepath
            : `./${filepath}`;

        const initializationResult = evaluate(
            rubyFilepath,
            rubyFilepath,
            true
        );

        async function execute(line) {
            return evaluate(line, "=stdin");
        }

        return {
            errorReport: initializationResult.errorReport,

            initializationResult,

            async do(line) {
                return execute(line);
            },

            async say(line) {
                return execute(line);
            },

            highlight
        };
    } catch (error) {
        const diagnostic = {
            errorCode: "RUBY_INITIALIZATION_ERROR",
            message: convertRubyQuotes(error.message),
            explanation: error.stack ?? "",
            sourceFile: null,
            startLine: 1,
            startPosition: 1,
            endLine: 1,
            endPosition: 1
        };

        return {
            errorReport: [diagnostic],

            initializationResult: {
                result: takeOutput(),
                errorReport: [diagnostic]
            },

            do() {
                throw error;
            },

            say() {
                throw error;
            },

            highlight
        };
    }
}

function convertRubyQuotes(text) {
    return text.replace(
        /(^|[\s])'([^'\n]+)'(?=$|[\s.,:;!?)}\]])/gm,
        "$1`$2`"
    );
}
