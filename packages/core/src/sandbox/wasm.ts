import { SandboxError } from "./types";
import type {
  SandboxCapability,
  SandboxExecutionRequest,
  SandboxExecutionResult,
  SandboxProvider,
} from "./types";
import { boundExecutionResult, scrubSecrets, validateExecutionRequest } from "./validation";

export const WASM_PROVIDER_ID = "wasm";
export const WASM_PAGE_SIZE_BYTES = 65_536;
export const DEFAULT_MAX_WASM_MODULE_BYTES = 1024 * 1024;
export const DEFAULT_MAX_WASM_MEMORY_BYTES = 16 * 1024 * 1024;
export const DEFAULT_WASM_TIMEOUT_MS = 5_000;

const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const WASM_MEMORY_SECTION_ID = 5;

export interface WasmSandboxConfig {
  id?: string;
  name?: string;
  maxModuleBytes?: number;
  maxMemoryBytes?: number;
  defaultTimeoutMs?: number;
  /**
   * Explicit host import allowlist. Empty by default so untrusted WASM modules receive zero host,
   * filesystem, network, or subprocess capabilities.
   */
  allowedImports?: Readonly<Record<string, Readonly<Record<string, WebAssembly.ImportValue>>>>;
}

function readUnsignedLeb128(bytes: Uint8Array, offset: number): { value: number; nextOffset: number } | null {
  let result = 0;
  let shift = 0;
  let pos = offset;
  while (pos < bytes.byteLength && shift <= 35) {
    const byte = bytes[pos]!;
    pos += 1;
    result += (byte & 0x7f) * 2 ** shift;
    if ((byte & 0x80) === 0) return { value: result, nextOffset: pos };
    shift += 7;
  }
  return null;
}

/**
 * Parses the WASM memory section (id 5) before instantiation so oversized initial memory
 * declarations are rejected before allocation.
 */
function readDeclaredInitialMemoryPages(bytes: Uint8Array): number | null {
  let offset = 8;
  while (offset < bytes.byteLength) {
    const sectionId = bytes[offset]!;
    offset += 1;
    const sizeInfo = readUnsignedLeb128(bytes, offset);
    if (!sizeInfo) return null;
    offset = sizeInfo.nextOffset;
    const sectionEnd = offset + sizeInfo.value;
    if (sectionEnd > bytes.byteLength) return null;

    if (sectionId === WASM_MEMORY_SECTION_ID) {
      const countInfo = readUnsignedLeb128(bytes, offset);
      if (!countInfo) return null;
      let pos = countInfo.nextOffset;
      let maxInitialPages = 0;
      for (let i = 0; i < countInfo.value; i += 1) {
        if (pos >= sectionEnd) return null;
        const flags = bytes[pos]!;
        pos += 1;
        const minInfo = readUnsignedLeb128(bytes, pos);
        if (!minInfo) return null;
        pos = minInfo.nextOffset;
        if (minInfo.value > maxInitialPages) maxInitialPages = minInfo.value;
        if ((flags & 0x01) !== 0) {
          const maxInfo = readUnsignedLeb128(bytes, pos);
          if (!maxInfo) return null;
          pos = maxInfo.nextOffset;
        }
      }
      return maxInitialPages;
    }
    offset = sectionEnd;
  }
  return null;
}

function hasValidWasmHeader(bytes: Uint8Array): boolean {
  if (bytes.byteLength < WASM_HEADER.length) return false;
  return WASM_HEADER.every((expected, i) => bytes[i] === expected);
}

