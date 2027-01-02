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

function makeDiagnostic(error, fallbackFile = null) {
    const raw = String(error.message ?? error);

    const location = raw.match(
        /^(.+?):(\d+):in ['"][^'"]*['"]:\s*/
    );

    const exceptionClass = raw.match(
        /\s+\(([A-Z][A-Za-z0-9_:]*(?:Error|Exception))\)/
    );

    let message = location
        ? raw.slice(location[0].length)
        : raw.split(/\r?\n/, 1)[0];

    // Remove the exception class and subsequent backtrace material.
    if (exceptionClass) {
        message = message.slice(0, exceptionClass.index);
    }

    message = message.trim();

    let sourceFile = fallbackFile;
    let line = 1;

    if (location) {
        const filename = location[1];

        line = Number(location[2]);

        sourceFile =
            filename === "=stdin" || filename.startsWith("(eval")
                ? null
                : filename.replace(/^\.\//, "");
    }

    return {
        errorCode: exceptionClass
            ? exceptionClass[1].toUpperCase()
            : "RUBY_ERROR",
        message,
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

            highlight,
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
                    `eval(${JSON.stringify(line)}, $_klee_binding, "=stdin")`
                ).toString();

                const output = takeOutput();

                return {
                    result: output + (value === "nil" ? "" : value),
                    errorReport: []
                };
            } catch (error) {
                return {
                    result: takeOutput(),
                    errorReport: [
                        makeDiagnostic(error)
                    ]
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

            highlight,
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