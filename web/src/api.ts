import type {
  BallEvent,
  ChatMessage,
  InningsAiSummary,
  LeaderboardEntry,
  MatchInfo,
  PredictionBucket,
  PredictionRecord,
  PublicUser,
  Scorecard,
} from "@krikbuzz/shared";

const API_BASE = (import.meta.env.VITE_API_URL as string | undefined) ?? "";

export function getWsUrl(matchId: string, sinceSeq?: number): string {
  const configured = import.meta.env.VITE_WS_URL as string | undefined;
  const base =
    configured ||
    `${window.location.protocol === "https:" ? "wss:" : "ws:"}//${window.location.host}/ws`;
  const params = new URLSearchParams({ matchId });
  if (sinceSeq !== undefined && sinceSeq > 0) {
    params.set("since", String(sinceSeq));
  }
  return `${base}?${params.toString()}`;
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    message: string
  ) {
    super(message);
  }
}

async function request<T>(
  path: string,
  options: RequestInit = {},
  token?: string | null
): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(options.headers as Record<string, string> | undefined),
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetch(`${API_BASE}${path}`, {
    ...options,
    headers,
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, any>;
  if (!res.ok) {
    throw new ApiError(res.status, data.error ?? `Request failed (${res.status})`);
  }
  return data as T;
}

export const api = {
  signup(email: string, password: string, name: string) {
    return request<{ token: string; user: PublicUser }>("/api/auth/signup", {
      method: "POST",
      body: JSON.stringify({ email, password, name }),
    });
  },
  login(email: string, password: string) {
    return request<{ token: string; user: PublicUser }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password }),
    });
  },
  me(token: string) {
    return request<{ user: PublicUser }>("/api/auth/me", {}, token);
  },
  listMatches() {
    return request<{ matches: MatchInfo[] }>("/api/matches");
  },
  getMatch(matchId: string) {
    return request<{ match: MatchInfo; scorecard: Scorecard }>(
      `/api/matches/${encodeURIComponent(matchId)}`
    );
  },
  getBalls(matchId: string, since = 0) {
    return request<{ balls: BallEvent[]; latestSeq: number }>(
      `/api/matches/${encodeURIComponent(matchId)}/balls?since=${since}`
    );
  },
  getLeaderboard(matchId: string) {
    return request<{ leaderboard: LeaderboardEntry[] }>(
      `/api/matches/${encodeURIComponent(matchId)}/leaderboard`
    );
  },
  getPredictions(matchId: string, token: string) {
    return request<{
      predictions: PredictionRecord[];
      currentGameNo: number;
      openTarget: { innings: 1 | 2; over: number } | null;
    }>(`/api/matches/${encodeURIComponent(matchId)}/predictions`, {}, token);
  },
  submitPrediction(
    matchId: string,
    token: string,
    payload: { innings: 1 | 2; over: number; bucket: PredictionBucket }
  ) {
    return request<{ prediction: PredictionRecord }>(
      `/api/matches/${encodeURIComponent(matchId)}/predictions`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      },
      token
    );
  },
  getChat(matchId: string) {
    return request<{ messages: ChatMessage[] }>(
      `/api/matches/${encodeURIComponent(matchId)}/chat`
    );
  },
  sendChat(matchId: string, token: string, text: string) {
    return request<{ message: ChatMessage }>(
      `/api/matches/${encodeURIComponent(matchId)}/chat`,
      {
        method: "POST",
        body: JSON.stringify({ text }),
      },
      token
    );
  },
  askMatch(matchId: string, question: string) {
    return request<{
      answer: string;
      grounded: boolean;
      intent: string;
      facts: Record<string, unknown>;
    }>(`/api/matches/${encodeURIComponent(matchId)}/ask`, {
      method: "POST",
      body: JSON.stringify({ question }),
    });
  },
  getSummaries(matchId: string) {
    return request<{ summaries: InningsAiSummary[] }>(
      `/api/matches/${encodeURIComponent(matchId)}/summaries`
    );
  },
  simulateBall(matchId: string, token: string) {
    return request<{ ball: BallEvent; scorecard: Scorecard }>(
      `/api/matches/${encodeURIComponent(matchId)}/simulate`,
      { method: "POST" },
      token
    );
  },
};
