import type { BoxRenderable, InputRenderable, KeyEvent, ScrollBoxRenderable } from "@opentui/core";
import { useKeyboard, useTerminalDimensions } from "@opentui/solid";
import { createEffect, createMemo, createSignal, For, onCleanup, Show } from "solid-js";
import { Tone } from "../components/Tone.tsx";
import { useApp } from "../state/app-context.tsx";
import { DIALOG_LIST_INSET, Dialog, type DialogSize } from "./Dialog.tsx";
import { isEscapeKey } from "./keys.ts";

export interface DialogSelectOption<T = unknown> {
  id: string;
  title: string;
  subtitle?: string;
  category?: string;
  rightBadge?: string;
  searchFooter?: string;
  current?: boolean;
  keywords?: string;
  value: T;
}

export interface DialogFooterKeybind {
  key: string;
  label: string;
}

export interface DialogSelectProps<T = unknown> {
  title: string;
  size?: DialogSize;
  placeholder?: string;
  emptyText?: string;
  flat?: boolean;
  keybinds?: DialogFooterKeybind[];
  options: DialogSelectOption<T>[];
  onFilter?: (query: string) => void;
  onSelect: (option: DialogSelectOption<T>) => void;
  onClose: () => void;
  onKeyShortcut?: (key: KeyEvent, currentOption: DialogSelectOption<T> | undefined) => boolean;
}

type ListedEntry<T> =
  | { kind: "header"; title: string; first: boolean }
  | { kind: "option"; option: DialogSelectOption<T>; flatIndex: number };

function fuzzyMatchScore(haystack: string, query: string): number {
  if (!query) return 1;
  const h = haystack.toLowerCase();
  const q = query.toLowerCase();
  const idx = h.indexOf(q);
  if (idx === 0) return 100;
  if (idx > 0) return 80 - Math.min(40, idx);

  let qi = 0;
  let score = 0;
  for (let i = 0; i < h.length && qi < q.length; i++) {
    if (h[i] === q[qi]) {
      qi++;
      score += 3;
    }
  }
  return qi === q.length ? score : 0;
}

