import type { MatrixPostgresStore } from "@matrix-agent/core-infra";
import { PushDeviceTokenRequestSchema } from "@matrix-agent/shared-types";
import type { Hono } from "hono";

export interface PushRoutesDeps {
  store: MatrixPostgresStore;
}

/**
 * APNs device-token registration for iOS clients.
 *
 * The iOS app registers its APNs device token (and, when a push-backed Live
 * Activity is running, the ActivityKit push token) right after
 * `didRegisterForRemoteNotificationsWithDeviceToken`. The agent server then
 * delivers approval events over APNs while the app is suspended — the SSE
 * stream only lives in the foreground.
 *
 * The route lives under the dynamic `basePath` prefix (default
 * `/api/mastra/matrix`, derived from `MASTRA_API_PREFIX`), which is still
 * under `/api/*`, so the global bearer-token guard in `app.ts` covers it.
 */
export function registerPushRoutes(app: Hono, basePath: string, deps: PushRoutesDeps): void {
  app.post(`${basePath}/push/device-token`, async (c) => {
    let rawBody: unknown;
    try {
      rawBody = await c.req.json();
    } catch {
      return c.json({ error: "Invalid JSON body" }, 400);
    }
    const parsed = PushDeviceTokenRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return c.json(
        { error: "Invalid push token registration", details: parsed.error.flatten() },
        400,
      );
    }

    const device = await deps.store.upsertPushDevice({
      platform: parsed.data.platform,
      deviceToken: parsed.data.deviceToken.toLowerCase(),
      // undefined keeps the stored token, null clears it, otherwise lowercase.
      liveActivityToken:
        parsed.data.liveActivityToken?.toLowerCase() ?? parsed.data.liveActivityToken,
    });

    return c.json({ registered: true, device });
  });
}
