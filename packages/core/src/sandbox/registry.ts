import {
  GITHUB_ACTIONS_PROVIDER_ID,
  GitHubActionsSandboxProvider,
} from "./github-actions";
import type { GitHubActionsSandboxConfig } from "./github-actions";
import { SandboxError } from "./types";
import type {
  SandboxCapability,
  SandboxExecutionRequest,
  SandboxExecutionResult,
  SandboxProvider,
} from "./types";
import { WasmSandboxProvider } from "./wasm";
import type { WasmSandboxConfig } from "./wasm";

export interface RegisterProviderOptions {
  setDefault?: boolean;
  replace?: boolean;
}

export interface ExecuteOptions {
  providerId?: string;
  requiredCapability?: SandboxCapability;
}

export interface DefaultSandboxRegistryOptions {
  githubActions?: GitHubActionsSandboxConfig;
  wasm?: WasmSandboxConfig | false;
  additionalProviders?: readonly SandboxProvider[];
  defaultProviderId?: string;
}

export class SandboxRegistry {
  private readonly providers = new Map<string, SandboxProvider>();
  private defaultProviderId?: string;

  register(
    provider: SandboxProvider,
    options: RegisterProviderOptions = {},
  ): this {
    if (!provider || typeof provider.id !== "string" || provider.id.trim().length === 0) {
      throw new SandboxError(
        "INVALID_REQUEST",
        "Sandbox provider must define a non-empty string id",
      );
    }

    if (this.providers.has(provider.id) && !options.replace) {
      throw new SandboxError(
        "INVALID_REQUEST",
        `Sandbox provider "${provider.id}" is already registered`,
        { providerId: provider.id },
      );
    }

    this.providers.set(provider.id, provider);
    if (options.setDefault) {
      this.defaultProviderId = provider.id;
    }
    return this;
  }

  unregister(id: string): boolean {
    const removed = this.providers.delete(id);
    if (removed && this.defaultProviderId === id) {
      this.defaultProviderId = undefined;
    }
    return removed;
  }

  has(id: string): boolean {
    return this.providers.has(id);
  }

  get(id: string): SandboxProvider | undefined {
    return this.providers.get(id);
  }

  require(id: string): SandboxProvider {
    const provider = this.providers.get(id);
    if (!provider) {
      throw new SandboxError(
        "PROVIDER_NOT_FOUND",
        `Sandbox provider "${id}" is not registered`,
        { providerId: id },
      );
    }
    return provider;
  }

  list(): SandboxProvider[] {
    return [...this.providers.values()];
  }

  setDefault(id: string): this {
    this.require(id);
    this.defaultProviderId = id;
    return this;
  }

  getDefaultId(): string | undefined {
    return this.defaultProviderId;
  }

  getDefault(): SandboxProvider | undefined {
    return this.defaultProviderId
      ? this.providers.get(this.defaultProviderId)
      : undefined;
  }

  findByCapability(capability: SandboxCapability): SandboxProvider[] {
    return this.list().filter((provider) =>
      provider.capabilities.includes(capability),
    );
  }

  async execute(
    request: SandboxExecutionRequest,
    options: ExecuteOptions = {},
  ): Promise<SandboxExecutionResult> {
    const targetId = options.providerId ?? this.defaultProviderId;
    if (!targetId) {
      throw new SandboxError(
        "PROVIDER_NOT_FOUND",
        "No default sandbox provider is configured",
      );
    }

    const provider = this.require(targetId);

    if (
      options.requiredCapability &&
      !provider.capabilities.includes(options.requiredCapability)
    ) {
      throw new SandboxError(
        "UNSUPPORTED_CAPABILITY",
        `Sandbox provider "${provider.id}" does not support capability "${options.requiredCapability}"`,
        { providerId: provider.id },
      );
    }

    const available = await provider.isAvailable();
    if (!available) {
      throw new SandboxError(
        "UNSUPPORTED_CAPABILITY",
        `Sandbox provider "${provider.id}" is not available`,
        { providerId: provider.id },
      );
    }

    return provider.execute(request);
  }
}

/**
 * Builds a registry with free-by-default providers:
 * - GitHub Actions (default whenever configured)
 * - In-runtime WebAssembly (optional, enabled unless explicitly set to `false`)
 * - Any operator-supplied external/paid providers (Cloudflare Containers, E2B, etc.)
 */
export function createDefaultSandboxRegistry(
  options: DefaultSandboxRegistryOptions = {},
): SandboxRegistry {
  const registry = new SandboxRegistry();

  if (options.githubActions) {
    const ghProvider = new GitHubActionsSandboxProvider(options.githubActions);
    registry.register(ghProvider, {
      setDefault: ghProvider.id === GITHUB_ACTIONS_PROVIDER_ID || !options.defaultProviderId,
    });
  }

  if (options.wasm !== false) {
    registry.register(new WasmSandboxProvider(options.wasm));
  }

  if (options.additionalProviders) {
    for (const provider of options.additionalProviders) {
      registry.register(provider);
    }
  }

  if (options.defaultProviderId) {
    registry.setDefault(options.defaultProviderId);
  }

  return registry;
}
