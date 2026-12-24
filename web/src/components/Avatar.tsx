function getInitials(name: string): string {
  const parts = name
    .replace(/[^a-zA-Z0-9\s]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  if (parts.length === 0) return "?";
  if (parts.length === 1) return parts[0].slice(0, 2).toUpperCase();
  return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
}

export function InitialAvatar({
  name,
  tone = "green",
  size = "sm",
}: {
  name: string;
  tone?: "green" | "gold" | "blue" | "slate" | "dark";
  size?: "sm" | "md" | "lg";
}) {
  const tones = {
    green: "bg-cricket-100 text-cricket-900 border-cricket-700/20",
    gold: "bg-amber-100 text-amber-950 border-amber-400/60",
    blue: "bg-blue-100 text-blue-900 border-blue-400/50",
    slate: "bg-slate-200 text-slate-800 border-slate-300",
    dark: "bg-white/15 text-white border-white/30",
  };
  const dims = {
    sm: "h-7 w-7 text-[10px]",
    md: "h-9 w-9 text-xs",
    lg: "h-11 w-11 text-sm",
  };
  return (
    <span
      aria-hidden="true"
      className={`inline-flex shrink-0 items-center justify-center rounded-full border font-extrabold tracking-tight ${tones[tone]} ${dims[size]}`}
    >
      {getInitials(name)}
    </span>
  );
}
