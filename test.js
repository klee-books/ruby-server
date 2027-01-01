import assert from "node:assert/strict";

import { VFS } from "../Klee/web/assets/vfs.js";
import { initialize } from "./src/ruby-server.js";

async function main() {
    console.log("Creating Klee VFS...");

    const vfs = new VFS();

    console.log("Initializing Ruby...");

    const { vm, stdout, stderr } = await initialize(
        "main-0.rb",
        vfs
    );

    assert.match(
        vm.eval("RUBY_VERSION").toString(),
        /^4\.0\./
    );

    console.log("✓ Ruby initialized");

    vm.eval('puts "Hello from Ruby!"');

    assert.match(
        new TextDecoder().decode(
            Buffer.concat(stdout.map(bytes => Buffer.from(bytes)))
        ),
        /Hello from Ruby!/
    );

    console.log("✓ Ruby execution and stdout");

    console.log("\nAll tests passed.");
}

main().catch(error => {
    console.error(error);
    process.exitCode = 1;
});