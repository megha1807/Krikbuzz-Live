export type AppRoute =
  | { name: "home" }
  | { name: "match"; matchId: string }
  | { name: "leaderboard"; matchId: string };

export function parseRoute(pathname: string): AppRoute {
  const clean = pathname.replace(/\/+$/, "") || "/";
  const matchRes = /^\/match\/([^/]+)$/.exec(clean);
  if (matchRes) {
    return { name: "match", matchId: decodeURIComponent(matchRes[1]) };
  }
  const lbRes = /^\/leaderboard\/([^/]+)$/.exec(clean);
  if (lbRes) {
    return { name: "leaderboard", matchId: decodeURIComponent(lbRes[1]) };
  }
  return { name: "home" };
}

export function routePath(route: AppRoute): string {
  if (route.name === "home") return "/";
  if (route.name === "match") return `/match/${encodeURIComponent(route.matchId)}`;
  return `/leaderboard/${encodeURIComponent(route.matchId)}`;
}

export function navigate(route: AppRoute, replace = false): void {
  const next = routePath(route);
  if (window.location.pathname === next) return;
  if (replace) {
    window.history.replaceState({}, "", next);
  } else {
    window.history.pushState({}, "", next);
  }
  window.dispatchEvent(new PopStateEvent("popstate"));
}
