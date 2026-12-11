import { render } from "@opentui/solid";
import { OmniClient, textFromParts } from "@matrix-agent/client-sdk";
import { loadChatAttachments } from "./attachments.ts";
import { App } from "./App.tsx";
import { CLI_VERSION, type CliOptions, parseCliArgs, printHelp } from "./cli-args.ts";
import { DEFAULT_THEME_ID, THEMES } from "./theme.ts";

async function readStdinIfPiped(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function runHeadlessPipeMode(client: OmniClient, options: CliOptions, prompt: string) {
  const attachments = await loadChatAttachments(options.attachments);
  const session = options.sessionId
    ? (await client.getSession(options.sessionId)).session
    : await client.createSession({
        mode: options.mode,
        title: prompt.slice(0, 56),
        workspacePath: options.directory,
        modelTier: options.modelTier,
      });

  await new Promise<void>((resolve, reject) => {
    let wroteDelta = false;
    // The SSE client reconnects automatically; "connected" fires again on
    // every reconnect. Without a single-shot guard the whole prompt would be
    // re-sent (and re-queued server-side) once per reconnect cycle.
    let promptSent = false;
    let consecutiveErrors = 0;
    const MAX_SSE_ERRORS = 5;
    const stop = client.subscribeEvents(session.id, {
      onStateChange(state) {
        if (state === "connected") {
          consecutiveErrors = 0;
          if (!promptSent) {
            promptSent = true;
            void client
              .sendMessage(session.id, {
                content: prompt,
                platform: "cli",
                modelTier: options.modelTier,
                ...(attachments.length ? { attachments } : {}),
              })
              .catch((err) => {
                stop();
                reject(err);
              });
          }
        }
      },
      onError(err) {
        consecutiveErrors += 1;
        const isClientHttpError = /HTTP 4\d\d\b/.test(err.message);
        if (isClientHttpError || consecutiveErrors >= MAX_SSE_ERRORS) {
          stop();
          reject(err);
        }
      },
      onEvent(event) {
        if (
          event.type === "message.part.delta" &&
          event.payload.kind === "text" &&
          event.payload.delta
        ) {
          wroteDelta = true;
          process.stdout.write(event.payload.delta);
        } else if (event.type === "message.completed") {
          // Deltas can be missed on reconnect; the completed message's parts
          // are the authoritative fallback so pipe mode never emits an empty answer.
          const content = textFromParts(event.payload.parts ?? []);
          if (!wroteDelta && content) {
            process.stdout.write(content);
          }
          process.stdout.write("\n");
          if (event.payload.error) {
            stop();
            reject(new Error(event.payload.error.message));
            return;
          }
          stop();
          resolve();
        } else if (event.type === "approval.requested") {
          const msg = `Interactive approval required for tool "${event.payload.request.toolName}" — cannot proceed in headless pipe mode.`;
          process.stderr.write(`\n[Matrix Agent] ${msg}\n`);
          stop();
          reject(new Error(msg));
        } else if (event.type === "form.requested") {
          const msg = `Interactive question "${event.payload.form.title}" requires user input — cannot proceed in headless pipe mode.`;
          process.stderr.write(`\n[Matrix Agent] ${msg}\n`);
          stop();
          reject(new Error(msg));
        } else if (event.type === "error") {
          process.stderr.write(`\n[Matrix Agent error] ${event.payload.message}\n`);
          stop();
          reject(new Error(event.payload.message));
        }
      },
    });
  });
}

async function main() {
  const options = parseCliArgs(process.argv.slice(2));

  if (options.showHelp) {
    printHelp();
    process.exit(0);
  }

  if (options.showVersion) {
    console.log(`Matrix Agent cli v${CLI_VERSION}`);
    process.exit(0);
  }

  const client = new OmniClient({
    baseUrl: options.url,
    authToken: options.authToken,
  });

  const pipedStdin = await readStdinIfPiped();
  if (options.pipe || pipedStdin.length > 0) {
    const combinedPrompt = [options.initialPrompt, pipedStdin].filter(Boolean).join("\n\n").trim();
    if (!combinedPrompt) {
      console.error("✗ Pipe mode requires a prompt argument or piped stdin.");
      process.exit(1);
    }
    try {
      await runHeadlessPipeMode(client, options, combinedPrompt);
      process.exit(0);
    } catch (err) {
      console.error(`✗ ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    }
  }

  const initialTheme =
    (options.theme && THEMES[options.theme.toLowerCase()]) || THEMES[DEFAULT_THEME_ID]!;

  try {
    await render(() => <App client={client} options={options} />, {
      targetFps: 60,
      gatherStats: false,
      exitOnCtrlC: false,
      useKittyKeyboard: {},
      autoFocus: false,
      openConsoleOnError: false,
      useMouse: true,
      backgroundColor: initialTheme.bg,
      selectionBg: "#1e3a5f",
      selectionFg: "#f8fafc",
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.error(`\x1b[31m✗ [Matrix Agent CLI] 启动失败:\x1b[0m ${message}`);
    process.exit(1);
  }
}

void main();