function toArrayBufferCopy(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function parseWasmArgs(
  rawArgs: readonly number[] | undefined,
  stringArgs: readonly string[],
  providerId: string,
): number[] {
  if (rawArgs !== undefined) {
    for (let i = 0; i < rawArgs.length; i += 1) {
      if (typeof rawArgs[i] !== "number" || !Number.isFinite(rawArgs[i])) {
        throw new SandboxError("INVALID_REQUEST", `wasm.args[${i}] must be a finite number`, { providerId });
      }
    }
    return [...rawArgs];
  }
  return stringArgs.map((arg, index) => {
    const num = Number(arg);
    if (arg.trim().length === 0 || !Number.isFinite(num)) {
      throw new SandboxError("INVALID_REQUEST", `args[${index}] must be a finite number for WASM execution`, {
        providerId,
      });
    }
    return num;
  });
}

function formatError(err: unknown): string {
  return scrubSecrets(err instanceof Error ? err.message : String(err));
}

export class WasmSandboxProvider implements SandboxProvider {
  readonly id: string;
  readonly name: string;
  readonly capabilities: readonly SandboxCapability[] = ["wasm"];

  private readonly maxModuleBytes: number;
  private readonly maxMemoryBytes: number;
  private readonly defaultTimeoutMs: number;
  private readonly allowedImports: Readonly<Record<string, Readonly<Record<string, WebAssembly.ImportValue>>>>;

  constructor(config: WasmSandboxConfig = {}) {
    this.id = config.id ?? WASM_PROVIDER_ID;
    this.name = config.name ?? "In-Runtime WebAssembly Sandbox";
    this.maxModuleBytes = config.maxModuleBytes ?? DEFAULT_MAX_WASM_MODULE_BYTES;
    this.maxMemoryBytes = config.maxMemoryBytes ?? DEFAULT_MAX_WASM_MEMORY_BYTES;
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? DEFAULT_WASM_TIMEOUT_MS;
    this.allowedImports = config.allowedImports ?? {};

    if (!Number.isInteger(this.maxModuleBytes) || this.maxModuleBytes < 1) {
      throw new SandboxError("INVALID_REQUEST", "maxModuleBytes must be a positive integer", { providerId: this.id });
    }
    if (!Number.isInteger(this.maxMemoryBytes) || this.maxMemoryBytes < 1) {
      throw new SandboxError("INVALID_REQUEST", "maxMemoryBytes must be a positive integer", { providerId: this.id });
    }
  }

  isAvailable(): boolean {
    return (
      typeof WebAssembly === "object" &&
      typeof WebAssembly.compile === "function" &&
      typeof WebAssembly.instantiate === "function" &&
      typeof WebAssembly.Module?.imports === "function"
    );
  }

  private resolveImports(
    compiled: WebAssembly.Module,
    requestedImports: WebAssembly.Imports | undefined,
    maxMemoryBytes: number,
  ): WebAssembly.Imports {
    const resolved: WebAssembly.Imports = {};

    const getAllowedNamespace = (namespace: string) =>
      Object.prototype.hasOwnProperty.call(this.allowedImports, namespace)
        ? this.allowedImports[namespace]
        : undefined;

    if (requestedImports) {
      for (const [namespace, entries] of Object.entries(requestedImports)) {
        const allowedNs = getAllowedNamespace(namespace);
        if (!allowedNs) {
          throw new SandboxError("IMPORT_REJECTED", `WASM import namespace "${namespace}" is not allowed`, {
            providerId: this.id,
          });
        }
        for (const name of Object.keys(entries)) {
          if (!Object.prototype.hasOwnProperty.call(allowedNs, name)) {
            throw new SandboxError("IMPORT_REJECTED", `WASM import "${namespace}.${name}" is not allowed`, {
              providerId: this.id,
            });
          }
        }
      }
    }

    for (const descriptor of WebAssembly.Module.imports(compiled)) {
      const allowedNs = getAllowedNamespace(descriptor.module);
      if (!allowedNs || !Object.prototype.hasOwnProperty.call(allowedNs, descriptor.name)) {
        throw new SandboxError(
          "IMPORT_REJECTED",
          `WASM module requires disallowed import "${descriptor.module}.${descriptor.name}"`,
          { providerId: this.id },
        );
      }
      const value = allowedNs[descriptor.name]!;
      if (value instanceof WebAssembly.Memory && value.buffer.byteLength > maxMemoryBytes) {
        throw new SandboxError(
          "MEMORY_LIMIT_EXCEEDED",
          `Imported WASM memory (${value.buffer.byteLength} bytes) exceeds limit of ${maxMemoryBytes} bytes`,
          { providerId: this.id },
        );
      }
      (resolved[descriptor.module] ??= {})[descriptor.name] = value;
    }

    return resolved;
  }

  private verifyExportedMemory(instance: WebAssembly.Instance, maxMemoryBytes: number): void {
    for (const [name, exported] of Object.entries(instance.exports)) {
      if (exported instanceof WebAssembly.Memory && exported.buffer.byteLength > maxMemoryBytes) {
        throw new SandboxError(
          "MEMORY_LIMIT_EXCEEDED",
          `Exported WASM memory "${name}" (${exported.buffer.byteLength} bytes) exceeds limit of ${maxMemoryBytes} bytes`,
          { providerId: this.id },
        );
      }
    }
  }

  async execute(request: SandboxExecutionRequest): Promise<SandboxExecutionResult> {
    if (!this.isAvailable()) {
      throw new SandboxError("UNSUPPORTED_CAPABILITY", "WebAssembly API is not available in this runtime", {
        providerId: this.id,
      });
    }

    const validated = validateExecutionRequest(request, { defaultTimeoutMs: this.defaultTimeoutMs });
    const maxModuleBytes = Math.min(validated.limits.maxModuleBytes ?? this.maxModuleBytes, this.maxModuleBytes);
    const maxMemoryBytes = Math.min(validated.limits.maxMemoryBytes ?? this.maxMemoryBytes, this.maxMemoryBytes);

    const wasm = request.wasm;
    if (!wasm || !(wasm.module instanceof Uint8Array)) {
      throw new SandboxError("INVALID_REQUEST", "request.wasm.module must be a Uint8Array", { providerId: this.id });
    }
    if (wasm.module.byteLength === 0) {
      throw new SandboxError("MODULE_INVALID", "WASM module bytes must not be empty", { providerId: this.id });
    }
    if (wasm.module.byteLength > maxModuleBytes) {
      throw new SandboxError(
        "MODULE_TOO_LARGE",
        `WASM module (${wasm.module.byteLength} bytes) exceeds limit of ${maxModuleBytes} bytes`,
        { providerId: this.id },
      );
    }
    if (!hasValidWasmHeader(wasm.module)) {
      throw new SandboxError("MODULE_INVALID", "WASM module does not have a valid binary header", {
        providerId: this.id,
      });
    }

    const declaredPages = readDeclaredInitialMemoryPages(wasm.module);
    if (declaredPages !== null && declaredPages * WASM_PAGE_SIZE_BYTES > maxMemoryBytes) {
      throw new SandboxError(
        "MEMORY_LIMIT_EXCEEDED",
        `WASM module requests ${declaredPages * WASM_PAGE_SIZE_BYTES} bytes initial memory, exceeding limit of ${maxMemoryBytes} bytes`,
        { providerId: this.id },
      );
    }

    const numericArgs = parseWasmArgs(wasm.args, validated.args, this.id);
    const startedAt = Date.now();
    const makeResult = (
      status: SandboxExecutionResult["status"],
      exitCode: number | null,
      extra: Partial<SandboxExecutionResult> = {},
    ): SandboxExecutionResult =>
      boundExecutionResult(
        {
          providerId: this.id,
          executionId: validated.id,
          status,
          exitCode,
          stdout: "",
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
          durationMs: Math.max(0, Date.now() - startedAt),
          ...extra,
        },
        validated.limits,
      );

    if (validated.signal?.aborted) {
      return makeResult("cancelled", null, { error: "Execution cancelled before WASM compilation" });
    }

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    let settled = false;

    const outcome = new Promise<SandboxExecutionResult>((resolve, reject) => {
      const finish = (result: SandboxExecutionResult) => {
        if (settled) return;
        settled = true;
        resolve(result);
      };

      timer = setTimeout(() => {
        finish(makeResult("timed_out", null, { error: `WASM execution timed out after ${validated.limits.timeoutMs}ms` }));
      }, validated.limits.timeoutMs);

      if (validated.signal) {
        onAbort = () => finish(makeResult("cancelled", null, { error: "WASM execution was cancelled" }));
        validated.signal.addEventListener("abort", onAbort, { once: true });
      }

      (async () => {
        let compiled: WebAssembly.Module;
        try {
          compiled = await WebAssembly.compile(toArrayBufferCopy(wasm.module));
        } catch (err) {
          throw new SandboxError("MODULE_INVALID", `Failed to compile WASM module: ${formatError(err)}`, {
            providerId: this.id,
          });
        }
        if (settled) return;

        const imports = this.resolveImports(compiled, wasm.imports, maxMemoryBytes);
        let instance: WebAssembly.Instance;
        try {
          instance = await WebAssembly.instantiate(compiled, imports);
        } catch (err) {
          throw new SandboxError("MODULE_INVALID", `Failed to instantiate WASM module: ${formatError(err)}`, {
            providerId: this.id,
          });
        }
        if (settled) return;

        this.verifyExportedMemory(instance, maxMemoryBytes);
        const target = instance.exports[validated.command];
        if (typeof target !== "function") {
          throw new SandboxError("INVALID_REQUEST", `WASM export "${validated.command}" is not a callable function`, {
            providerId: this.id,
          });
        }

        try {
          const output = target(...numericArgs);
          this.verifyExportedMemory(instance, maxMemoryBytes);
          finish(makeResult("succeeded", 0, { stdout: output === undefined ? "" : String(output), output }));
        } catch (err) {
          if (err instanceof SandboxError) throw err;
          const message = formatError(err);
          finish(makeResult("failed", 1, { stderr: message, error: `WASM execution trapped: ${message}` }));
        }
      })().catch((err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });

    try {
      return await outcome;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort && validated.signal) validated.signal.removeEventListener("abort", onAbort);
    }
  }
}
