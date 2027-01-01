import { RubyVM } from "@ruby/wasm-wasi";
import { WASIShim } from "@bytecodealliance/preview1-shim";

import { mountVFS } from "./vfs.js";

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

function makeDiagnostic(error, fallbackFile) {
    const details = [
        error.message ?? String(error),
        error.stack ?? ""
    ].join("\n");

    const location = details.match(
        /(?:^|\n)([^:\n]+\.rb):(\d+)(?::|\b)/
    );

    return {
        errorCode: "RUBY_ERROR",
        message: error.message ?? String(error),
        explanation: error.stack ?? "",
        sourceFile: location
            ? location[1].replace(/^\.\//, "")
            : fallbackFile,
        startLine: location
            ? Number(location[2])
            : 1,
        startPosition: 1,
        endLine: location
            ? Number(location[2])
            : 1,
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

            highlight(source) {
                return source;
            }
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

        vm.eval('Dir.chdir("/klee")');

        // Create a shared binding for the document and REPL.
        vm.eval("$_klee_binding = TOPLEVEL_BINDING");

        const rubyFilepath = filepath.startsWith("/")
            ? filepath
            : `./${filepath}`;

        let initializationResult;

        try {
            vm.eval(
                `eval(File.read(${JSON.stringify(rubyFilepath)}), ` +
                `$_klee_binding, ${JSON.stringify(rubyFilepath)})`
            );

            initializationResult = {
                result: takeOutput(),
                errorReport: []
            };
        } catch (error) {
            initializationResult = {
                result: takeOutput(),
                errorReport: [
                    makeDiagnostic(error, filepath)
                ]
            };
        }

        async function execute(line) {
            try {
                const value = vm.eval(
                    `eval(${JSON.stringify(line)}, $_klee_binding)`
                ).toString();

                const output = takeOutput();

                return {
                    result: output + (value === "nil" ? "" : value),
                    errorReport: []
                };
            } catch (error) {
                return {
                    result: takeOutput() + error.message,
                    errorReport: []
                };
            }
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

            highlight(source) {
                return source;
            }
        };
    } catch (error) {
        const diagnostic = makeDiagnostic(error, filepath);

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

            highlight(source) {
                return source;
            }
        };
    }
}