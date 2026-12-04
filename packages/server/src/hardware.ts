import { execFileSync } from "node:child_process";
import os from "node:os";

export type GpuBackend = "metal" | "cuda" | "vulkan" | "cpu";

export interface HardwareSpecs {
  platform: NodeJS.Platform;
  osLabel: string;
  arch: string;
  cpuModel: string;
  isAppleSilicon: boolean;
  totalRamGb: number;
  freeRamGb: number;
  gpuBackend: GpuBackend;
  /** How the GPU backend was determined. */
  gpuSource: "node-llama-cpp" | "heuristic";
}

const GB = 1024 ** 3;

/** OS/arch/RAM facts that never require native probes. */
export function baseSpecs(): Omit<HardwareSpecs, "gpuBackend" | "gpuSource"> {
  const cpus = os.cpus();
  return {
    platform: os.platform(),
    osLabel: `${os.type()} ${os.release()}`,
    arch: os.arch(),
    cpuModel: cpus[0]?.model ?? "Unknown CPU",
    isAppleSilicon: os.platform() === "darwin" && os.arch() === "arm64",
    totalRamGb: Math.round((os.totalmem() / GB) * 10) / 10,
    freeRamGb: Math.round((os.freemem() / GB) * 10) / 10,
  };
}

function commandExists(cmd: string, args: string[] = []): boolean {
  try {
    execFileSync(cmd, args, { stdio: "ignore", timeout: 3000 });
    return true;
  } catch {
    return false;
  }
}

/**
 * Fallback GPU guess when llama.cpp binaries are not downloaded yet:
 *  - Apple Silicon → Metal
 *  - `nvidia-smi` present → CUDA
 *  - `vulkaninfo` present → Vulkan
 *  - otherwise → CPU
 */
export function guessGpuBackend(
  platform: NodeJS.Platform = os.platform(),
  arch: string = os.arch(),
): GpuBackend {
  if (platform === "darwin" && arch === "arm64") return "metal";
  if (commandExists("nvidia-smi")) return "cuda";
  if (platform !== "darwin" && commandExists("vulkaninfo", ["--summary"])) return "vulkan";
  return "cpu";
}

/**
 * Ask node-llama-cpp which GPU backend it would use. If its binaries have not
 * been downloaded yet (`build: "never"` throws), fall back to heuristics so
 * hardware detection never blocks first launch.
 */
export async function detectGpuBackend(): Promise<{
  backend: GpuBackend;
  source: "node-llama-cpp" | "heuristic";
}> {
  try {
    const { getLlama } = await import("node-llama-cpp");
    const llama = await getLlama({ gpu: "auto", build: "never" });
    const backend: GpuBackend = llama.gpu === false ? "cpu" : llama.gpu;
    await llama.dispose();
    return { backend, source: "node-llama-cpp" };
  } catch {
    return { backend: guessGpuBackend(), source: "heuristic" };
  }
}

export async function detectHardware(): Promise<HardwareSpecs> {
  const base = baseSpecs();
  const gpu = await detectGpuBackend();
  return { ...base, gpuBackend: gpu.backend, gpuSource: gpu.source };
}

export interface MemoryStats {
  totalRamGb: number;
  /** Real "used" memory — active + wired + compressed on macOS (Activity Monitor parity). */
  usedRamGb: number;
  /** This process's RSS — includes the loaded .gguf model when a local brain is active. */
  appRamGb: number;
}

function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

/** System memory in real use — matches Activity Monitor, not free-page accounting. */
function systemUsedRamGb(): number {
  if (os.platform() === "darwin") {
    try {
      const out = execFileSync("vm_stat", [], { encoding: "utf8", timeout: 3000 });
      const pageSize = Number(out.match(/page size of (\d+) bytes/i)?.[1]) || 16384;
      const pages = (key: string) =>
        Number(out.match(new RegExp(`Pages ${key}:\\s+([\\d,]+)`))?.[1]?.replace(/,/g, "") ?? 0);
      const bytes = (pages("active") + pages("wired down") + pages("occupied by compressor")) * pageSize;
      if (bytes > 0) return round1(bytes / GB);
    } catch {
      /* fall through to os.freemem estimate */
    }
  }
  return round1((os.totalmem() - os.freemem()) / GB);
}

/** Live RAM snapshot for the top-bar pill. */
export function memoryStats(): MemoryStats {
  return {
    totalRamGb: round1(os.totalmem() / GB),
    usedRamGb: systemUsedRamGb(),
    appRamGb: round1(process.memoryUsage().rss / GB),
  };
}
