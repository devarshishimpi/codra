import { SandboxError } from "./types";
import type { SandboxCapability, SandboxExecutionRequest, SandboxExecutionResult, SandboxProvider } from "./types";
import {
  FORBIDDEN_OBJECT_KEYS, boundExecutionResult, isPlainObject, scrubSecrets, validateExecutionRequest,
} from "./validation";

export const WASM_PROVIDER_ID = "wasm";
export const WASM_PAGE_SIZE_BYTES = 65_536;
export const DEFAULT_MAX_WASM_MODULE_BYTES = 1024 * 1024;
export const DEFAULT_MAX_WASM_MEMORY_BYTES = 16 * 1024 * 1024;
export const DEFAULT_WASM_TIMEOUT_MS = 5_000;

const WASM_HEADER = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
const WASM_MEMORY_SECTION_ID = 5;
const CODEGEN_DISALLOWED_RE = /code generation disallowed|wasm code generation|disallowed by embedder/i;

export interface WasmSandboxConfig {
  id?: string;
  name?: string;
  maxModuleBytes?: number;
  maxMemoryBytes?: number;
  defaultTimeoutMs?: number;
  allowSharedMemory?: boolean;
  /**
   * Explicit host import allowlist. Empty by default so untrusted WASM modules receive zero host,
   * filesystem, network, or subprocess capabilities.
   */
  allowedImports?: Readonly<Record<string, Readonly<Record<string, WebAssembly.ImportValue>>>>;
}

interface DeclaredMemoryLimit {
  minPages: number;
  maxPages?: number;
  shared: boolean;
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

function readDeclaredMemoryLimits(bytes: Uint8Array): DeclaredMemoryLimit[] {
  const limits: DeclaredMemoryLimit[] = [];
  let offset = 8;
  while (offset < bytes.byteLength) {
    const sectionId = bytes[offset]!;
    offset += 1;
    const sizeInfo = readUnsignedLeb128(bytes, offset);
    if (!sizeInfo) return limits;
    offset = sizeInfo.nextOffset;
    const sectionEnd = offset + sizeInfo.value;
    if (sectionEnd > bytes.byteLength) return limits;

    if (sectionId === WASM_MEMORY_SECTION_ID) {
      const countInfo = readUnsignedLeb128(bytes, offset);
      if (!countInfo) return limits;
      let pos = countInfo.nextOffset;
      for (let i = 0; i < countInfo.value; i += 1) {
        if (pos >= sectionEnd) return limits;
        const flags = bytes[pos]!;
        pos += 1;
        const minInfo = readUnsignedLeb128(bytes, pos);
        if (!minInfo) return limits;
        pos = minInfo.nextOffset;
        let maxPages: number | undefined;
        if ((flags & 0x01) !== 0) {
          const maxInfo = readUnsignedLeb128(bytes, pos);
          if (!maxInfo) return limits;
          pos = maxInfo.nextOffset;
          maxPages = maxInfo.value;
        }
        limits.push({ minPages: minInfo.value, maxPages, shared: (flags & 0x02) !== 0 });
      }
      return limits;
    }
    offset = sectionEnd;
  }
  return limits;
}

function hasValidWasmHeader(bytes: Uint8Array): boolean {
  return bytes.byteLength >= WASM_HEADER.length && WASM_HEADER.every((expected, i) => bytes[i] === expected);
}

function toArrayBufferCopy(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function parseWasmArgs(rawArgs: readonly number[] | undefined, stringArgs: readonly string[], providerId: string): number[] {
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
      throw new SandboxError("INVALID_REQUEST", `args[${index}] must be a finite number for WASM execution`, { providerId });
    }
    return num;
  });
}

function formatError(err: unknown): string {
  return scrubSecrets(err instanceof Error ? err.message : String(err));
}

