import { RubyVM } from "@ruby/wasm-wasi";
import { WASIShim } from "@bytecodealliance/preview1-shim";

import { mountVFS } from "./vfs.js";

async function loadRubyModule() {
    // Node.js: load the package's WASM binary from node_modules.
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

export async function initialize(filepath, vfs) {
    console.log("Ruby initialize:", {
    filepath,
    vfs,
    isNull: vfs === null,
    isUndefined: vfs === undefined
});
    const stdout = [];
    const stderr = [];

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

    return {
        vm,
        stdout,
        stderr
    };
}