import type { IDeployer } from "@mastra/core/deployer";
import { CloudflareDeployer } from "@mastra/deployer-cloudflare";
import { NetlifyDeployer } from "@mastra/deployer-netlify";
import { VercelDeployer } from "@mastra/deployer-vercel";
import type { CoreConfig } from "@matrix-agent/core-infra";

export type MastraDeployerKind = CoreConfig["MASTRA_DEPLOYER"];

export interface MastraDeployerInfo {
  kind: MastraDeployerKind;
  configured: boolean;
  className: string | null;
  runtime: "self-hosted-hono" | "vercel" | "cloudflare" | "netlify";
  options: Record<string, unknown>;
}

/**
 * Resolves the configured `@mastra/deployer-*` instance from `CoreConfig`.
 *
 * Matrix Agent runs a self-built Bun + Hono server by default (`MASTRA_DEPLOYER=none`),
 * where Mastra routes are mounted via `@mastra/hono` (`MastraServer`). When packaging
 * the Mastra runtime for external serverless/edge platforms via `mastra build`, set
 * `MASTRA_DEPLOYER=vercel|cloudflare|netlify` to attach the corresponding official deployer.
 */
export function createMastraDeployer(config: CoreConfig): IDeployer | undefined {
  switch (config.MASTRA_DEPLOYER) {
    case "vercel":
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

    case "cloudflare":
      return new CloudflareDeployer({
        name: config.MASTRA_DEPLOYER_CLOUDFLARE_NAME,
        compatibility_date: config.MASTRA_DEPLOYER_CLOUDFLARE_COMPATIBILITY_DATE,
      });

    case "netlify":
      return new NetlifyDeployer({
        target: config.MASTRA_DEPLOYER_NETLIFY_TARGET,
      });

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
