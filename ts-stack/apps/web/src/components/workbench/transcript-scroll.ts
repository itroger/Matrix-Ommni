/** Distance from the bottom under which new content auto-follows the stream. */
const FOLLOW_BOTTOM_THRESHOLD = 180;
/** Distance from the bottom above which the "jump to latest" button appears. */
const JUMP_BUTTON_THRESHOLD = 320;

export interface ScrollMetrics {
  scrollHeight: number;
  scrollTop: number;
  clientHeight: number;
}

export function distanceFromBottom({
  scrollHeight,
  scrollTop,
  clientHeight,
}: ScrollMetrics): number {
  return scrollHeight - scrollTop - clientHeight;
}

export function shouldShowJumpButton(metrics: ScrollMetrics): boolean {
  return distanceFromBottom(metrics) > JUMP_BUTTON_THRESHOLD;
}

export interface TranscriptScrollPlanInput {
  /** Active session identity changed on this render. */
  sessionChanged: boolean;
  metrics: ScrollMetrics;
  /** A newly sent user message (new last-user id) should snap to bottom. */
  userJustSent: boolean;
  streaming: boolean;
  hasPendingForm: boolean;
}

export interface TranscriptScrollPlan {
  behavior: "auto" | "smooth" | null;
  showJump: boolean;
}

/**
 * Decide whether the transcript should scroll and whether the jump-to-bottom
 * button must be visible. Pure so the session-switch regression stays covered:
 * changing sessions must re-sync the button even when no scroll event fires
 * (e.g. switching from a scrolled long session to a short one).
 */
export function planTranscriptScroll({
  sessionChanged,
  metrics,
  userJustSent,
  streaming,
  hasPendingForm,
}: TranscriptScrollPlanInput): TranscriptScrollPlan {
  if (sessionChanged) {
    return { behavior: "auto", showJump: false };
  }

  const nearBottom = distanceFromBottom(metrics) < FOLLOW_BOTTOM_THRESHOLD;
  if (!nearBottom && !userJustSent) {
    return { behavior: null, showJump: shouldShowJumpButton(metrics) };
  }

  // An inline question form changes the transcript height below the last
  // entry; land on it immediately rather than animating past the new card.
  const behavior = streaming || hasPendingForm ? "auto" : "smooth";
  return { behavior, showJump: false };
}
