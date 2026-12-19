import assert from "node:assert/strict";
import { test } from "vitest";

import {
    detectExecutableArchitecture,
    executableNameForTarget,
    universalMacLipoVerifyArgs,
} from "./stage-electron-sidecar-helpers.mjs";

function machoHeader(cpuType) {
    const header = Buffer.alloc(32);
    header.writeUInt32LE(0xfeedfacf, 0);
    header.writeUInt32LE(cpuType, 4);
    return header;
}

function elfHeader(machine) {
    const header = Buffer.alloc(64);
    header.set([0x7f, 0x45, 0x4c, 0x46, 2, 1], 0);
    header.writeUInt16LE(machine, 18);
    return header;
}

function peHeader(machine) {
    const header = Buffer.alloc(256);
    header.set([0x4d, 0x5a], 0);
    header.writeUInt32LE(128, 0x3c);
    header.writeUInt32LE(0x00004550, 128);
    header.writeUInt16LE(machine, 132);
    return header;
}

test("derives runtime binary names from the target platform", () => {
    assert.equal(
        executableNameForTarget("codex-acp", "aarch64-apple-darwin"),
        "codex-acp",
    );
    assert.equal(
        executableNameForTarget(
            "codex-code-mode-host",
            "x86_64-pc-windows-msvc",
        ),
        "codex-code-mode-host.exe",
    );
});

test("places the universal input before the lipo verification command", () => {
    assert.deepEqual(universalMacLipoVerifyArgs("/build/runtime"), [
        "/build/runtime",
        "-verify_arch",
        "arm64",
        "x86_64",
    ]);
});

test("detects the supported executable architectures", () => {
    assert.equal(detectExecutableArchitecture(machoHeader(0x0100000c)), "arm64");
    assert.equal(detectExecutableArchitecture(machoHeader(0x01000007)), "x86_64");
    assert.equal(detectExecutableArchitecture(elfHeader(183)), "arm64");
    assert.equal(detectExecutableArchitecture(elfHeader(62)), "x86_64");
    assert.equal(detectExecutableArchitecture(peHeader(0xaa64)), "arm64");
    assert.equal(detectExecutableArchitecture(peHeader(0x8664)), "x86_64");
    assert.equal(detectExecutableArchitecture(Buffer.alloc(64)), null);
});
