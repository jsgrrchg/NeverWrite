export const MAC_UNIVERSAL_TARGET = "universal-apple-darwin";
export const MAC_UNIVERSAL_COMPONENT_TARGETS = [
    "aarch64-apple-darwin",
    "x86_64-apple-darwin",
];

const MACHO_CPU_ARCHITECTURES = new Map([
    [0x01000007, "x86_64"],
    [0x0100000c, "arm64"],
]);

const ELF_MACHINE_ARCHITECTURES = new Map([
    [62, "x86_64"],
    [183, "arm64"],
]);

const PE_MACHINE_ARCHITECTURES = new Map([
    [0x8664, "x86_64"],
    [0xaa64, "arm64"],
]);

export function executableNameForTarget(baseName, targetTriple) {
    return targetTriple.includes("windows") ? `${baseName}.exe` : baseName;
}

export function universalMacLipoVerifyArgs(filePath) {
    return [filePath, "-verify_arch", "arm64", "x86_64"];
}

export function detectExecutableArchitecture(header) {
    if (!Buffer.isBuffer(header) || header.length < 20) {
        return null;
    }

    const littleEndianMagic = header.readUInt32LE(0);
    const bigEndianMagic = header.readUInt32BE(0);
    const machoMagic = new Set([0xfeedface, 0xfeedfacf]);
    if (
        machoMagic.has(littleEndianMagic) ||
        machoMagic.has(bigEndianMagic)
    ) {
        const cpuType = machoMagic.has(littleEndianMagic)
            ? header.readUInt32LE(4)
            : header.readUInt32BE(4);
        return MACHO_CPU_ARCHITECTURES.get(cpuType) ?? null;
    }

    if (
        header[0] === 0x7f &&
        header[1] === 0x45 &&
        header[2] === 0x4c &&
        header[3] === 0x46
    ) {
        const machine =
            header[5] === 2
                ? header.readUInt16BE(18)
                : header.readUInt16LE(18);
        return ELF_MACHINE_ARCHITECTURES.get(machine) ?? null;
    }

    if (header[0] === 0x4d && header[1] === 0x5a && header.length >= 64) {
        const peOffset = header.readUInt32LE(0x3c);
        if (
            peOffset + 6 <= header.length &&
            header.readUInt32LE(peOffset) === 0x00004550
        ) {
            return (
                PE_MACHINE_ARCHITECTURES.get(
                    header.readUInt16LE(peOffset + 4),
                ) ?? null
            );
        }
    }

    return null;
}

export function envSuffixForTarget(targetTriple) {
    if (targetTriple === "aarch64-apple-darwin") return "ARM64";
    if (targetTriple === "x86_64-apple-darwin") return "X64";
    if (targetTriple === "aarch64-pc-windows-msvc") return "ARM64";
    if (targetTriple === "x86_64-pc-windows-msvc") return "X64";
    if (targetTriple === "aarch64-unknown-linux-gnu") return "ARM64";
    if (targetTriple === "x86_64-unknown-linux-gnu") return "X64";
    throw new Error(
        `Unsupported target for environment suffix: ${targetTriple}`,
    );
}

export function targetSpecificEnvKey(baseEnvKey, targetTriple) {
    return `${baseEnvKey}_${envSuffixForTarget(targetTriple)}`;
}