export function DialogSelect<T = unknown>(props: DialogSelectProps<T>) {
  const app = useApp();
  const dims = useTerminalDimensions();
  const t = () => app.theme();

  let inputRef: InputRenderable | undefined;
  let scrollRef: ScrollBoxRenderable | undefined;
  let focusTimer: ReturnType<typeof setTimeout> | undefined;
  const rowRefs = new Map<number, BoxRenderable>();

  const [query, setQuery] = createSignal("");
  const [cursor, setCursor] = createSignal(0);

  onCleanup(() => {
    if (focusTimer) clearTimeout(focusTimer);
    rowRefs.clear();
    inputRef?.blur();
  });

  const isSearching = createMemo(() => query().trim().length > 0);
  const isFlattened = createMemo(() => Boolean(props.flat) && isSearching());

  const filtered = createMemo<DialogSelectOption<T>[]>(() => {
    const q = query().trim();
    if (!q) return props.options;

    const scored: Array<{ opt: DialogSelectOption<T>; score: number }> = [];
    for (const opt of props.options) {
      const titleScore = fuzzyMatchScore(opt.title, q);
      const metaScore = fuzzyMatchScore(
        `${opt.subtitle || ""} ${opt.category || ""} ${opt.keywords || ""}`,
        q,
      );
      const total = titleScore * 2 + metaScore;
      if (total > 0) {
        scored.push({ opt, score: total });
      }
    }
    scored.sort((a, b) => b.score - a.score);
    return scored.map((s) => s.opt);
  });

  const groupedData = createMemo(() => {
    const items = filtered();
    if (isFlattened()) {
      return {
        ordered: items,
        entries: items.map<ListedEntry<T>>((option, flatIndex) => ({
          kind: "option",
          option,
          flatIndex,
        })),
      };
    }

    const categoryOrder: string[] = [];
    const buckets = new Map<string, DialogSelectOption<T>[]>();
    for (const opt of items) {
      const cat = opt.category ?? "";
      let list = buckets.get(cat);
      if (!list) {
        list = [];
        buckets.set(cat, list);
        categoryOrder.push(cat);
      }
      list.push(opt);
    }

    const ordered: DialogSelectOption<T>[] = [];
    const entries: ListedEntry<T>[] = [];
    for (const cat of categoryOrder) {
      const opts = buckets.get(cat)!;
      if (cat) {
        entries.push({ kind: "header", title: cat, first: entries.length === 0 });
      }
      for (const option of opts) {
        const flatIndex = ordered.length;
        ordered.push(option);
        entries.push({ kind: "option", option, flatIndex });
      }
    }
    return { ordered, entries };
  });

  const orderedOptions = createMemo(() => groupedData().ordered);
  const listed = createMemo(() => groupedData().entries);

  const totalRows = createMemo(() => {
    let count = 0;
    for (const entry of listed()) {
      if (entry.kind === "header") {
        count += entry.first ? 1 : 2;
      } else {
        count += 1;
      }
    }
    return count;
  });

  createEffect(() => {
    const len = orderedOptions().length;
    if (cursor() >= len) {
      setCursor(Math.max(0, len - 1));
    }
  });

  const maxListHeight = createMemo(() => {
    const reserved = props.keybinds && props.keybinds.length > 0 ? 12 : 10;
    const limit = Math.max(
      5,
      Math.min(14, Math.floor(dims().height / 2) - 4, dims().height - reserved),
    );
    return Math.min(Math.max(1, totalRows()), limit);
  });

  const scrollToSelection = (index: number) => {
    if (!scrollRef) return;
    if (index <= 0) {
      scrollRef.scrollTo(0);
      return;
    }
    const target = rowRefs.get(index);
    if (!target) return;
    const viewportH = scrollRef.height || maxListHeight();
    if (viewportH <= 0) return;

    const y = target.y - scrollRef.y;
    if (y >= viewportH) {
      scrollRef.scrollBy(y - viewportH + 1);
    } else if (y < 0) {
      scrollRef.scrollBy(y);
    }
  };

  const moveCursor = (delta: number) => {
    const len = orderedOptions().length;
    if (len === 0) return;
    let next = cursor() + delta;
    if (next < 0) next = len - 1;
    else if (next >= len) next = 0;
    setCursor(next);
    scrollToSelection(next);
  };

  useKeyboard((key) => {
    const list = orderedOptions();
    const current = list[cursor()];

    if (props.onKeyShortcut?.(key, current)) {
      key.preventDefault?.();
      key.stopPropagation?.();
      return;
    }

    if (isEscapeKey(key)) {
      key.preventDefault?.();
      key.stopPropagation?.();
      props.onClose();
      return;
    }

    if (key.ctrl && key.name === "c") {
      key.preventDefault?.();
      key.stopPropagation?.();
      if (query().length > 0) {
        if (inputRef) inputRef.value = "";
        setQuery("");
        props.onFilter?.("");
        setCursor(0);
        scrollRef?.scrollTo(0);
      } else {
        props.onClose();
      }
      return;
    }

    if (key.name === "up" || (key.ctrl && (key.name === "p" || key.name === "k"))) {
      key.preventDefault?.();
      moveCursor(-1);
      return;
    }

    if (key.name === "down" || (key.ctrl && (key.name === "n" || key.name === "j"))) {
      key.preventDefault?.();
      moveCursor(1);
      return;
    }

    if (key.name === "return" || key.name === "kpenter") {
      key.preventDefault?.();
      if (current) {
        props.onSelect(current);
      }
    }
  });

  return (
    <Dialog size={props.size ?? "medium"} onClose={props.onClose}>
      <box width="100%" flexDirection="column" gap={1}>
        <box
          width="100%"
          paddingLeft={DIALOG_LIST_INSET}
          paddingRight={DIALOG_LIST_INSET}
          flexDirection="column"
          gap={1}
        >
          <box width="100%" flexDirection="row" justifyContent="space-between" alignItems="center">
            <text fg={t().textBright} wrapMode="none">
              <b>{props.title}</b>
            </text>
            <box onMouseUp={() => props.onClose()}>
              <text fg={t().textDim} wrapMode="none">
                esc
              </text>
            </box>
          </box>

          <input
            ref={(el) => {
              inputRef = el;
              if (focusTimer) clearTimeout(focusTimer);
              focusTimer = setTimeout(() => {
                if (inputRef && !inputRef.isDestroyed) {
                  inputRef.focus();
                }
              }, 1);
            }}
            width="100%"
            placeholder={props.placeholder || "Search"}
            placeholderColor={t().textDim}
            textColor={t().textBright}
            focusedTextColor={t().textBright}
            backgroundColor="transparent"
            focusedBackgroundColor="transparent"
            cursorColor={t().primary}
            onKeyDown={(key) => {
              if (isEscapeKey(key)) {
                key.preventDefault?.();
                key.stopPropagation?.();
                props.onClose();
              }
            }}
            onInput={(v) => {
              rowRefs.clear();
              setQuery(v);
              props.onFilter?.(v);
              setCursor(0);
              scrollRef?.scrollTo(0);
            }}
          />
        </box>

        <Show
          when={filtered().length > 0}
          fallback={
            <box paddingLeft={DIALOG_LIST_INSET} paddingRight={DIALOG_LIST_INSET} paddingY={1}>
              <text fg={t().textDim}>
                {isSearching() ? "No results found" : props.emptyText || "No items available"}
              </text>
            </box>
          }
        >
          <scrollbox
            ref={(el) => {
              scrollRef = el;
            }}
            width="100%"
            height={maxListHeight()}
            maxHeight={maxListHeight()}
            paddingLeft={1}
            paddingRight={1}
            scrollbarOptions={{ visible: false }}
            scrollY={true}
            scrollX={false}
          >
            <For each={listed()}>
              {(entry) => {
                if (entry.kind === "header") {
                  return (
                    <box
                      width="100%"
                      paddingTop={entry.first ? 0 : 1}
                      paddingLeft={DIALOG_LIST_INSET - 1}
                      paddingRight={DIALOG_LIST_INSET - 1}
                    >
                      <text fg={t().accent} wrapMode="none">
                        <b>{entry.title}</b>
                      </text>
                    </box>
                  );
                }

                const item = entry.option;
                const flatIdx = entry.flatIndex;
                const active = () => cursor() === flatIdx;
                const rightText = () =>
                  isFlattened()
                    ? item.searchFooter ?? item.category ?? item.rightBadge
                    : item.rightBadge;

                return (
                  <box
                    ref={(el) => {
                      rowRefs.set(flatIdx, el);
                    }}
                    width="100%"
                    flexDirection="row"
                    justifyContent="space-between"
                    alignItems="center"
                    backgroundColor={active() ? t().primary : undefined}
                    paddingLeft={item.current ? DIALOG_LIST_INSET - 3 : DIALOG_LIST_INSET - 1}
                    paddingRight={DIALOG_LIST_INSET - 1}
                    gap={1}
                    onMouseMove={() => {
                      if (cursor() !== flatIdx) setCursor(flatIdx);
                    }}
                    onMouseDown={() => setCursor(flatIdx)}
                    onMouseUp={() => props.onSelect(item)}
                  >
                    <box flexDirection="row" alignItems="center" gap={1} flexShrink={1}>
                      <Show when={Boolean(item.current)}>
                        <text
                          fg={active() ? t().bg : t().primary}
                          wrapMode="none"
                          flexShrink={0}
                        >
                          ●
                        </text>
                      </Show>
                      <text
                        fg={active() ? t().bg : item.current ? t().primary : t().text}
                        wrapMode="none"
                        truncate={true}
                        flexShrink={1}
                      >
                        <b>{item.title}</b>
                        <Tone fg={active() ? t().bg : t().textDim}>
                          {item.subtitle ? ` ${item.subtitle}` : ""}
                        </Tone>
                      </text>
                    </box>

                    <Show when={Boolean(rightText())}>
                      <text fg={active() ? t().bg : t().textDim} wrapMode="none" flexShrink={0}>
                        {rightText()}
                      </text>
                    </Show>
                  </box>
                );
              }}
            </For>
          </scrollbox>
        </Show>

        <Show when={Boolean(props.keybinds && props.keybinds.length > 0)}>
          <box
            width="100%"
            paddingLeft={DIALOG_LIST_INSET}
            paddingRight={DIALOG_LIST_INSET}
            paddingTop={1}
            flexDirection="row"
            gap={2}
          >
            <For each={props.keybinds ?? []}>
              {(kb) => (
                <text fg={t().textDim} wrapMode="none">
                  <Tone fg={t().textBright} bold={true}>
                    {kb.key}
                  </Tone>{" "}
                  {kb.label}
                </text>
              )}
            </For>
          </box>
        </Show>
      </box>
    </Dialog>
  );
}
