/**
 * Shared AudioWorklet capture bridge.
 *
 * Replaces the deprecated `ScriptProcessorNode` path used by the Whisper and
 * realtime-voice hooks. The processor batches input into `chunkSize` frames
 * before posting, so the main thread is not woken every 128-sample render
 * quantum.
 */

const PROCESSOR_NAME = "matrix-audio-capture";

const PROCESSOR_SOURCE = `
class MatrixAudioCaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    const requested = options && options.processorOptions && options.processorOptions.chunkSize;
    this.chunkSize = Math.max(128, Number(requested) || 4096);
    this.buffer = new Float32Array(this.chunkSize);
    this.length = 0;
    this.stopped = false;
    this.port.onmessage = (event) => {
      if (event.data === "stop") {
        this.flush();
        this.stopped = true;
      } else if (event.data === "flush") {
        this.flush();
      }
    };
  }
  flush() {
    if (this.length === 0) return;
    const chunk = this.buffer.slice(0, this.length);
    this.port.postMessage(chunk, [chunk.buffer]);
    this.length = 0;
  }
  process(inputs) {
    const channel = inputs[0] && inputs[0][0];
    if (!channel) return !this.stopped;
    let offset = 0;
    while (offset < channel.length) {
      const take = Math.min(this.chunkSize - this.length, channel.length - offset);
      this.buffer.set(channel.subarray(offset, offset + take), this.length);
      this.length += take;
      offset += take;
      if (this.length >= this.chunkSize) this.flush();
    }
    return !this.stopped;
  }
}
registerProcessor("${PROCESSOR_NAME}", MatrixAudioCaptureProcessor);
`;

let moduleUrl: string | null = null;
const moduleLoads = new WeakMap<BaseAudioContext, Promise<void>>();

function getModuleUrl(): string {
  moduleUrl ??= URL.createObjectURL(
    new Blob([PROCESSOR_SOURCE], { type: "application/javascript" }),
  );
  return moduleUrl;
}

/**
 * Create a mono capture node that posts transferred `Float32Array` chunks to
 * `node.port.onmessage`. Callers must connect the node to the destination
 * graph (typically through a zero-gain node) to keep it processing.
 */
export async function createAudioCaptureNode(
  context: BaseAudioContext,
  chunkSize = 4096,
): Promise<AudioWorkletNode> {
  if (typeof AudioWorkletNode === "undefined" || !context.audioWorklet) {
    throw new Error("AudioWorklet is not supported in this browser");
  }
  let load = moduleLoads.get(context);
  if (!load) {
    load = context.audioWorklet.addModule(getModuleUrl());
    moduleLoads.set(context, load);
  }
  await load;
  return new AudioWorkletNode(context, PROCESSOR_NAME, {
    numberOfInputs: 1,
    numberOfOutputs: 1,
    outputChannelCount: [1],
    channelCount: 1,
    channelCountMode: "explicit",
    processorOptions: { chunkSize },
  });
}
