import { defineConfig } from "vite";

export default defineConfig({
    base: "./",

    build: {
        lib: {
            entry: "klee-server.js",
            formats: ["es"],
            fileName: "klee-server"
        },

        assetsInlineLimit: 0
    }
});