import {
  createTool as createMastraClientTool,
  MastraClient,
  MastraClientError,
  RequestContext as MastraRequestContext,
} from "@mastra/client-js";
import { type FetchLike, NATIVE_API } from "./http.ts";

export { createMastraClientTool, MastraClient, MastraClientError, MastraRequestContext };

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
