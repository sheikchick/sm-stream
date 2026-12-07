/**
 * `npm run package`: builds the Windows exe into dist/ with the app icon and version details.
 *
 * pkg has no icon option, and editing the finished exe (rcedit, Resource Hacker) can strip the app
 * pkg appends to it. So this patches a copy of pkg's base Node binary first, and has pkg build on
 * that copy through PKG_NODE_PATH (which also skips pkg's hash check of the base binary). The copy
 * lives in a temp folder that is deleted afterwards, even when the build fails.
 *
 * A dev tool: kept out of src/ so pkg doesn't bundle it.
 */
const fs = require("fs");
const os = require("os");
const path = require("path");
const { rcedit } = require("rcedit");
const pkgDir = path.dirname(require.resolve("@yao-pkg/pkg/package.json"));
const { exec: pkg } = require("@yao-pkg/pkg");
// pkg-fetch is pkg's own dependency: resolve it from pkg so it is the version pkg uses
const { need } = require(require.resolve("@yao-pkg/pkg-fetch", { paths: [pkgDir] }));

const root = path.join(__dirname, "..");
const ICON = path.join(root, "static", "icons", "256.ico");
const { name, version, author, pkg: { targets } } = require(path.join(root, "package.json"));

const main = async () => {
    if (targets.length !== 1) throw new Error("package.js builds a single target: list one in package.json → pkg.targets");
    const [nodeRange, platform, arch] = targets[0].split("-");

    const base = await need({ nodeRange, platform, arch });
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "sm-stream-pkg-"));
    try {
        const node = path.join(tmp, "node.exe");
        fs.copyFileSync(base, node);
        await rcedit(node, {
            icon: ICON,
            "file-version": version,
            "product-version": version,
            "version-string": {
                ProductName: name,
                FileDescription: name, // shown in Task Manager
                CompanyName: author,
                OriginalFilename: `${name}.exe`,
                InternalName: name,
            },
        });
        process.env.PKG_NODE_PATH = node;
        await pkg([root, "--compress", "Brotli"]);
    } finally {
        // pkg runs the base binary to compile the app, and Windows (or antivirus) can keep it
        // locked for a moment afterwards
        try {
            fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
        } catch (e) {
            console.warn(`Could not delete the temporary Node binary in ${tmp} - ${e.message}`);
        }
    }
};

main().catch((e) => {
    console.error(e);
    process.exit(1);
});
