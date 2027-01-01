import {
    Errno,
    Filetype,
    WasiError
} from "@bytecodealliance/preview1-shim";

const encoder = new TextEncoder();

function fail(errno) {
    throw new WasiError(errno);
}

function joinPath(directory, name) {
    return directory === "."
        ? name
        : `${directory}/${name}`;
}

export class KleeVFSAdapter {
    constructor(vfs) {
        this.vfs = vfs;
        this.inodes = new Map();
        this.nextInode = 1n;
    }

    getInode(path) {
        if (!this.inodes.has(path)) {
            this.inodes.set(path, this.nextInode++);
        }

        return this.inodes.get(path);
    }

    getRoot(vfs) {
        console.log("KleeVFSAdapter.getRoot:", {
            capability: vfs,
            adapterVFS: this.vfs
        });

        const root = vfs ?? this.vfs;

        if (!root) {
            throw new Error("KleeVFSAdapter received a null VFS");
        }

        return new DirectoryNode(this, root, ".");
    }
}

class DirectoryNode {
    kind = "directory";
    type = Filetype.Directory;

    constructor(adapter, vfs, path) {
        this.adapter = adapter;
        this.backend = adapter;
        this.vfs = vfs;
        if (!vfs) {
        console.error("DirectoryNode received null VFS:", {
            path,
            adapterVFS: adapter.vfs
        });
    }
        this.path = path;
    }

    stat() {
        const stat = this.vfs.stat(this.path);

        return {
            dev: 1n,
            ino: this.adapter.getInode(this.path),
            type: this.type,
            nlink: BigInt(stat.nlink),
            size: 0n,
            atime: stat.atime,
            mtime: stat.mtime,
            ctime: stat.ctime
        };
    }

    setTimes() {}

    same(other) {
        return other instanceof DirectoryNode &&
            other.vfs === this.vfs &&
            other.path === this.path;
    }

    lookup(name) {
        const path = joinPath(this.path, name);
        const entry = this.vfs.getEntry(path);

        if (!entry) return undefined;

        if (entry.type === "directory") {
            return new DirectoryNode(
                this.adapter,
                this.vfs,
                path
            );
        }

        return new FileNode(
            this.adapter,
            this.vfs,
            path
        );
    }

    verify() {
        this.vfs.requireDirectory(this.path);
    }

    openDirectory() {
        return this;
    }

    listing() {
        const directories = this.vfs.getDirectoryNames(
            this.path
        );

        const files = this.vfs.getFilenames(
            this.path
        );

        const entries = [
            [".", 0n, Filetype.Directory],
            ["..", 0n, Filetype.Directory]
        ];

        for (const path of directories) {
            const name = this.vfs.basename(path);

            entries.push([
                name,
                this.adapter.getInode(path),
                Filetype.Directory
            ]);
        }

        for (const path of files) {
            const name = this.vfs.basename(path);

            entries.push([
                name,
                this.adapter.getInode(path),
                Filetype.Regular
            ]);
        }

        return entries;
    }

    isEmpty() {
        return (
            this.vfs.getDirectoryNames(this.path).length === 0 &&
            this.vfs.getFilenames(this.path).length === 0
        );
    }

    exists() {
        return this.vfs.exists(this.path);
    }

    contains(other) {
        if (
            !(other instanceof DirectoryNode) ||
            other.vfs !== this.vfs
        ) {
            return false;
        }

        return other.path === this.path ||
            other.path.startsWith(`${this.path}/`);
    }

    createFile(name) {
        const path = joinPath(this.path, name);

        if (this.vfs.exists(path)) {
            fail(Errno.Exist);
        }

        this.vfs.writeFile(path, new Uint8Array());

        return new FileNode(
            this.adapter,
            this.vfs,
            path
        );
    }

    createDirectory(name) {
        const path = joinPath(this.path, name);

        this.vfs.mkdir(path);

        return new DirectoryNode(
            this.adapter,
            this.vfs,
            path
        );
    }

    createSymlink() {
        fail(Errno.Perm);
    }

    link() {
        fail(Errno.Perm);
    }

    remove(name) {
        const path = joinPath(this.path, name);
        const entry = this.vfs.getEntry(path);

        if (!entry) {
            fail(Errno.Noent);
        }

        if (entry.type === "directory") {
            this.vfs.deleteDirectory(path);
        } else {
            this.vfs.deleteFile(path);
        }
    }

    rename(name, _node, to, toName) {
        if (
            !(to instanceof DirectoryNode) ||
            to.vfs !== this.vfs
        ) {
            fail(Errno.Perm);
        }

        this.vfs.rename(
            joinPath(this.path, name),
            joinPath(to.path, toName)
        );
    }

    sync() {}
    close() {}
}

class FileNode {
    kind = "file";
    type = Filetype.Regular;

    constructor(adapter, vfs, path) {
        this.adapter = adapter;
        this.backend = adapter;
        this.vfs = vfs;
        this.path = path;
    }

    get data() {
        return this.vfs.readFile(this.path);
    }

    stat() {
        const stat = this.vfs.stat(this.path);

        return {
            dev: 1n,
            ino: this.adapter.getInode(this.path),
            type: this.type,
            nlink: BigInt(stat.nlink),
            size: BigInt(stat.size),
            atime: stat.atime,
            mtime: stat.mtime,
            ctime: stat.ctime
        };
    }

    setTimes() {}

    same(other) {
        return other instanceof FileNode &&
            other.vfs === this.vfs &&
            other.path === this.path;
    }

    open(_read, _write, truncate) {
        if (truncate) {
            this.resize(0n);
        }

        return this;
    }

    read(into, offset) {
        const data = this.data;
        const start = Number(offset);
        const chunk = data.subarray(
            start,
            start + into.length
        );

        into.set(chunk);

        return chunk.length;
    }

    write(from, offset) {
        const data = this.data;
        const start = Number(offset);
        const end = start + from.length;

        const next = new Uint8Array(
            Math.max(data.length, end)
        );

        next.set(data);
        next.set(from, start);

        this.vfs.writeFile(this.path, next);

        return from.length;
    }

    size() {
        return BigInt(this.data.length);
    }

    resize(size) {
        const length = Number(size);
        const next = new Uint8Array(length);

        next.set(this.data.subarray(0, length));

        this.vfs.writeFile(this.path, next);
    }

    sync() {}
    advise() {}
    close() {}
}

export function mountVFS(vfs) {
    const adapter = new KleeVFSAdapter(vfs);

    return {
        adapter,
        filesystem: {
            adapter,
            preopens: {
                "/klee": vfs
            }
        }
    };
}