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

        function takeOutput() {
            const output = decode(stdout);
            const errors = decode(stderr);

            stdout.length = 0;
            stderr.length = 0;

            return output + errors;
        }

        async function execute(line) {
            try {
                const value = vm.eval(line).toString();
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
            errorReport: [],

            initializationResult: {
                result: "",
                errorReport: []
            },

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
        const diagnostic = {
            errorCode: "RUBY_INITIALIZATION_ERROR",
            message: error.message,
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
                result: "",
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