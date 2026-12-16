import {
  MastraClient,
  MastraClientError,
  RequestContext as MastraRequestContext,
  createTool as createMastraClientTool,
} from "@mastra/client-js";
import { NATIVE_API, type FetchLike } from "./http.ts";

export {
  MastraClient,
  MastraClientError,
  MastraRequestContext,
  createMastraClientTool,
};

/**
 * Creates a typed official `@mastra/client-js` `MastraClient` pre-configured
 * for Matrix Agent's `@mastra/hono` MastraServer endpoint (`/api/mastra`).
 */
export function createMatrixMastraClient(options: {
  baseUrl: string;
  authToken?: string;
  apiPrefix?: string;
  fetch?: FetchLike;
}): MastraClient {
  const cleanBase = options.baseUrl.replace(/\/+$/, "");
  return new MastraClient({
    baseUrl: cleanBase,
    apiPrefix: options.apiPrefix ?? NATIVE_API,
    ...(options.fetch ? { fetch: options.fetch as typeof fetch } : {}),
    ...(options.authToken
      ? {
          headers: {
            Authorization: `Bearer ${options.authToken}`,
          },
        }
      : {}),
  });
}
