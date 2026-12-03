import { endianness } from "node:os";

export type LinuxSeccompArchitecture = "x64" | "arm64";
type BpfInstruction = readonly [code: number, jumpIfTrue: number, jumpIfFalse: number, value: number];

const BPF_LOAD_WORD_ABSOLUTE = 0x20;
const BPF_JUMP_EQUAL = 0x15;
const BPF_JUMP_SET = 0x45;
const BPF_RETURN = 0x06;
const SECCOMP_DATA_NR_OFFSET = 0;
const SECCOMP_DATA_ARCH_OFFSET = 4;
const SECCOMP_RET_KILL_PROCESS = 0x80000000;
const SECCOMP_RET_ERRNO = 0x00050000;
const SECCOMP_RET_ALLOW = 0x7fff0000;
const EPERM = 1;

const DENIED_SYSCALLS: Readonly<Record<LinuxSeccompArchitecture, readonly number[]>> =
  Object.freeze({
    x64: Object.freeze([
      101, 155, 163, 165, 166, 167, 168, 169, 172, 173, 175, 176, 212,
      237, 238, 246, 248, 249, 250, 256, 272, 279, 298, 303, 304, 308,
      310, 311, 312, 313, 320, 321, 323, 425, 428, 429, 430, 431, 432,
      433, 442, 450, 457, 458, 467,
    ]),
    arm64: Object.freeze([
      18, 39, 40, 41, 89, 97, 104, 105, 106, 117, 142, 217, 218, 219,
      224, 225, 235, 237, 238, 239, 241, 264, 265, 268, 270, 271, 272,
      273, 280, 282, 294, 425, 428, 429, 430, 431, 432, 433, 442, 450,
      457, 458, 467,
    ]),
  });

function architectureAuditValue(architecture: LinuxSeccompArchitecture): number {
  switch (architecture) {
    case "x64": return 0xc000003e; // AUDIT_ARCH_X86_64
    case "arm64": return 0xc00000b7; // AUDIT_ARCH_AARCH64
  }
}

/** Build the compiled cBPF array consumed by Bubblewrap's --seccomp FD option. */
export function buildLinuxSeccompProfile(architecture: string): Uint8Array {
  if (endianness() !== "LE") {
    throw new Error("The Linux Bubblewrap seccomp profile requires a little-endian host");
  }
  if (architecture !== "x64" && architecture !== "arm64") {
    throw new Error("Seccomp is supported only on x86_64 and AArch64 Linux hosts");
  }

  const supportedArchitecture = architecture;
  const instructions: BpfInstruction[] = [];
  instructions.push([BPF_LOAD_WORD_ABSOLUTE, 0, 0, SECCOMP_DATA_ARCH_OFFSET]);
  instructions.push([BPF_JUMP_EQUAL, 1, 0, architectureAuditValue(supportedArchitecture)]);
  instructions.push([BPF_RETURN, 0, 0, SECCOMP_RET_KILL_PROCESS]);
  instructions.push([BPF_LOAD_WORD_ABSOLUTE, 0, 0, SECCOMP_DATA_NR_OFFSET]);

  if (supportedArchitecture === "x64") {
    instructions.push([BPF_JUMP_SET, 0, 1, 0x40000000]);
    instructions.push([BPF_RETURN, 0, 0, SECCOMP_RET_KILL_PROCESS]);
  }
  for (const syscallNumber of DENIED_SYSCALLS[supportedArchitecture]) {
    instructions.push([BPF_JUMP_EQUAL, 0, 1, syscallNumber]);
    instructions.push([BPF_RETURN, 0, 0, SECCOMP_RET_ERRNO | EPERM]);
  }
  instructions.push([BPF_RETURN, 0, 0, SECCOMP_RET_ALLOW]);

  if (instructions.length > 4096) {
    throw new RangeError("Seccomp profile exceeds the kernel BPF instruction limit");
  }
  const bytecode = Buffer.alloc(instructions.length * 8);
  instructions.forEach(([code, jumpIfTrue, jumpIfFalse, value], index) => {
    const offset = index * 8;
    bytecode.writeUInt16LE(code, offset);
    bytecode.writeUInt8(jumpIfTrue, offset + 2);
    bytecode.writeUInt8(jumpIfFalse, offset + 3);
    bytecode.writeUInt32LE(value >>> 0, offset + 4);
  });
  return bytecode;
}
