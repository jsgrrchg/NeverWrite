import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";
import {
    appRoot,
    claudeHostTarget,
    runtimePlatforms,
    buildIsolatedRuntime,
    normalizedRuntimeHash,
    runRuntimeCommand,
    installForeignPlatformPackage,
} from "./claude-runtime.mjs";
import { detectExecutableArchitecture } from "./stage-electron-sidecar-helpers.mjs";

export { claudeHostTarget };
const definition = path.join(appRoot, "runtimes/codex");
const adapter = "@agentclientprotocol/codex-acp";
const prefix = "@openai/codex-";
const readJson = async (file) => JSON.parse(await fs.readFile(file, "utf8"));
export const codexRuntimePath = (target) =>
    path.join(appRoot, ".cache/codex-runtime", target);
export function platformPackages(target) {
    return runtimePlatforms(target, "Codex").map((suffix) => prefix + suffix);
}

async function inputs(target) {
    const hash = createHash("sha256").update(target);
    for (const file of [
        "package.json",
        "package-lock.json",
        "baseline.json",
        "patches.json",
    ]) {
        hash.update(await fs.readFile(path.join(definition, file)));
    }
    for (const name of [
        "codex-runtime.mjs",
        "claude-runtime.mjs",
        "stage-electron-sidecar-helpers.mjs",
    ])
        hash.update(
            await fs.readFile(fileURLToPath(new URL(name, import.meta.url))),
        );
    if ((await readJson(path.join(definition, "patches.json"))).length)
        throw Error("Codex must be unpatched");
    return {
        fingerprint: hash.digest("hex"),
        baseline: await readJson(path.join(definition, "baseline.json")),
        lock: await readJson(path.join(definition, "package-lock.json")),
    };
}

export async function validateCodexRuntime(root, target, stamp = false) {
    const required = platformPackages(target);
    const { baseline, fingerprint, lock } = await inputs(target);
    if (
        stamp &&
        (await fs.readFile(path.join(root, ".neverwrite-runtime"), "utf8")) !==
            fingerprint
    )
        throw Error("Stale Codex runtime");
    const manifest = await readJson(path.join(root, "package.json"));
    if (
        manifest.name !== adapter ||
        manifest.version !== baseline.version ||
        lock.packages["node_modules/@openai/codex"].version !== baseline.codex
    )
        throw Error("Unexpected Codex runtime version");
    for (const [file, hash] of Object.entries(baseline.runtimeFiles)) {
        if (
            normalizedRuntimeHash(
                await fs.readFile(path.join(root, file), "utf8"),
            ) !== hash
        )
            throw Error("Modified Codex runtime: " + file);
    }
    for (const [relative, entry] of Object.entries(lock.packages)) {
        if (!relative || relative === "node_modules/" + adapter) continue;
        if (entry.optional && !required.includes(relative.slice(13))) continue;
        if (
            (await readJson(path.join(root, relative, "package.json")))
                .version !== entry.version
        )
            throw Error("Stale dependency: " + relative);
    }
    for (const name of required) {
        const arch = name.endsWith("arm64") ? "aarch64" : "x86_64";
        const triple = name.includes("linux")
            ? arch + "-unknown-linux-musl"
            : name.includes("darwin")
              ? arch + "-apple-darwin"
              : arch + "-pc-windows-msvc";
        for (const command of ["codex", "codex-code-mode-host"]) {
            const binary = path.join(
                root,
                "node_modules",
                name,
                "vendor",
                triple,
                "bin",
                command + (name.includes("win32") ? ".exe" : ""),
            );
            const file = await fs.open(binary);
            try {
                const { buffer, bytesRead } = await file.read(
                    Buffer.alloc(65536),
                );
                if (
                    detectExecutableArchitecture(
                        buffer.subarray(0, bytesRead),
                    ) !== (arch === "aarch64" ? "arm64" : arch)
                )
                    throw Error("Wrong architecture: " + binary);
                if (
                    process.platform !== "win32" &&
                    !binary.endsWith(".exe") &&
                    !((await file.stat()).mode & 0o111)
                )
                    throw Error("Not executable: " + binary);
            } finally {
                await file.close();
            }
        }
    }
}

export async function prepareCodexRuntime(
    target = claudeHostTarget(),
    { force = false } = {},
) {
    const required = platformPackages(target);
    const { fingerprint, lock } = await inputs(target);
    const destination = codexRuntimePath(target);
    if (!force) {
        try {
            await validateCodexRuntime(destination, target, true);
            return destination;
        } catch {
            /* rebuild missing or invalid cache */
        }
    }
    return buildIsolatedRuntime(destination, "Codex", async (work) => {
        for (const file of ["package.json", "package-lock.json"])
            await fs.copyFile(
                path.join(definition, file),
                path.join(work, file),
            );
        await runRuntimeCommand(
            "npm",
            [
                "ci",
                "--ignore-scripts",
                "--omit=dev",
                "--omit=optional",
                "--no-audit",
                "--no-fund",
            ],
            work,
        );
        for (const name of required)
            await installForeignPlatformPackage(
                work,
                name,
                lock.packages["node_modules/" + name],
            );
        const modules = path.join(work, "node_modules");
        const output = path.join(work, "runtime");
        await fs.rename(path.join(modules, adapter), output);
        await fs.rm(path.join(modules, ".bin"), {
            recursive: true,
            force: true,
        });
        await fs.rm(path.join(modules, ".package-lock.json"), { force: true });
        await fs.rename(modules, path.join(output, "node_modules"));
        await validateCodexRuntime(output, target);
        await fs.writeFile(
            path.join(output, ".neverwrite-runtime"),
            fingerprint,
        );
        return output;
    });
}
