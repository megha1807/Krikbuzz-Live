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
}: {
  ball: BallEvent;
  size?: "sm" | "md";
}) {
  const label = ballShortLabel(ball);
  let style = "bg-pitch-700 text-slate-200 border-emerald-900/60";

  if (ball.wicket) {
    style = "bg-red-600 text-white border-red-400";
  } else if (ball.runsBat === 6) {
    style = "bg-emerald-500 text-pitch-950 border-emerald-300 font-bold";
  } else if (ball.runsBat === 4) {
    style = "bg-sky-500 text-slate-950 border-sky-300 font-bold";
  } else if (ball.extraType === "wide" || ball.extraType === "noball") {
    style = "bg-amber-500/20 text-amber-300 border-amber-400/50";
  } else if (ball.runsBat === 0) {
    style = "bg-slate-800 text-slate-400 border-slate-700";
  }

  const dim =
    size === "md"
      ? "min-w-9 h-9 px-2 text-xs font-semibold"
      : "min-w-7 h-7 px-1.5 text-[11px] font-semibold";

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
