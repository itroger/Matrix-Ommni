import type {
  LanguageModelV4,
  LanguageModelV4CallOptions,
  LanguageModelV4StreamPart,
} from "@ai-sdk/provider";
import { wrapLanguageModel } from "ai";
import type { MLXEnqueueOptions, MLXSerialQueue, QueuePriority } from "./mlx-queue.ts";
import { estimatedMemoryMb } from "./model-registry.ts";

export interface MlxGuardedModelOptions {
  queue: MLXSerialQueue;
  model: LanguageModelV4;
  /** Label prefix used in queue snapshots/logs, e.g. `mlx:<modelId>`. */
  label: string;
  priority: QueuePriority;
  workload: NonNullable<MLXEnqueueOptions["workload"]>;
  /**
   * Runs inside the hardware lock right before the model request is sent, so
   * swapping weights on a single-model server is serialized with inference.
   */
  prepare?: (signal?: AbortSignal) => Promise<void>;
}

type StreamResult = Awaited<ReturnType<LanguageModelV4["doStream"]>>;

/**
 * Wraps a local MLX `LanguageModelV4` with the shared `MLXSerialQueue` at the
 * actual inference boundary (one `doGenerate` / streamed completion), instead
 * of holding the lock for a whole Mastra turn.
 *
 * Why this exists (Mastra cannot provide local unified-memory scheduling):
 * Apple Silicon MLX servers share one GPU/unified-memory budget across text,
 * VLM, embedding, image generation and background workloads. AI SDK model
 * middleware is the narrowest native boundary where we can acquire the lock
 * before inference, keep it until the generation stream finishes, and release
 * it during tool execution and user-approval waits.
 */
export function createMlxGuardedLanguageModel(options: MlxGuardedModelOptions): LanguageModelV4 {
  const { queue, model, label, priority, workload, prepare } = options;
  let sequence = 0;

  const runInsideLock = async <T>(
    kind: "generate" | "stream",
    signal: AbortSignal | undefined,
    fn: (signal?: AbortSignal) => PromiseLike<T>,
  ): Promise<T> => {
    const callLabel = `${label}:${kind}#${++sequence}`;
    return queue.enqueue(
      callLabel,
      async () => {
        signal?.throwIfAborted();
        await prepare?.(signal);
        signal?.throwIfAborted();
        return await fn(signal);
      },
      { priority, workload, signal, estimatedMemoryMb: estimatedMemoryMb(workload, model.modelId) },
    );
  };

  return wrapLanguageModel({
    model,
    middleware: {
      wrapGenerate: async ({
        doGenerate,
        params,
      }: {
        doGenerate: () => ReturnType<LanguageModelV4["doGenerate"]>;
        params: LanguageModelV4CallOptions;
      }) => runInsideLock("generate", params.abortSignal, () => doGenerate()),

      wrapStream: async ({
        doStream,
        params,
      }: {
        doStream: () => ReturnType<LanguageModelV4["doStream"]>;
        params: LanguageModelV4CallOptions;
      }): Promise<StreamResult> => {
        const signal = params.abortSignal;
        if (signal?.aborted) {
          throw signal.reason ?? new Error("MLX inference aborted before start");
        }

        const callLabel = `${label}:stream#${++sequence}`;
        let releaseStream!: () => void;
        const streamFinished = new Promise<void>((resolve) => {
          releaseStream = resolve;
        });
        let released = false;
        const releaseOnce = () => {
          if (released) return;
          released = true;
          releaseStream();
        };

        let resultSettled = false;
        let resolveResult!: (result: StreamResult) => void;
        let rejectResult!: (reason?: unknown) => void;
        const resultReady = new Promise<StreamResult>((resolve, reject) => {
          resolveResult = resolve;
          rejectResult = reject;
        });

        // The queue callback stays pending until the stream is fully consumed
        // (or cancelled), so the lock spans real GPU inference only.
        const queuedRun = queue.enqueue(
          callLabel,
          async () => {
            signal?.throwIfAborted();
            await prepare?.(signal);
            signal?.throwIfAborted();
            const result = await doStream();
            if (!resultSettled) {
              resultSettled = true;
              resolveResult(result);
            }
            await streamFinished;
            return result;
          },
          {
            priority,
            workload,
            signal,
            estimatedMemoryMb: estimatedMemoryMb(workload, model.modelId),
          },
        );
        // Observe rejections so queue timeout/abort before start cannot become
        // an unhandled rejection, and propagate them to the model caller.
        void queuedRun.catch((err) => {
          if (!resultSettled) {
            resultSettled = true;
            releaseOnce();
            rejectResult(err);
          }
        });

        let result: StreamResult;
        try {
          result = await resultReady;
        } catch (err) {
          releaseOnce();
          throw err;
        }

        const reader = result.stream.getReader();
        let closed = false;
        const finish = () => {
          if (closed) return;
          closed = true;
          signal?.removeEventListener("abort", onAbort);
          releaseOnce();
        };
        const onAbort = () => {
          void reader
            .cancel(signal?.reason)
            .catch(() => {})
            .finally(finish);
        };

        if (signal?.aborted) {
          onAbort();
        } else {
          signal?.addEventListener("abort", onAbort, { once: true });
        }

        const stream = new ReadableStream<LanguageModelV4StreamPart>({
          async pull(controller) {
            try {
              const { done, value } = await reader.read();
              if (done) {
                // Wait for the queue task to release the hardware slot before
                // signalling stream completion to the caller.
                finish();
                await queuedRun.then(
                  () => {},
                  () => {},
                );
                controller.close();
                return;
              }
              controller.enqueue(value);
            } catch (err) {
              controller.error(err);
              finish();
            }
          },
          async cancel(reason) {
            try {
              await reader.cancel(reason);
            } catch {
              // Cancellation is best-effort; always release the hardware lock.
            } finally {
              finish();
              await queuedRun.then(
                () => {},
                () => {},
              );
            }
          },
        });

        return { ...result, stream };
      },
    },
  });
}