function normalizeOutput(value: unknown, maxBytes: number): { output: unknown; stdout: string } {
  if (value === undefined) return { output: undefined, stdout: "" };
  if (typeof value === "bigint") {
    const text = value.toString();
    return { output: text, stdout: text };
  }
  if (typeof value === "string") {
    const scrubbed = scrubSecrets(value, Math.max(maxBytes * 2, maxBytes + 4_096));
    return { output: scrubbed, stdout: scrubbed };
  }
  return { output: value, stdout: String(value) };
}

export class WasmSandboxProvider implements SandboxProvider {
  readonly id: string;
  readonly name: string;
  readonly capabilities: readonly SandboxCapability[] = ["wasm"];

  private readonly maxModuleBytes: number;
  private readonly maxMemoryBytes: number;
  private readonly defaultTimeoutMs: number;
  private readonly allowSharedMemory: boolean;
  private readonly allowedImports: Readonly<Record<string, Readonly<Record<string, WebAssembly.ImportValue>>>>;

  constructor(config: WasmSandboxConfig = {}) {
    this.id = config.id ?? WASM_PROVIDER_ID;
    this.name = config.name ?? "In-Runtime WebAssembly Sandbox";
    this.maxModuleBytes = config.maxModuleBytes ?? DEFAULT_MAX_WASM_MODULE_BYTES;
    this.maxMemoryBytes = config.maxMemoryBytes ?? DEFAULT_MAX_WASM_MEMORY_BYTES;
    this.defaultTimeoutMs = config.defaultTimeoutMs ?? DEFAULT_WASM_TIMEOUT_MS;
    this.allowSharedMemory = config.allowSharedMemory === true;
    this.allowedImports = config.allowedImports ?? Object.create(null);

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

  private getAllowedNamespace(namespace: string): Readonly<Record<string, WebAssembly.ImportValue>> | undefined {
    if (FORBIDDEN_OBJECT_KEYS.has(namespace)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(this.allowedImports, namespace)) return undefined;
    const ns = this.allowedImports[namespace];
    return isPlainObject(ns) ? (ns as Readonly<Record<string, WebAssembly.ImportValue>>) : undefined;
  }

  private resolveImports(
    compiled: WebAssembly.Module,
    requestedImports: WebAssembly.Imports | undefined,
    maxMemoryBytes: number,
  ): { imports: WebAssembly.Imports; memories: WebAssembly.Memory[] } {
    const resolved: WebAssembly.Imports = Object.create(null);
    const memories: WebAssembly.Memory[] = [];

    if (requestedImports !== undefined) {
      if (!isPlainObject(requestedImports)) {
        throw new SandboxError("IMPORT_REJECTED", "wasm.imports must be a plain object", { providerId: this.id });
      }
      for (const [namespace, entries] of Object.entries(requestedImports)) {
        const allowedNs = this.getAllowedNamespace(namespace);
        if (!allowedNs) {
          throw new SandboxError("IMPORT_REJECTED", `WASM import namespace "${namespace}" is not allowed`, { providerId: this.id });
        }
        if (!isPlainObject(entries)) {
          throw new SandboxError("IMPORT_REJECTED", `WASM import namespace "${namespace}" must be a plain object`, { providerId: this.id });
        }
        for (const name of Object.keys(entries)) {
          if (FORBIDDEN_OBJECT_KEYS.has(name) || !Object.prototype.hasOwnProperty.call(allowedNs, name)) {
            throw new SandboxError("IMPORT_REJECTED", `WASM import "${namespace}.${name}" is not allowed`, { providerId: this.id });
          }
        }
      }
    }

    for (const descriptor of WebAssembly.Module.imports(compiled)) {
      const allowedNs = this.getAllowedNamespace(descriptor.module);
      if (
        !allowedNs ||
        FORBIDDEN_OBJECT_KEYS.has(descriptor.name) ||
        !Object.prototype.hasOwnProperty.call(allowedNs, descriptor.name)
      ) {
        throw new SandboxError(
          "IMPORT_REJECTED",
          `WASM module requires disallowed import "${descriptor.module}.${descriptor.name}"`,
          { providerId: this.id },
        );
      }
      const value = allowedNs[descriptor.name]!;
      if (value instanceof WebAssembly.Memory) {
        this.assertMemoryWithinLimit(value, `Imported WASM memory "${descriptor.module}.${descriptor.name}"`, maxMemoryBytes);
        memories.push(value);
      }
      let bucket = resolved[descriptor.module];
      if (!bucket) {
        bucket = Object.create(null) as WebAssembly.ModuleImports;
        resolved[descriptor.module] = bucket;
      }
      bucket[descriptor.name] = value;
    }

    return { imports: resolved, memories };
  }

  private assertMemoryWithinLimit(memory: WebAssembly.Memory, label: string, maxMemoryBytes: number): void {
    if (memory.buffer.byteLength > maxMemoryBytes) {
      throw new SandboxError(
        "MEMORY_LIMIT_EXCEEDED",
        `${label} (${memory.buffer.byteLength} bytes) exceeds limit of ${maxMemoryBytes} bytes`,
        { providerId: this.id },
      );
    }
    if (!this.allowSharedMemory && typeof SharedArrayBuffer === "function" && memory.buffer instanceof SharedArrayBuffer) {
      throw new SandboxError("MEMORY_LIMIT_EXCEEDED", `${label} uses disallowed shared memory`, { providerId: this.id });
    }
  }

  private verifyMemories(instance: WebAssembly.Instance, importedMemories: WebAssembly.Memory[], maxMemoryBytes: number): void {
    for (const mem of importedMemories) {
      this.assertMemoryWithinLimit(mem, "Imported WASM memory", maxMemoryBytes);
    }
    for (const [name, exported] of Object.entries(instance.exports)) {
      if (exported instanceof WebAssembly.Memory) {
        this.assertMemoryWithinLimit(exported, `Exported WASM memory "${name}"`, maxMemoryBytes);
      }
    }
  }

  private checkDeclaredMemories(bytes: Uint8Array, maxMemoryBytes: number): void {
    for (const decl of readDeclaredMemoryLimits(bytes)) {
      if (decl.shared && !this.allowSharedMemory) {
        throw new SandboxError("MEMORY_LIMIT_EXCEEDED", "WASM module requests disallowed shared memory", { providerId: this.id });
      }
      const minBytes = decl.minPages * WASM_PAGE_SIZE_BYTES;
      if (minBytes > maxMemoryBytes) {
        throw new SandboxError(
          "MEMORY_LIMIT_EXCEEDED",
          `WASM module requests ${minBytes} bytes initial memory, exceeding limit of ${maxMemoryBytes} bytes`,
          { providerId: this.id },
        );
      }
      if (decl.maxPages !== undefined && decl.maxPages * WASM_PAGE_SIZE_BYTES > maxMemoryBytes) {
        throw new SandboxError(
          "MEMORY_LIMIT_EXCEEDED",
          `WASM module declares max memory of ${decl.maxPages * WASM_PAGE_SIZE_BYTES} bytes, exceeding limit of ${maxMemoryBytes} bytes`,
          { providerId: this.id },
        );
      }
    }
  }

  async execute(request: SandboxExecutionRequest): Promise<SandboxExecutionResult> {
    if (!this.isAvailable()) {
      throw new SandboxError("UNSUPPORTED_CAPABILITY", "WebAssembly API is not available in this runtime", { providerId: this.id });
    }

    const validated = validateExecutionRequest(request, { defaultTimeoutMs: this.defaultTimeoutMs });
    const maxModuleBytes = Math.min(validated.limits.maxModuleBytes ?? this.maxModuleBytes, this.maxModuleBytes);
    const maxMemoryBytes = Math.min(validated.limits.maxMemoryBytes ?? this.maxMemoryBytes, this.maxMemoryBytes);

    const wasm = request.wasm;
    const isPrecompiled = wasm?.module instanceof WebAssembly.Module;
    if (!wasm || (!isPrecompiled && !(wasm.module instanceof Uint8Array))) {
      throw new SandboxError("INVALID_REQUEST", "request.wasm.module must be a Uint8Array or WebAssembly.Module", { providerId: this.id });
    }

    if (!isPrecompiled) {
      const raw = wasm.module as Uint8Array;
      if (raw.byteLength === 0) throw new SandboxError("MODULE_INVALID", "WASM module bytes must not be empty", { providerId: this.id });
      if (raw.byteLength > maxModuleBytes) {
        throw new SandboxError("MODULE_TOO_LARGE", `WASM module (${raw.byteLength} bytes) exceeds limit of ${maxModuleBytes} bytes`, { providerId: this.id });
      }
      if (!hasValidWasmHeader(raw)) {
        throw new SandboxError("MODULE_INVALID", "WASM module does not have a valid binary header", { providerId: this.id });
      }
      this.checkDeclaredMemories(raw, maxMemoryBytes);
    }

    const numericArgs = parseWasmArgs(wasm.args, validated.args, this.id);
    const startedAt = Date.now();
    const makeResult = (
      status: SandboxExecutionResult["status"], exitCode: number | null, extra: Partial<SandboxExecutionResult> = {},
    ): SandboxExecutionResult =>
      boundExecutionResult(
        {
          providerId: this.id, executionId: validated.id, status, exitCode,
          stdout: "", stderr: "", stdoutTruncated: false, stderrTruncated: false,
          durationMs: Math.max(0, Date.now() - startedAt), ...extra,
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
      const finish = (result: SandboxExecutionResult) => { if (!settled) { settled = true; resolve(result); } };
      timer = setTimeout(() => {
        finish(makeResult("timed_out", null, { error: `WASM execution timed out after ${validated.limits.timeoutMs}ms` }));
      }, validated.limits.timeoutMs);
      if (validated.signal) {
        onAbort = () => finish(makeResult("cancelled", null, { error: "WASM execution was cancelled" }));
        validated.signal.addEventListener("abort", onAbort, { once: true });
      }

      (async () => {
        let compiled: WebAssembly.Module;
        if (isPrecompiled) {
          compiled = wasm.module as WebAssembly.Module;
        } else {
          try {
            compiled = await WebAssembly.compile(toArrayBufferCopy(wasm.module as Uint8Array));
          } catch (err) {
            const message = formatError(err);
            const code = CODEGEN_DISALLOWED_RE.test(message) ? "UNSUPPORTED_CAPABILITY" : "MODULE_INVALID";
            throw new SandboxError(
              code,
              code === "UNSUPPORTED_CAPABILITY"
                ? `Dynamic WASM compilation is disallowed in this runtime; pass a precompiled WebAssembly.Module (${message})`
                : `Failed to compile WASM module: ${message}`,
              { providerId: this.id },
            );
          }
        }
        if (settled) return;

        const { imports, memories } = this.resolveImports(compiled, wasm.imports, maxMemoryBytes);
        let instance: WebAssembly.Instance;
        try {
          instance = await WebAssembly.instantiate(compiled, imports);
        } catch (err) {
          throw new SandboxError("MODULE_INVALID", `Failed to instantiate WASM module: ${formatError(err)}`, { providerId: this.id });
        }
        if (settled) return;

        this.verifyMemories(instance, memories, maxMemoryBytes);
        const target = instance.exports[validated.command];
        if (typeof target !== "function") {
          throw new SandboxError("INVALID_REQUEST", `WASM export "${validated.command}" is not a callable function`, { providerId: this.id });
        }

        try {
          const rawOutput = target(...numericArgs);
          this.verifyMemories(instance, memories, maxMemoryBytes);
          const normalized = normalizeOutput(rawOutput, validated.limits.maxStdoutBytes);
          finish(makeResult("succeeded", 0, { stdout: normalized.stdout, output: normalized.output }));
        } catch (err) {
          if (err instanceof SandboxError) throw err;
          const message = formatError(err);
          finish(makeResult("failed", 1, { stderr: message, error: `WASM execution trapped: ${message}` }));
        }
      })().catch((err) => { if (!settled) { settled = true; reject(err); } });
    });

    try {
      return await outcome;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
      if (onAbort && validated.signal) validated.signal.removeEventListener("abort", onAbort);
    }
  }
}
