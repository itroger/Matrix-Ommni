import type { IDeployer } from "@mastra/core/deployer";
import type { CoreConfig } from "@matrix-agent/core-infra";

export type MastraDeployerKind = CoreConfig["MASTRA_DEPLOYER"];

export interface MastraDeployerInfo {
  kind: MastraDeployerKind;
  configured: boolean;
  className: string | null;
  runtime: "self-hosted-hono" | "vercel" | "cloudflare" | "netlify";
  options: Record<string, unknown>;
}

async function loadOptionalDeployerPackage<T>(
  packageName: string,
  kind: string,
  loader: () => Promise<T>,
): Promise<T> {
  try {
    return await loader();
  } catch (error) {
    throw new Error(
      `MASTRA_DEPLOYER=${kind} requires the optional package "${packageName}". ` +
        `Install it explicitly (for example: bun add ${packageName}) or set MASTRA_DEPLOYER=none for self-hosted Bun + Hono.`,
      { cause: error },
    );
  }
}

/**
 * Lazily resolves the configured `@mastra/deployer-*` instance from `CoreConfig`
 * via dynamic ESM `import()`. The cloud deployer packages are declared as
 * `optionalDependencies` so default local installs/builds never require them.
 *
 * Matrix Agent runs a self-built Bun + Hono server by default (`MASTRA_DEPLOYER=none`),
 * where Mastra routes are mounted via `@mastra/hono` (`MastraServer`). Cloud
 * deployers are NEVER imported during default local startup; they are loaded on
 * demand only when `MASTRA_DEPLOYER=vercel|cloudflare|netlify`.
 */
export async function createMastraDeployer(config: CoreConfig): Promise<IDeployer | undefined> {
  switch (config.MASTRA_DEPLOYER) {
    case "vercel": {
      const { VercelDeployer } = await loadOptionalDeployerPackage(
        "@mastra/deployer-vercel",
        "vercel",
        () => import("@mastra/deployer-vercel"),
      );
      return new VercelDeployer({
        ...(config.MASTRA_DEPLOYER_VERCEL_MAX_DURATION !== undefined
          ? { maxDuration: config.MASTRA_DEPLOYER_VERCEL_MAX_DURATION }
          : {}),
        ...(config.MASTRA_DEPLOYER_VERCEL_MEMORY !== undefined
          ? { memory: config.MASTRA_DEPLOYER_VERCEL_MEMORY }
          : {}),
        ...(config.MASTRA_DEPLOYER_VERCEL_REGIONS.length > 0
          ? { regions: config.MASTRA_DEPLOYER_VERCEL_REGIONS }
          : {}),
        studio: config.MASTRA_DEPLOYER_VERCEL_STUDIO,
      });
    }

    case "cloudflare": {
      const { CloudflareDeployer } = await loadOptionalDeployerPackage(
        "@mastra/deployer-cloudflare",
        "cloudflare",
        () => import("@mastra/deployer-cloudflare"),
      );
      return new CloudflareDeployer({
        name: config.MASTRA_DEPLOYER_CLOUDFLARE_NAME,
        compatibility_date: config.MASTRA_DEPLOYER_CLOUDFLARE_COMPATIBILITY_DATE,
      });
    }

    case "netlify": {
      const { NetlifyDeployer } = await loadOptionalDeployerPackage(
        "@mastra/deployer-netlify",
        "netlify",
        () => import("@mastra/deployer-netlify"),
      );
      return new NetlifyDeployer({
        target: config.MASTRA_DEPLOYER_NETLIFY_TARGET,
      });
    }

    case "none":
    default:
      return undefined;
  }
}

/**
 * Returns serializable metadata describing the active deployer configuration
 * for health / diagnostics / Studio status endpoints.
 */
export function describeMastraDeployer(config: CoreConfig): MastraDeployerInfo {
  switch (config.MASTRA_DEPLOYER) {
    case "vercel":
      return {
        kind: "vercel",
        configured: true,
        className: "VercelDeployer",
        runtime: "vercel",
        options: {
          maxDuration: config.MASTRA_DEPLOYER_VERCEL_MAX_DURATION ?? null,
          memory: config.MASTRA_DEPLOYER_VERCEL_MEMORY ?? null,
          regions: config.MASTRA_DEPLOYER_VERCEL_REGIONS,
          studio: config.MASTRA_DEPLOYER_VERCEL_STUDIO,
        },
      };

    case "cloudflare":
      return {
        kind: "cloudflare",
        configured: true,
        className: "CloudflareDeployer",
        runtime: "cloudflare",
        options: {
          name: config.MASTRA_DEPLOYER_CLOUDFLARE_NAME,
          compatibility_date: config.MASTRA_DEPLOYER_CLOUDFLARE_COMPATIBILITY_DATE,
        },
      };

    case "netlify":
      return {
        kind: "netlify",
        configured: true,
        className: "NetlifyDeployer",
        runtime: "netlify",
        options: {
          target: config.MASTRA_DEPLOYER_NETLIFY_TARGET,
        },
      };

    case "none":
    default:
      return {
        kind: "none",
        configured: false,
        className: null,
        runtime: "self-hosted-hono",
        options: {
          adapter: "@mastra/hono",
          apiPrefix: config.MASTRA_API_PREFIX,
        },
      };
  }
}
