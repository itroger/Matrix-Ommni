import { type OmniClient, transcribeAudio } from "@matrix-agent/client-sdk";
import { RefreshIcon } from "@matrix-agent/markdown-renderer";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { useMastraRealtimeVoice, useMastraTts } from "../../hooks/use-mastra-voice.ts";
import { cn } from "../../lib/cn.ts";
import { errorMessage } from "../../lib/query-client.ts";
import { queryKeys } from "../../queries/keys.ts";
import { MicIcon, StopIcon, VolumeIcon } from "../icons.tsx";
import { Badge } from "../ui/badge.tsx";
import { Button } from "../ui/button.tsx";

export interface VoicePanelProps {
  client: OmniClient;
  modelTier: string;
}

/**
 * Mastra Voice (@mastra/core/voice) Settings & Interactive Playground:
 * - Provider Status (STT / TTS / Realtime mode)
 * - TTS synthesis & playback (`POST /api/mastra/agents/matrixChat/voice/speak`)
 * - STT microphone / file transcription (`POST /api/mastra/agents/matrixChat/voice/listen`)
 * - Realtime Voice Stream (`WS /api/mastra/matrix/voice/realtime`) with streaming audio playback & barge-in
 */
export function VoicePanel({ client, modelTier }: VoicePanelProps) {
  const baseUrl = client.baseUrl;
  const [selectedSpeaker, setSelectedSpeaker] = useState<string>("");
  const [ttsText, setTtsText] = useState("你好，我是 Matrix Agent，已接入 Mastra Voice 语音引擎。");
  const tts = useMastraTts(client);

  // STT state
  const [sttRecording, setSttRecording] = useState(false);
  const [micError, setMicError] = useState<string | null>(null);
  const mediaRecorderRef = useRef<MediaRecorder | null>(null);
  const recordedChunksRef = useRef<Blob[]>([]);

  // Realtime voice state
  const [realtimeDraft, setRealtimeDraft] = useState("");
  const realtime = useMastraRealtimeVoice(client, {
    speaker: selectedSpeaker || undefined,
    language: "zh",
    modelTier: modelTier === "cloud-fast" ? modelTier : "local",
  });

  const statusQuery = useQuery({
    queryKey: queryKeys.voiceStatus(baseUrl),
    queryFn: () => client.getVoiceStatus(),
  });
  const voiceStatus = statusQuery.data ?? null;
  const loadingStatus = statusQuery.isFetching;
  const statusError = statusQuery.error;

  useEffect(() => {
    if (voiceStatus?.defaultSpeaker) {
      setSelectedSpeaker((prev) => prev || voiceStatus.defaultSpeaker);
    }
  }, [voiceStatus?.defaultSpeaker]);

  const transcribeMutation = useMutation({
    mutationFn: ({
      audio,
      filename,
      mimeType,
    }: {
      audio: Blob;
      filename: string;
      mimeType: string;
    }) =>
      transcribeAudio(client.getMastraClient(), audio, {
        filename,
        mimeType,
        language: "zh",
      }),
  });
  const sttBusy = transcribeMutation.isPending;
  const sttResult = transcribeMutation.data ?? null;
  const sttError = micError ?? transcribeMutation.error;

  const handleToggleSttRecord = async () => {
    if (sttRecording) {
      mediaRecorderRef.current?.stop();
      setSttRecording(false);
      return;
    }

    setMicError(null);
    transcribeMutation.reset();
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const recorder = new MediaRecorder(stream);
      recordedChunksRef.current = [];

      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) recordedChunksRef.current.push(ev.data);
      };

      recorder.onstop = () => {
        for (const t of stream.getTracks()) t.stop();
        const blob = new Blob(recordedChunksRef.current, {
          type: recorder.mimeType || "audio/webm",
        });
        if (blob.size === 0) return;
        transcribeMutation.mutate({
          audio: blob,
          filename: "mic-recording.webm",
          mimeType: blob.type || "audio/webm",
        });
      };

      mediaRecorderRef.current = recorder;
      recorder.start();
      setSttRecording(true);
    } catch (err) {
      setMicError(err instanceof Error ? err.message : "无法打开麦克风");
    }
  };

  const handleUploadAudio = (file: File | null) => {
    if (!file) return;
    setMicError(null);
    transcribeMutation.reset();
    transcribeMutation.mutate({
      audio: file,
      filename: file.name,
      mimeType: file.type || "audio/webm",
    });
  };

  const speakers = voiceStatus?.speakers ?? [];

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-3.5">
      {statusError && (
        <div className="rounded-lg border border-crimson/30 bg-crimson/10 px-3 py-2 text-xs text-crimson">
          {errorMessage(statusError, "加载语音引擎状态失败")}
        </div>
      )}

      {/* 1. Provider Status */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="mb-2.5 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-ink">Mastra Voice 引擎状态</h3>
            <p className="mt-0.5 text-[11px] text-ink-dim">
              基于 <span className="font-mono">@mastra/core/voice</span> CompositeVoice 统一编排 STT
              / TTS / 实时语音流
            </p>
          </div>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => void statusQuery.refetch()}
            disabled={loadingStatus}
          >
            <RefreshIcon className={cn("h-3.5 w-3.5", loadingStatus && "animate-spin")} />
          </Button>
        </div>

        {voiceStatus ? (
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
            <div className="rounded-lg border border-border bg-canvas/50 p-2.5">
              <div className="flex items-center justify-between gap-1">
                <span className="text-[11px] font-medium text-ink">STT 语音识别</span>
                <Badge variant={voiceStatus.stt.enabled ? "success" : "muted"}>
                  {voiceStatus.stt.enabled ? "已就绪" : "未配置"}
                </Badge>
              </div>
              <p className="mt-1 truncate font-mono text-[10px] text-ink-dim">
                {voiceStatus.stt.provider} · {voiceStatus.stt.model ?? "—"}
              </p>
            </div>

            <div className="rounded-lg border border-border bg-canvas/50 p-2.5">
              <div className="flex items-center justify-between gap-1">
                <span className="text-[11px] font-medium text-ink">TTS 语音合成</span>
                <Badge variant={voiceStatus.tts.enabled ? "success" : "muted"}>
                  {voiceStatus.tts.enabled ? "已就绪" : "未配置"}
                </Badge>
              </div>
              <p className="mt-1 truncate font-mono text-[10px] text-ink-dim">
                {voiceStatus.tts.provider} · {voiceStatus.defaultSpeaker}
              </p>
            </div>

            <div className="rounded-lg border border-border bg-canvas/50 p-2.5">
              <div className="flex items-center justify-between gap-1">
                <span className="text-[11px] font-medium text-ink">实时语音流</span>
                <Badge variant={voiceStatus.realtime.enabled ? "chat" : "muted"}>
                  {voiceStatus.realtime.mode === "upstream-ws" ? "原生 WS" : "级联流"}
                </Badge>
              </div>
              <p className="mt-1 truncate font-mono text-[10px] text-ink-dim">
                {voiceStatus.realtime.wsPath}
              </p>
            </div>
          </div>
        ) : (
          <div className="text-xs text-ink-dim">正在检测语音服务…</div>
        )}
      </section>

      {/* 2. TTS Synthesis Playground */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-ink">语音合成（TTS）</h3>
            <p className="mt-0.5 text-[11px] text-ink-dim">
              调用 <span className="font-mono">POST /api/mastra/agents/matrixChat/voice/speak</span>
              ，助手回复也支持一键朗读
            </p>
          </div>
          {speakers.length > 0 && (
            <select
              value={selectedSpeaker}
              onChange={(e) => setSelectedSpeaker(e.target.value)}
              className="rounded-lg border border-border bg-canvas px-2 py-1 text-[11px] text-ink outline-none focus:border-terracotta"
            >
              {speakers.map((s) => (
                <option key={s.voiceId} value={s.voiceId}>
                  {s.name ?? s.voiceId}
                </option>
              ))}
            </select>
          )}
        </div>

        <textarea
          value={ttsText}
          onChange={(e) => setTtsText(e.target.value)}
          rows={2}
          placeholder="输入要合成朗读的文本…"
          className="w-full resize-none rounded-lg border border-border bg-canvas px-2.5 py-2 text-xs text-ink outline-none focus:border-terracotta"
        />

        {tts.error && <p className="mt-1.5 text-[11px] text-crimson">{tts.error}</p>}

        <div className="mt-2 flex items-center justify-end gap-2">
          <Button
            size="sm"
            variant={tts.speakingId === "playground" ? "danger" : "primary"}
            disabled={
              !voiceStatus?.tts.enabled || !ttsText.trim() || tts.loadingId === "playground"
            }
            onClick={() =>
              void tts.speak("playground", ttsText, { speaker: selectedSpeaker || undefined })
            }
          >
            {tts.speakingId === "playground" ? (
              <>
                <StopIcon className="h-3.5 w-3.5" />
                停止播放
              </>
            ) : (
              <>
                <VolumeIcon className="h-3.5 w-3.5" />
                {tts.loadingId === "playground" ? "合成中…" : "合成并播放"}
              </>
            )}
          </Button>
        </div>
      </section>

      {/* 3. STT Transcription Playground */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-ink">服务端语音识别（STT）</h3>
            <p className="mt-0.5 text-[11px] text-ink-dim">
              调用{" "}
              <span className="font-mono">POST /api/mastra/agents/matrixChat/voice/listen</span>
              （需配置 <span className="font-mono">VOICE_STT_BASE_URL</span> 或{" "}
              <span className="font-mono">OPENAI_API_KEY</span>）
            </p>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <Button
              size="sm"
              variant={sttRecording ? "danger" : "secondary"}
              disabled={sttBusy || !voiceStatus?.stt.enabled}
              className="shrink-0 whitespace-nowrap"
              onClick={() => void handleToggleSttRecord()}
            >
              {sttRecording ? (
                <>
                  <StopIcon className="h-3.5 w-3.5" />
                  停止并识别
                </>
              ) : (
                <>
                  <MicIcon className="h-3.5 w-3.5" />
                  录音识别
                </>
              )}
            </Button>
            <label
              className={cn(
                "inline-flex h-7 shrink-0 items-center whitespace-nowrap rounded-lg border border-border bg-canvas px-2.5 text-[11px] font-medium text-ink transition-colors",
                voiceStatus?.stt.enabled && !sttBusy
                  ? "cursor-pointer hover:bg-surface-hover"
                  : "cursor-not-allowed opacity-50",
              )}
            >
              上传音频
              <input
                type="file"
                accept="audio/*"
                disabled={!voiceStatus?.stt.enabled || sttBusy}
                className="hidden"
                onChange={(e) => {
                  const file = e.target.files?.[0] ?? null;
                  e.target.value = "";
                  handleUploadAudio(file);
                }}
              />
            </label>
          </div>
        </div>

        {sttBusy && <p className="text-[11px] text-ink-dim">正在识别音频…</p>}
        {sttError && (
          <p className="text-[11px] text-crimson">{errorMessage(sttError, "语音识别失败")}</p>
        )}
        {sttResult && (
          <div className="mt-1.5 rounded-lg border border-border bg-canvas/60 p-2.5 text-xs text-ink">
            <p className="whitespace-pre-wrap leading-relaxed">{sttResult.text || "（空结果）"}</p>
          </div>
        )}
      </section>

      {/* 4. Realtime Voice Stream */}
      <section className="rounded-xl border border-border bg-surface p-3">
        <div className="mb-2 flex items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-semibold text-ink">实时语音流对话（Realtime WebSocket）</h3>
            <p className="mt-0.5 text-[11px] text-ink-dim">
              双向 PCM16 音频流 + 实时文字转写 + 分句语音合成播报（支持打断）
            </p>
          </div>
          <div className="flex items-center gap-1.5">
            <Badge
              variant={
                realtime.status === "connected"
                  ? "success"
                  : realtime.status === "error"
                    ? "danger"
                    : "muted"
              }
            >
              {realtime.status === "connected"
                ? realtime.mode === "upstream-ws"
                  ? "已连接 (WS)"
                  : "已连接 (级联)"
                : realtime.status === "connecting"
                  ? "连接中…"
                  : "未连接"}
            </Badge>
            {realtime.status === "connected" ? (
              <Button size="sm" variant="secondary" onClick={realtime.disconnect}>
                断开
              </Button>
            ) : (
              <Button size="sm" variant="primary" onClick={realtime.connect}>
                连接实时流
              </Button>
            )}
          </div>
        </div>

        {realtime.error && <p className="mb-2 text-[11px] text-crimson">{realtime.error}</p>}

        {/* Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant={realtime.recording ? "danger" : "secondary"}
            disabled={realtime.status !== "connected" || !realtime.sttEnabled}
            onClick={() =>
              realtime.recording ? realtime.stopTalkingAndCommit() : void realtime.startTalking()
            }
            title={
              realtime.sttEnabled
                ? "采集麦克风 PCM16 流并发送至实时语音通道"
                : "需配置服务端 STT 或原生 Realtime WS 后启用麦克风推流"
            }
          >
            <MicIcon className="h-3.5 w-3.5" />
            {realtime.recording ? "结束说话并提交" : "按麦说话"}
          </Button>

          {realtime.speaking && (
            <Button size="sm" variant="danger" onClick={realtime.cancelResponse}>
              <StopIcon className="h-3.5 w-3.5" />
              打断播报
            </Button>
          )}

          <div className="flex min-w-44 flex-1 items-center gap-1.5">
            <input
              type="text"
              value={realtimeDraft}
              onChange={(e) => setRealtimeDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && realtimeDraft.trim()) {
                  realtime.sendText(realtimeDraft);
                  setRealtimeDraft("");
                }
              }}
              disabled={realtime.status !== "connected"}
              placeholder="或输入文字，测试实时语音流式回复…"
              className="h-7 flex-1 rounded-lg border border-border bg-canvas px-2.5 text-xs text-ink outline-none focus:border-terracotta disabled:opacity-50"
            />
            <Button
              size="sm"
              variant="secondary"
              disabled={realtime.status !== "connected" || !realtimeDraft.trim()}
              onClick={() => {
                realtime.sendText(realtimeDraft);
                setRealtimeDraft("");
              }}
            >
              发送
            </Button>
          </div>
        </div>

        {/* Live Transcript */}
        {realtime.transcript.length > 0 && (
          <div className="mt-2.5 max-h-44 space-y-1.5 overflow-y-auto rounded-lg border border-border bg-canvas/60 p-2.5">
            {realtime.transcript.map((item) => (
              <div key={item.id} className="text-xs leading-relaxed">
                <span
                  className={cn(
                    "mr-1.5 font-mono text-[10px] font-semibold uppercase",
                    item.role === "user" ? "text-ink-dim" : "text-terracotta",
                  )}
                >
                  {item.role === "user" ? "YOU" : "AI"}
                </span>
                <span className="text-ink">{item.text}</span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
