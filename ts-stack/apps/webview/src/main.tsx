/**
 * main.tsx — WKWebView render bundle bootstrap.
 *
 * Boot order matters:
 * 1. Resolve the initial theme BEFORE React renders: the Swift bridge
 *    injects `document.documentElement.dataset.bridgeTheme` + the
 *    `--native-font-size` variable via a WKUserScript at documentStart, so we
 *    can apply the `dark` class with zero flash. In a plain browser we fall
 *    back to `prefers-color-scheme`.
 * 2. Create the scroll container FIRST — SmartScroller must bind to the
 *    element that actually scrolls — then mount React inside it and install
 *    `window.NativeBridge`. From this point Swift can push commands at any
 *    time; until the JS `ready` event arrives, the native side buffers
 *    everything.
 * 3. When NOT native-hosted (vite dev in a browser), seed a demo stream so
 *    the bundle is fully previewable during development.
 */

import { installNativeBridge, isNativeHosted } from "@matrix-agent/markdown-renderer";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { seedDemoStream } from "./demo.ts";
import "./styles.css";

// -- 1. pre-paint theme bootstrap ------------------------------------------
(() => {
  const injected = document.documentElement.dataset.bridgeTheme;
  const dark =
    injected === "dark" ||
    (injected === undefined &&
      window.matchMedia?.("(prefers-color-scheme: dark)").matches === true);
  document.documentElement.classList.toggle("dark", dark);
})();

// -- 2. scroll container → bridge → React ----------------------------------

const host = document.getElementById("root");
if (!host) throw new Error("#root missing in index.html");

const scroll = document.createElement("div");
scroll.className = "h-screen overflow-y-auto overscroll-contain";
host.appendChild(scroll);

const bridge = installNativeBridge(scroll);
createRoot(scroll).render(<App bridge={bridge} />);

// -- 3. browser dev preview: fake a streaming session -----------------------

if (!isNativeHosted()) {
  seedDemoStream(bridge);
}
