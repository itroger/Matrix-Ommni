import { timingSafeEqual } from "node:crypto";
import {
  type IMastraAuthProvider,
  type IUserProvider,
  MastraAuthProvider,
  type MastraAuthRequest,
  type MastraUser,
  normalizeMastraUser,
} from "@mastra/core/auth";
import type { CoreConfig } from "@matrix-agent/core-infra";

export {
  type IMastraAuthProvider,
  MastraAuthProvider,
  type MastraAuthRequest,
  type MastraUser,
  normalizeMastraUser,
};

export interface MatrixAuthenticatedUser extends MastraUser {
  id: string;
  name: string;
  role: "admin" | "operator" | "agent";
  authSource: "local-bearer" | "custom-token" | "loopback-anonymous";
  scopes: string[];
}

export interface MatrixMastraAuthOptions {
  /** Expected local bearer token (from OMNI_AUTH_TOKEN or macOS Keychain). */
  token?: string;
  /** Whether bearer authentication is enforced. */
  enabled?: boolean;
  /** Resource ID mapped to the authenticated local operator. */
  resourceId?: string;
  /** Paths exempted from authentication (e.g. health, /.well-known/agent-card.json). */
  publicPaths?: string[];
  /** Paths protected by MastraServer native auth (defaults to `/api/*` + configured API prefix). */
  protectedPaths?: string[];
  /** Optional additional static tokens mapped to user identities. */
  extraTokens?: Record<string, Omit<MatrixAuthenticatedUser, "authSource">>;
}

function safeTokenEqual(actual: string, expected: string): boolean {
  const actualBuf = Buffer.from(actual, "utf8");
  const expectedBuf = Buffer.from(expected, "utf8");
  if (actualBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(actualBuf, expectedBuf);
}

/**
 * Mastra native Auth Provider (`@mastra/core/auth` `MastraAuthProvider`) unifying
 * Matrix Agent's local Bearer token security boundary with `@mastra/hono`,
 * Mastra Studio, and `DynamicArgument` user context propagation (`toMastraUser`
 * + `mapUserToResourceId`).
 */
export class MatrixMastraAuthProvider
  extends MastraAuthProvider<MatrixAuthenticatedUser>
  implements Pick<IUserProvider, "getCurrentUser">
{
  private readonly expectedToken: string;
  private readonly enabled: boolean;
  private readonly resourceId: string;
  private readonly extraTokens: Map<string, Omit<MatrixAuthenticatedUser, "authSource">>;

  constructor(options: MatrixMastraAuthOptions = {}) {
    super({
      name: "matrix-local-auth",
      ...(options.protectedPaths?.length ? { protected: options.protectedPaths } : {}),
      public: options.publicPaths ?? ["/health", "/.well-known/agent-card.json"],
    });
    this.expectedToken = options.token?.trim() ?? "";
    this.enabled = Boolean(options.enabled && this.expectedToken.length > 0);
    this.resourceId = options.resourceId ?? "matrix-chat";
    this.extraTokens = new Map(Object.entries(options.extraTokens ?? {}));
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  /**
   * Checks whether `pathname` matches one of the configured `public` paths
   * (exact match or RegExp match, avoiding overly permissive suffix matching).
   */
  isPublicPath(pathname: string, apiPrefix = ""): boolean {
    const normalizedPrefix = apiPrefix.replace(/\/+$/, "");
    const entries = this.public ?? [];
    for (const rule of entries) {
      if (typeof rule === "string") {
        if (pathname === rule) return true;
        if (normalizedPrefix && pathname === `${normalizedPrefix}${rule}`) return true;
      } else if (rule instanceof RegExp) {
        if (rule.test(pathname)) return true;
      } else if (Array.isArray(rule) && typeof rule[0] === "string") {
        if (pathname === rule[0]) return true;
        if (normalizedPrefix && pathname === `${normalizedPrefix}${rule[0]}`) return true;
      }
    }
    return false;
  }

  /**
   * Synchronous token verification used by WebSocket upgrades so WS auth
   * honors the same primary token, `extraTokens`, and enabled flag as HTTP.
   */
  verifyTokenSync(rawToken: string): boolean {
    if (!this.enabled) return true;
    const clean = rawToken.replace(/^Bearer\s+/i, "").trim();
    if (!clean) return false;
    if (safeTokenEqual(clean, this.expectedToken)) return true;
    for (const extraToken of this.extraTokens.keys()) {
      if (safeTokenEqual(clean, extraToken)) return true;
    }
    return false;
  }

  // Studio discovers the signed-in user through Mastra's public auth/capabilities route.
  async getCurrentUser(request: Request) {
    const header = request.headers.get("authorization");
    if (!header || !/^Bearer\s+/i.test(header)) return null;
    const user = await this.authenticateToken(header, request);
    return user && this.authorizeUser(user, request) ? this.toMastraUser(user) : null;
  }

  override async authenticateToken(
    token: string,
    _request: MastraAuthRequest,
  ): Promise<MatrixAuthenticatedUser | null> {
    const clean = token.replace(/^Bearer\s+/i, "").trim();

    if (!this.enabled) {
      return {
        id: this.resourceId,
        name: "Matrix Local Operator",
        role: "admin",
        authSource: "loopback-anonymous",
        scopes: ["*"],
      };
    }

    if (!clean) return null;

    if (safeTokenEqual(clean, this.expectedToken)) {
      return {
        id: this.resourceId,
        name: "Matrix Local Operator",
        role: "admin",
        authSource: "local-bearer",
        scopes: ["*"],
      };
    }

    for (const [candidate, user] of this.extraTokens.entries()) {
      if (safeTokenEqual(clean, candidate)) {
        return {
          ...user,
          authSource: "custom-token",
        };
      }
    }

    return null;
  }

  override authorizeUser(user: MatrixAuthenticatedUser, _request: MastraAuthRequest): boolean {
    return Boolean(user && typeof user.id === "string" && user.id.length > 0);
  }

  override mapUserToResourceId = (user: MatrixAuthenticatedUser): string => {
    return user.id || this.resourceId;
  };

  toMastraUser(user: MatrixAuthenticatedUser): MastraUser {
    return normalizeMastraUser({
      id: user.id,
      name: user.name,
      email: user.email,
      avatarUrl: user.avatarUrl,
      role: user.role,
    });
  }

  getStatus() {
    return {
      provider: this.name ?? "matrix-local-auth",
      engine: "@mastra/core/auth",
      enabled: this.enabled,
      resourceId: this.resourceId,
      publicPaths: this.public ?? [],
      extraTokenCount: this.extraTokens.size,
    };
  }
}

export function createMatrixMastraAuth(params: {
  config: CoreConfig;
  token?: string;
  tokenPersisted?: boolean;
}): MatrixMastraAuthProvider {
  const token = params.token ?? params.config.OMNI_AUTH_TOKEN ?? "";
  const enabled =
    params.config.MASTRA_AUTH_ENABLED &&
    Boolean(params.tokenPersisted ?? token.trim().length > 0) &&
    token.trim().length > 0;

  const normalizedPrefix = params.config.MASTRA_API_PREFIX.replace(/\/+$/, "");
  const protectedPaths = Array.from(
    new Set(["/api/*", ...(normalizedPrefix ? [normalizedPrefix, `${normalizedPrefix}/*`] : [])]),
  );

  return new MatrixMastraAuthProvider({
    token,
    enabled,
    resourceId: params.config.MEMORY_RESOURCE_ID,
    publicPaths: params.config.MASTRA_AUTH_PUBLIC_PATHS,
    protectedPaths,
  });
}
