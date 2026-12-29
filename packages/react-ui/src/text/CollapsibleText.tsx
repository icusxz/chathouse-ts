import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";

export type CollapsibleTextVariant = "chat" | "thread";

const THRESHOLDS: Record<
  CollapsibleTextVariant,
  { chars: number; lines: number }
> = {
  chat: { chars: 520, lines: 10 },
  thread: { chars: 760, lines: 13 },
};

const OVERFLOW_SLOP_PX = 8;

function exceedsHeuristic(
  rawText: string,
  variant: CollapsibleTextVariant,
): boolean {
  const { chars, lines } = THRESHOLDS[variant];
  if (rawText.length > chars) return true;
  let newlineCount = 0;
  for (let i = 0; i < rawText.length; i++) {
    if (rawText.charCodeAt(i) === 10) {
      newlineCount++;
      if (newlineCount >= lines) return true;
    }
  }
  return false;
}

export interface CollapsibleTextProps {
  /** Raw source text used as an SSR/initial overflow heuristic before layout measurement. */
  rawText: string;
  variant: CollapsibleTextVariant;
  children: ReactNode;
}

/**
 * Always folds long message/comment text behind a height clamp with a clean
 * bottom fade and a `Read more` / `Show less` toggle. Measures real DOM
 * overflow in browsers (adapting cleanly to narrow/wide containers and
 * formatted Markdown blocks) and falls back to a deterministic length/line
 * heuristic during SSR or non-layout environments.
 */
export function CollapsibleText({
  rawText,
  variant,
  children,
}: CollapsibleTextProps) {
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const heuristic = exceedsHeuristic(rawText, variant);
  const [expanded, setExpanded] = useState(false);
  const [overflows, setOverflows] = useState(heuristic);

  // Reset collapse state when message/comment text is edited so overflow re-measures cleanly
  useEffect(() => {
    setExpanded(false);
    setOverflows(heuristic);
  }, [rawText, heuristic]);

  useLayoutEffect(() => {
    if (expanded) return;
    const el = bodyRef.current;
    if (!el) return;

    const measure = () => {
      // Only override heuristic when the environment computes real box layout;
      // while `data-expanded="false"`, CSS caps `max-height` so `scrollHeight > clientHeight`
      // accurately detects wrapping overflow at any viewport width.
      if (el.clientHeight > 0) {
        setOverflows(el.scrollHeight > el.clientHeight + OVERFLOW_SLOP_PX);
      }
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [rawText, variant, expanded]);

  const isCollapsed = !expanded && overflows;

  return (
    <div
      data-ch-collapsible=""
      data-variant={variant}
      data-expanded={expanded ? "true" : "false"}
      data-overflows={overflows ? "true" : "false"}
    >
      <div
        ref={bodyRef}
        data-ch-collapsible-body=""
        data-collapsed={isCollapsed ? "true" : "false"}
      >
        {children}
      </div>
      {overflows ? (
        <button
          type="button"
          data-ch-collapsible-toggle=""
          aria-expanded={expanded}
          onClick={() => setExpanded((prev) => !prev)}
        >
          {expanded ? "Show less" : "Read more"}
        </button>
      ) : null}
    </div>
  );
}
