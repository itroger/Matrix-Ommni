import type { ModelRouter } from "@matrix-agent/core-infra";
import type { SendMessageRequest, Session } from "@matrix-agent/shared-types";

export async function resolveTurnModel(
  router: Pick<ModelRouter, "resolve" | "resolveVision" | "checkLocalVLMHealth">,
  session: Session,
  input: SendMessageRequest,
) {
  const pupAutoImage = session.mode === "chat" && input.turnMode === "image";
  const tier = pupAutoImage ? "local" : (input.modelTier ?? session.modelTier);
  let resolved = pupAutoImage
    ? router.resolveVision()
    : router.resolve(tier, session.mode, input.localModelId);
  const media = input.attachments?.some((file) => /^(image|audio)\//i.test(file.mime));
  if (media && resolved.provider === "mlx" && (await router.checkLocalVLMHealth()).ok) {
    resolved = router.resolveVision();
  }
  return { tier, resolved, pupAutoImage };
}
