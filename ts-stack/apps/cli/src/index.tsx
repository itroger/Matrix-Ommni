import { render } from "@opentui/solid";
import { OmniClient } from "@matrix-agent/client-sdk";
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
  const session = options.sessionId
    ? (await client.getSession(options.sessionId)).session
    : await client.createSession({
        mode: options.mode,
        title: prompt.slice(0, 56),
        workspacePath: options.directory,
        modelTier: options.modelTier,
      });

  await new Promise<void>((resolve, reject) => {
    const stop = client.subscribeEvents(session.id, {
      onStateChange(state) {
        if (state === "connected") {
          void client
            .sendMessage(session.id, {
              content: prompt,
              platform: "cli",
              modelTier: options.modelTier,
            })
            .catch((err) => {
              stop();
              reject(err);
            });
        }
      },
      onEvent(event) {
        if (event.type === "message.delta") {
          process.stdout.write(event.payload.delta);
        } else if (event.type === "message.completed") {
          process.stdout.write("\n");
          stop();
          resolve();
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
