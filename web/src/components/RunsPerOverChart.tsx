import type { BallEvent } from "@krikbuzz/shared";

interface OverBar {
  label: string;
  runs: number;
  wickets: number;
  innings: 1 | 2;
}

export function RunsPerOverChart({ balls }: { balls: BallEvent[] }) {
  if (balls.length === 0) {
    return (
      <p className="py-4 text-center text-xs text-slate-500">
        No overs bowled yet.
      </p>
    );
  }

  // Group strictly from stored balls of the latest game
  const latestGame = Math.max(...balls.map((b) => b.gameNo));
  const map = new Map<string, OverBar>();
  const ordered = [...balls]
    .filter((b) => b.gameNo === latestGame)
    .sort((a, b) => a.seq - b.seq);

  for (const ball of ordered) {
    const key = `${ball.innings}-${ball.over}`;
    let bar = map.get(key);
    if (!bar) {
      bar = {
        label: `${ball.over + 1}`,
        runs: 0,
        wickets: 0,
        innings: ball.innings,
      };
      map.set(key, bar);
    }
    bar.runs += ball.totalRuns;
    if (ball.wicket) bar.wickets += 1;
  }

  const bars = Array.from(map.values()).slice(-10);
  const maxRuns = Math.max(6, ...bars.map((b) => b.runs));

  return (
    <div
      className="flex h-36 items-end justify-between gap-2 pt-5 pb-1"
      role="img"
      aria-label={`Runs per over bar chart: ${bars
        .map((b) => `Over ${b.label}: ${b.runs} runs`)
        .join(", ")}`}
    >
      {bars.map((bar, idx) => {
        const pct = Math.max(8, Math.round((bar.runs / maxRuns) * 100));
        const barColor =
          bar.wickets > 0
            ? "bg-red-500"
            : bar.innings === 2
              ? "bg-amber-500"
              : "bg-cricket-700";
        return (
          <div
            key={`${bar.innings}-${bar.label}-${idx}`}
            className="flex h-full flex-1 flex-col items-center justify-end gap-1 min-w-0"
          >
            <span className="text-[10px] font-bold text-slate-700 tabular-nums">
              {bar.runs}
              {bar.wickets > 0 ? "W" : ""}
            </span>
            <div className="flex w-full flex-1 items-end justify-center">
              <div
                style={{ height: `${pct}%` }}
                className={`w-full max-w-[26px] rounded-t-md transition-all ${barColor}`}
                title={`Inn ${bar.innings} · Over ${bar.label}: ${bar.runs} runs${bar.wickets ? `, ${bar.wickets} wicket(s)` : ""}`}
              />
            </div>
            <span className="text-[10px] font-semibold text-slate-500 tabular-nums">
              O{bar.label}
            </span>
          </div>
        );
      })}
    </div>
  );
}
