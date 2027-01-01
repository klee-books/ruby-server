import { mountVFS } from "./vfs.js";

export async function initialize(filepath, vfs) {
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
            const output = new TextDecoder().decode(
                Buffer.concat(
                    stdout.map(bytes => Buffer.from(bytes))
                )
            );

            const errors = new TextDecoder().decode(
                Buffer.concat(
                    stderr.map(bytes => Buffer.from(bytes))
                )
            );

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