import type { BallEvent } from "@krikbuzz/shared";

export function ballShortLabel(ball: BallEvent): string {
  if (ball.wicket) return "W";
  if (ball.extraType === "wide") return "Wd";
  if (ball.extraType === "noball") return `Nb+${ball.runsBat}`;
  if (ball.extraType === "bye") return `${ball.extras}B`;
  if (ball.extraType === "legbye") return `${ball.extras}Lb`;
  return String(ball.runsBat);
}

export function BallBadge({
  ball,
  size = "sm",
  onDark = false,
}: {
  ball: BallEvent;
  size?: "sm" | "md";
  onDark?: boolean;
}) {
  const label = ballShortLabel(ball);
  let style = onDark
    ? "bg-white/15 text-white border-white/25"
    : "bg-slate-100 text-slate-800 border-slate-300";

  if (ball.wicket) {
    style = "bg-red-600 text-white border-red-700 font-bold shadow-sm";
  } else if (ball.runsBat === 6) {
    // Broadcast purple for sixes
    style = "bg-purple-600 text-white border-purple-700 font-bold shadow-sm";
  } else if (ball.runsBat === 4) {
    // Broadcast blue for fours
    style = "bg-blue-600 text-white border-blue-700 font-bold shadow-sm";
  } else if (ball.extraType === "wide" || ball.extraType === "noball") {
    style = onDark
      ? "bg-amber-400 text-slate-950 border-amber-300 font-bold"
      : "bg-amber-100 text-amber-900 border-amber-400 font-semibold";
  } else if (ball.runsBat === 0) {
    style = onDark
      ? "bg-cricket-950/70 text-emerald-100/90 border-white/20"
      : "bg-slate-200/80 text-slate-600 border-slate-300";
  } else {
    style = onDark
      ? "bg-white text-cricket-900 border-white font-bold"
      : "bg-white text-cricket-900 border-cricket-700/30 font-bold";
  }

  const dim =
    size === "md"
      ? "min-w-8 h-8 px-2 text-xs"
      : "min-w-7 h-7 px-1.5 text-[11px]";

  return (
    <span
      className={`inline-flex items-center justify-center rounded-full border tabular-nums shrink-0 ${dim} ${style}`}
      title={`${ball.over}.${ball.ball} — ${label}`}
      aria-label={`Over ${ball.over}.${ball.ball}: ${ball.wicket ? "Wicket" : `${ball.totalRuns} runs`}`}
    >
      {label}
    </span>
  );
}
