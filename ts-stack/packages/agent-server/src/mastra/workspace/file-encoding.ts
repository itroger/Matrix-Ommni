const utf8Decoder = new TextDecoder("utf-8", { fatal: true });

/**
 * Encodes raw file bytes into
 * UTF-8 text when valid and NUL-free, otherwise base64.
 */
export function encodeBytesForJson(bytes: Uint8Array): {
  content: string;
  encoding: "utf8" | "base64";
  sizeBytes: number;
} {
  const sizeBytes = bytes.byteLength;
  if (!bytes.includes(0)) {
    try {
      const text = utf8Decoder.decode(bytes);
      return { content: text, encoding: "utf8", sizeBytes };
    } catch {
      // Fall through to base64 for non-UTF-8 binary payloads.
    }
  }
  return {
    content: Buffer.from(bytes).toString("base64"),
    encoding: "base64",
    sizeBytes,
  };
}
