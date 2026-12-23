import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  Activity,
  Award,
  MessageSquare,
  Mic,
  MicOff,
  Radio,
  Send,
  Sparkles,
  Trophy,
  User,
  Wifi,
  WifiOff,
  Zap,
  LogOut,
  ShieldCheck,
} from "lucide-react";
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
  WsServerMessage,
} from "@krikbuzz/shared";
import { api, ApiError, getWsUrl } from "./api.ts";
import { AuthModal } from "./components/AuthModal.tsx";
import { BallBadge } from "./components/BallBadge.tsx";

type TabId = "feed" | "predict" | "chat" | "ask";

interface QaEntry {
  id: string;
  question: string;
  answer: string;
  intent: string;
}

const TOKEN_KEY = "krikbuzz_token";
const SCORECARD_CACHE_PREFIX = "krikbuzz_scorecard_";

const QUICK_QUESTIONS = [
  "Who is the top scorer?",
  "What is the current score and run rate?",
  "Who is the leading wicket-taker?",
  "How many fours and sixes so far?",
  "What is the chase target?",
  "What is the weather forecast?",
];

export default function App() {
  const [matches, setMatches] = useState<MatchInfo[]>([]);
  const [matchId, setMatchId] = useState("demo");
  const [match, setMatch] = useState<MatchInfo | null>(null);
  const [scorecard, setScorecard] = useState<Scorecard | null>(() => {
    try {
      const cached = localStorage.getItem(`${SCORECARD_CACHE_PREFIX}demo`);
      return cached ? (JSON.parse(cached) as Scorecard) : null;
    } catch {
      return null;
    }
  });
  const [balls, setBalls] = useState<BallEvent[]>([]);
  const [summaries, setSummaries] = useState<InningsAiSummary[]>([]);
  const [leaderboard, setLeaderboard] = useState<LeaderboardEntry[]>([]);
  const [predictions, setPredictions] = useState<PredictionRecord[]>([]);
  const [openTarget, setOpenTarget] = useState<{
    innings: 1 | 2;
    over: number;
  } | null>(null);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);
  const [qaHistory, setQaHistory] = useState<QaEntry[]>([]);

  const [tab, setTab] = useState<TabId>("feed");
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [wsStatus, setWsStatus] = useState<
    "connecting" | "live" | "reconnecting" | "offline"
  >("connecting");
  const [replayNotice, setReplayNotice] = useState<string | null>(null);

  const [token, setToken] = useState<string | null>(() =>
    localStorage.getItem(TOKEN_KEY)
  );
  const [user, setUser] = useState<PublicUser | null>(null);
  const [authOpen, setAuthOpen] = useState(false);

  const [chatInput, setChatInput] = useState("");
  const [chatError, setChatError] = useState<string | null>(null);
  const [chatSending, setChatSending] = useState(false);

  const [askInput, setAskInput] = useState("");
  const [askLoading, setAskLoading] = useState(false);
  const [listening, setListening] = useState(false);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const voiceSupported =
    typeof window !== "undefined" &&
    ("SpeechRecognition" in window || "webkitSpeechRecognition" in window);

  const [predStatus, setPredStatus] = useState<string | null>(null);
  const [predError, setPredError] = useState<string | null>(null);
  const [predLoading, setPredLoading] = useState(false);

  const [simLoading, setSimLoading] = useState(false);

  const lastSeqRef = useRef<number>(0);
  const wsRef = useRef<WebSocket | null>(null);
  const reconnectTimerRef = useRef<number | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  // Hydrate authenticated user if token exists
  useEffect(() => {
    if (!token) {
      setUser(null);
      return;
    }
    api
      .me(token)
      .then((res) => setUser(res.user))
      .catch(() => {
        localStorage.removeItem(TOKEN_KEY);
        setToken(null);
        setUser(null);
      });
  }, [token]);

  const refreshPredictions = useCallback(
    async (id: string, authToken: string | null) => {
      if (!authToken) {
        setPredictions([]);
        setOpenTarget(null);
        return;
      }
      try {
        const res = await api.getPredictions(id, authToken);
        setPredictions(res.predictions);
        setOpenTarget(res.openTarget);
      } catch {
        // Ignore transient prediction refresh errors
      }
    },
    []
  );

  // Initial HTTP hydration for selected match
  const loadMatchData = useCallback(
    async (id: string) => {
      setLoading(true);
      setError(null);
      try {
        const [matchesRes, matchRes, ballsRes, lbRes, chatRes, sumRes] =
          await Promise.all([
            api.listMatches(),
            api.getMatch(id),
            api.getBalls(id, 0),
            api.getLeaderboard(id),
            api.getChat(id),
            api.getSummaries(id),
          ]);
        setMatches(matchesRes.matches);
        setMatch(matchRes.match);
        setScorecard(matchRes.scorecard);
        localStorage.setItem(
          `${SCORECARD_CACHE_PREFIX}${id}`,
          JSON.stringify(matchRes.scorecard)
        );
        const reversed = [...ballsRes.balls].reverse();
        setBalls(reversed.slice(0, 60));
        lastSeqRef.current = ballsRes.latestSeq;
        setLeaderboard(lbRes.leaderboard);
        setChatMessages(chatRes.messages);
        setSummaries(sumRes.summaries);
        await refreshPredictions(id, token);
      } catch (err) {
        setError(
          err instanceof Error
            ? err.message
            : "Unable to connect to the live match server."
        );
      } finally {
        setLoading(false);
      }
    },
    [refreshPredictions, token]
  );

  useEffect(() => {
    void loadMatchData(matchId);
  }, [matchId, loadMatchData]);

  // WebSocket live hub connection with automatic reconnect + ?since=<lastSeq> replay
  useEffect(() => {
    let unmounted = false;
    let attempt = 0;

    function connect() {
      if (unmounted) return;
      setWsStatus(attempt === 0 ? "connecting" : "reconnecting");

      const ws = new WebSocket(getWsUrl(matchId, lastSeqRef.current));
      wsRef.current = ws;

      ws.onopen = () => {
        if (unmounted) return;
        attempt = 0;
        setWsStatus("live");
      };

      ws.onmessage = (event) => {
        if (unmounted) return;
        const msg = JSON.parse(String(event.data)) as WsServerMessage;

        if (msg.type === "ball") {
          lastSeqRef.current = Math.max(lastSeqRef.current, msg.seq);
          setScorecard(msg.scorecard);
          localStorage.setItem(
            `${SCORECARD_CACHE_PREFIX}${matchId}`,
            JSON.stringify(msg.scorecard)
          );
          setBalls((prev) => {
            if (prev.some((b) => b.seq === msg.seq)) return prev;
            return [msg.ball, ...prev].slice(0, 60);
          });
          // Update open prediction target whenever a new over begins
          setOpenTarget((prev) => {
            const nextOver = msg.ball.over + 1;
            if (match && nextOver >= match.oversPerInnings) {
              return msg.ball.innings === 1 ? { innings: 2, over: 0 } : null;
            }
            if (!prev || prev.innings !== msg.ball.innings || prev.over <= msg.ball.over) {
              return { innings: msg.ball.innings, over: nextOver };
            }
            return prev;
          });
        } else if (msg.type === "commentary") {
          setBalls((prev) =>
            prev.map((b) =>
              b.seq === msg.seq ? { ...b, commentary: msg.commentary } : b
            )
          );
        } else if (msg.type === "replay_complete") {
          if (msg.replayedCount > 0) {
            setReplayNotice(`Caught up: replayed ${msg.replayedCount} missed ball${msg.replayedCount === 1 ? "" : "s"}`);
            window.setTimeout(() => setReplayNotice(null), 4000);
          }
        } else if (msg.type === "chat") {
          setChatMessages((prev) => {
            if (prev.some((m) => m.id === msg.message.id)) return prev;
            return [...prev, msg.message].slice(-100);
          });
        } else if (msg.type === "prediction_update") {
          setLeaderboard(msg.leaderboard);
          if (token) void refreshPredictions(matchId, token);
        } else if (msg.type === "innings_summary") {
          setSummaries((prev) => {
            const filtered = prev.filter(
              (s) =>
                !(
                  s.gameNo === msg.summary.gameNo &&
                  s.innings === msg.summary.innings
                )
            );
            return [...filtered, msg.summary];
          });
        }
      };

      ws.onclose = () => {
        if (unmounted) return;
        setWsStatus("reconnecting");
        attempt += 1;
        const delay = Math.min(5000, 600 * Math.pow(1.6, attempt));
        reconnectTimerRef.current = window.setTimeout(connect, delay);
      };

      ws.onerror = () => {
        ws.close();
      };
    }

    connect();

    return () => {
      unmounted = true;
      if (reconnectTimerRef.current !== null) {
        window.clearTimeout(reconnectTimerRef.current);
      }
      wsRef.current?.close();
    };
  }, [matchId, match, token, refreshPredictions]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatMessages, tab]);

  function handleAuthSuccess(newToken: string, newUser: PublicUser) {
    localStorage.setItem(TOKEN_KEY, newToken);
    setToken(newToken);
    setUser(newUser);
    void refreshPredictions(matchId, newToken);
  }

  function handleLogout() {
    localStorage.removeItem(TOKEN_KEY);
    setToken(null);
    setUser(null);
    setPredictions([]);
  }

  async function handlePredict(bucket: PredictionBucket) {
    if (!token) {
      setAuthOpen(true);
      return;
    }
    if (!openTarget) return;
    setPredError(null);
    setPredStatus(null);
    setPredLoading(true);
    try {
      await api.submitPrediction(matchId, token, {
        innings: openTarget.innings,
        over: openTarget.over,
        bucket,
      });
      setPredStatus(
        `Locked in "${bucket}" for Innings ${openTarget.innings}, Over ${openTarget.over + 1}.`
      );
      await refreshPredictions(matchId, token);
    } catch (err) {
      setPredError(
        err instanceof ApiError ? err.message : "Could not submit prediction."
      );
    } finally {
      setPredLoading(false);
    }
  }

  async function handleSendChat(e: React.FormEvent) {
    e.preventDefault();
    if (!token) {
      setAuthOpen(true);
      return;
    }
    const text = chatInput.trim();
    if (!text) return;
    setChatError(null);
    setChatSending(true);
    try {
      const res = await api.sendChat(matchId, token, text);
      setChatInput("");
      setChatMessages((prev) =>
        prev.some((m) => m.id === res.message.id) ? prev : [...prev, res.message]
      );
    } catch (err) {
      setChatError(
        err instanceof ApiError ? err.message : "Failed to send message."
      );
    } finally {
      setChatSending(false);
    }
  }

  async function handleAsk(questionText?: string) {
    const q = (questionText ?? askInput).trim();
    if (!q) return;
    setAskLoading(true);
    try {
      const res = await api.askMatch(matchId, q);
      setQaHistory((prev) => [
        { id: crypto.randomUUID(), question: q, answer: res.answer, intent: res.intent },
        ...prev,
      ]);
      if (!questionText) setAskInput("");
    } catch {
      setQaHistory((prev) => [
        {
          id: crypto.randomUUID(),
          question: q,
          answer: "Unable to query match data right now. Please try again.",
          intent: "error",
        },
        ...prev,
      ]);
    } finally {
      setAskLoading(false);
    }
  }

  function handleVoiceAsk() {
    if (!voiceSupported || listening) return;
    setVoiceError(null);

    const SpeechRecognitionCtor = (
      window as unknown as {
        SpeechRecognition?: new () => any;
        webkitSpeechRecognition?: new () => any;
      }
    ).SpeechRecognition ??
      (
        window as unknown as {
          webkitSpeechRecognition?: new () => any;
        }
      ).webkitSpeechRecognition;

    if (!SpeechRecognitionCtor) return;

    const recognition = new SpeechRecognitionCtor();
    recognition.lang = "en-IN";
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onstart = () => setListening(true);
    recognition.onend = () => setListening(false);
    recognition.onerror = () => {
      setListening(false);
      setVoiceError("Could not capture voice. Please try again or type your question.");
    };
    recognition.onresult = (event: any) => {
      const transcript = String(event.results?.[0]?.[0]?.transcript ?? "").trim();
      if (transcript) {
        setAskInput(transcript);
        void handleAsk(transcript);
      }
    };

    try {
      recognition.start();
    } catch {
      setListening(false);
      setVoiceError("Voice recognition could not start. Please type your question.");
    }
  }

  async function handleAdminSimulate() {
    if (!token || user?.role !== "admin") return;
    setSimLoading(true);
    try {
      await api.simulateBall(matchId, token);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Simulate failed");
    } finally {
      setSimLoading(false);
    }
  }

  const latestInningsBalls = scorecard?.currentOverBalls ?? [];
  const activeSummary =
    scorecard &&
    summaries.find(
      (s) =>
        s.gameNo === scorecard.gameNo &&
        s.innings === (scorecard.innings2 ? 1 : scorecard.currentInnings)
    );

  return (
    <div className="min-h-screen bg-pitch-950 text-slate-100">
      {/* Top Navbar */}
      <header className="sticky top-0 z-30 border-b border-emerald-900/60 bg-pitch-950/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-3 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-emerald-500 text-pitch-950">
              <Zap className="h-5 w-5 fill-current" />
            </div>
            <div>
              <h1 className="text-base font-extrabold tracking-tight text-white leading-none">
                Krikbuzz Live
              </h1>
              <p className="text-[11px] text-emerald-400/90">
                Real-time AI Match Centre
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            {/* Connection status pill */}
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold ${
                wsStatus === "live"
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                  : "border-amber-500/40 bg-amber-500/10 text-amber-300"
              }`}
              aria-live="polite"
            >
              {wsStatus === "live" ? (
                <>
                  <span className="relative flex h-2 w-2 live-dot">
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-400" />
                  </span>
                  <Wifi className="h-3 w-3 hidden sm:inline" />
                  LIVE
                </>
              ) : (
                <>
                  <WifiOff className="h-3 w-3" />
                  Reconnecting…
                </>
              )}
            </span>

            {user?.role === "admin" && (
              <button
                type="button"
                onClick={handleAdminSimulate}
                disabled={simLoading}
                className="hidden sm:inline-flex items-center gap-1 rounded-lg border border-amber-400/40 bg-amber-500/15 px-2.5 py-1.5 text-xs font-semibold text-amber-200 hover:bg-amber-500/25 disabled:opacity-50"
              >
                <Radio className="h-3.5 w-3.5" />
                {simLoading ? "Bowling…" : "Bowl next"}
              </button>
            )}

            {user ? (
              <div className="flex items-center gap-1.5">
                <span className="hidden sm:inline-flex items-center gap-1 rounded-lg bg-pitch-800 px-2.5 py-1.5 text-xs font-medium text-slate-200">
                  {user.role === "admin" ? (
                    <ShieldCheck className="h-3.5 w-3.5 text-amber-300" />
                  ) : (
                    <User className="h-3.5 w-3.5 text-emerald-400" />
                  )}
                  {user.name}
                </span>
                <button
                  type="button"
                  onClick={handleLogout}
                  aria-label="Log out"
                  className="rounded-lg p-1.5 text-slate-400 hover:bg-pitch-800 hover:text-white"
                >
                  <LogOut className="h-4 w-4" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setAuthOpen(true)}
                className="rounded-lg bg-emerald-500 px-3 py-1.5 text-xs font-bold text-pitch-950 hover:bg-emerald-400"
              >
                Sign in
              </button>
            )}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-6xl px-4 pb-20 pt-4">
        {/* Match Selector */}
        {matches.length > 1 && (
          <div className="mb-3 flex gap-2 overflow-x-auto pb-1">
            {matches.map((m) => (
              <button
                key={m.id}
                type="button"
                aria-pressed={m.id === matchId}
                onClick={() => setMatchId(m.id)}
                className={`whitespace-nowrap rounded-full border px-3 py-1 text-xs font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400 ${
                  m.id === matchId
                    ? "border-emerald-400 bg-emerald-500/20 text-emerald-200"
                    : "border-emerald-900 bg-pitch-900 text-slate-400 hover:text-white"
                }`}
              >
                {m.shortA} vs {m.shortB}
                {m.id === "demo" ? " · Demo" : ""}
              </button>
            ))}
          </div>
        )}

        {/* Replay catch-up toast */}
        {replayNotice && (
          <div
            role="status"
            className="mb-3 rounded-xl border border-sky-400/40 bg-sky-500/10 px-3.5 py-2 text-xs font-medium text-sky-200"
          >
            {replayNotice}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-red-500/40 bg-red-500/10 p-4 text-sm text-red-200"
          >
            <p className="font-semibold">Connection error</p>
            <p className="mt-0.5 text-xs text-red-300/90">{error}</p>
            <button
              type="button"
              onClick={() => void loadMatchData(matchId)}
              className="mt-2 rounded-lg bg-red-500/20 px-3 py-1 text-xs font-semibold text-red-100 hover:bg-red-500/30"
            >
              Retry
            </button>
          </div>
        )}

        {/* Live Scoreboard Card */}
        <section
          aria-label="Live scoreboard"
          className="rounded-2xl border border-emerald-800/60 bg-gradient-to-br from-pitch-800 to-pitch-900 p-4 shadow-xl sm:p-5"
        >
          {loading && !scorecard ? (
            <div className="animate-pulse space-y-3 py-4">
              <div className="h-4 w-48 rounded bg-pitch-700" />
              <div className="h-10 w-56 rounded bg-pitch-700" />
              <div className="h-4 w-64 rounded bg-pitch-700" />
            </div>
          ) : scorecard ? (
            <>
              <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300">
                <span className="font-medium text-emerald-300">
                  {match?.title ?? "Live Match"} · Game #{scorecard.gameNo}
                </span>
                <span className="text-slate-400">
                  {match?.venue} · Innings {scorecard.currentInnings}
                </span>
              </div>

              <div className="mt-3 flex flex-wrap items-end justify-between gap-4">
                <div>
                  <div className="text-sm font-semibold uppercase tracking-wider text-slate-300">
                    {scorecard.battingTeam}
                  </div>
                  <div className="mt-0.5 flex items-baseline gap-2.5 tabular-nums">
                    <span className="text-4xl font-black tracking-tight text-white sm:text-5xl">
                      {scorecard.runs}/{scorecard.wickets}
                    </span>
                    <span className="text-lg font-semibold text-emerald-300">
                      ({scorecard.overs} ov)
                    </span>
                  </div>
                </div>

                <div className="flex gap-4 tabular-nums">
                  <div className="text-right">
                    <div className="text-[11px] uppercase tracking-wide text-slate-400">
                      CRR
                    </div>
                    <div className="text-xl font-bold text-white">
                      {scorecard.runRate.toFixed(2)}
                    </div>
                  </div>
                  {scorecard.target !== undefined && (
                    <div className="text-right">
                      <div className="text-[11px] uppercase tracking-wide text-slate-400">
                        Target
                      </div>
                      <div className="text-xl font-bold text-amber-300">
                        {scorecard.target}
                      </div>
                    </div>
                  )}
                  {scorecard.requiredRunRate !== undefined &&
                    scorecard.runsRequired !== undefined &&
                    scorecard.runsRequired > 0 && (
                      <div className="text-right">
                        <div className="text-[11px] uppercase tracking-wide text-slate-400">
                          RRR
                        </div>
                        <div className="text-xl font-bold text-sky-300">
                          {scorecard.requiredRunRate.toFixed(2)}
                        </div>
                      </div>
                    )}
                </div>
              </div>

              {/* Chase / Result bar */}
              {(scorecard.result || scorecard.runsRequired !== undefined) && (
                <div className="mt-3 rounded-xl bg-pitch-950/70 px-3 py-2 text-xs font-semibold text-amber-200">
                  {scorecard.result
                    ? scorecard.result
                    : `${scorecard.battingTeam} need ${scorecard.runsRequired} runs from ${scorecard.ballsRemaining} balls`}
                </div>
              )}

              {/* Crease & Bowler strip */}
              <div className="mt-4 grid gap-2 border-t border-emerald-900/60 pt-3 sm:grid-cols-3">
                <div className="rounded-xl bg-pitch-950/50 px-3 py-2 text-xs">
                  <span className="text-slate-400">Striker</span>
                  <div className="mt-0.5 flex items-center justify-between font-semibold text-white tabular-nums">
                    <span>{scorecard.striker?.name ?? "—"} *</span>
                    <span>
                      {scorecard.striker
                        ? `${scorecard.striker.runs} (${scorecard.striker.balls})`
                        : "—"}
                    </span>
                  </div>
                </div>
                <div className="rounded-xl bg-pitch-950/50 px-3 py-2 text-xs">
                  <span className="text-slate-400">Non-striker</span>
                  <div className="mt-0.5 flex items-center justify-between font-semibold text-slate-200 tabular-nums">
                    <span>{scorecard.nonStriker?.name ?? "—"}</span>
                    <span>
                      {scorecard.nonStriker
                        ? `${scorecard.nonStriker.runs} (${scorecard.nonStriker.balls})`
                        : "—"}
                    </span>
                  </div>
                </div>
                <div className="rounded-xl bg-pitch-950/50 px-3 py-2 text-xs">
                  <span className="text-slate-400">Bowler</span>
                  <div className="mt-0.5 flex items-center justify-between font-semibold text-slate-200 tabular-nums">
                    <span>{scorecard.currentBowler?.name ?? "—"}</span>
                    <span>
                      {scorecard.currentBowler
                        ? `${scorecard.currentBowler.wickets}/${scorecard.currentBowler.runsConceded} (${scorecard.currentBowler.overs})`
                        : "—"}
                    </span>
                  </div>
                </div>
              </div>

              {/* This Over */}
              <div className="mt-3 flex items-center gap-2 overflow-x-auto pt-1">
                <span className="text-[11px] font-semibold uppercase tracking-wide text-slate-400 shrink-0">
                  This over:
                </span>
                {latestInningsBalls.length === 0 ? (
                  <span className="text-xs text-slate-500">Waiting for first ball…</span>
                ) : (
                  latestInningsBalls.map((b) => <BallBadge key={b.seq} ball={b} />)
                )}
              </div>
            </>
          ) : (
            <p className="py-6 text-center text-sm text-slate-400">
              No scorecard available yet.
            </p>
          )}
        </section>

        {/* G2: AI Innings Summary Banner */}
        {activeSummary && (
          <section
            aria-label="AI innings summary"
            className="mt-4 rounded-2xl border border-amber-400/30 bg-amber-500/10 p-4"
          >
            <div className="flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-amber-300">
              <Sparkles className="h-4 w-4" />
              {activeSummary.title}
            </div>
            <ul className="mt-2 space-y-1 text-sm text-amber-100">
              {activeSummary.highlights.map((h, i) => (
                <li key={i} className="flex gap-2">
                  <span className="font-bold text-amber-400">{i + 1}.</span>
                  <span>{h}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Mobile-first Tabs */}
        <nav
          aria-label="Match centre sections"
          className="mt-4 grid grid-cols-4 gap-1 rounded-xl border border-emerald-900/60 bg-pitch-900 p-1"
        >
          {(
            [
              { id: "feed", label: "Balls", icon: Activity },
              { id: "predict", label: "Predict", icon: Trophy },
              { id: "chat", label: "Chat", icon: MessageSquare },
              { id: "ask", label: "Ask AI", icon: Sparkles },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              aria-current={tab === id ? "page" : undefined}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-xs font-bold transition sm:text-sm ${
                tab === id
                  ? "bg-emerald-500 text-pitch-950"
                  : "text-slate-400 hover:bg-pitch-800 hover:text-white"
              }`}
            >
              <Icon className="h-4 w-4" />
              {label}
            </button>
          ))}
        </nav>

        {/* Active Panel */}
        <div className="mt-4">
          {tab === "feed" && (
            <section
              aria-label="Ball-by-ball commentary feed"
              className="rounded-2xl border border-emerald-900/60 bg-pitch-900"
            >
              <div className="flex items-center justify-between border-b border-emerald-900/50 px-4 py-3">
                <h2 className="text-sm font-bold text-white">Ball-by-ball feed</h2>
                <span className="text-[11px] text-slate-400 tabular-nums">
                  {balls.length > 0 ? `Latest seq #${balls[0].seq}` : "Waiting"}
                </span>
              </div>

              {balls.length === 0 ? (
                <div className="px-4 py-10 text-center text-sm text-slate-400">
                  No deliveries bowled yet. The live feed updates automatically.
                </div>
              ) : (
                <ul className="divide-y divide-emerald-900/40">
                  {balls.map((ball) => (
                    <li
                      key={ball.seq}
                      className="flex items-start gap-3 px-4 py-3 transition hover:bg-pitch-800/40"
                    >
                      <div className="flex flex-col items-center gap-1 shrink-0 w-10">
                        <span className="text-[11px] font-bold text-slate-400 tabular-nums">
                          {ball.over}.{ball.ball}
                        </span>
                        <BallBadge ball={ball} size="sm" />
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2 text-xs text-slate-300">
                          <span className="font-semibold text-white">
                            {ball.bowler} to {ball.batter}
                          </span>
                          <span className="text-slate-500">· Inn {ball.innings}</span>
                          <span className="text-slate-600 tabular-nums">
                            #{ball.seq}
                          </span>
                        </div>
                        <p className="mt-1 text-sm text-slate-200 leading-snug">
                          {ball.commentary ?? (
                            <span className="text-slate-500 italic">
                              Generating AI commentary…
                            </span>
                          )}
                        </p>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          )}

          {tab === "predict" && (
            <div className="grid gap-4 lg:grid-cols-2">
              <section className="rounded-2xl border border-emerald-900/60 bg-pitch-900 p-4">
                <div className="flex items-center justify-between">
                  <h2 className="text-sm font-bold text-white">
                    Predict next over runs
                  </h2>
                  <span className="rounded-full bg-emerald-500/15 px-2.5 py-0.5 text-[11px] font-semibold text-emerald-300">
                    Exact +10 · Next +3
                  </span>
                </div>

                {openTarget ? (
                  <>
                    <p className="mt-2 text-xs text-slate-300">
                      Open now: <strong>Innings {openTarget.innings}, Over {openTarget.over + 1}</strong>.
                      Locks automatically when the first ball of that over is bowled.
                    </p>
                    <div className="mt-3 grid grid-cols-3 gap-2">
                      {(["0-5", "6-10", "11+"] as const).map((bucket) => (
                        <button
                          key={bucket}
                          type="button"
                          disabled={predLoading}
                          onClick={() => void handlePredict(bucket)}
                          className="rounded-xl border border-emerald-500/40 bg-pitch-800 py-3 text-center text-sm font-black text-white transition hover:border-emerald-400 hover:bg-emerald-500 hover:text-pitch-950 disabled:opacity-50"
                        >
                          {bucket}
                          <span className="block text-[10px] font-medium opacity-80">
                            runs
                          </span>
                        </button>
                      ))}
                    </div>
                  </>
                ) : (
                  <p className="mt-3 text-xs text-slate-400">
                    Waiting for the next over or new game to open predictions.
                  </p>
                )}

                {predStatus && (
                  <p className="mt-3 rounded-lg bg-emerald-500/15 px-3 py-2 text-xs text-emerald-200">
                    {predStatus}
                  </p>
                )}
                {predError && (
                  <p
                    role="alert"
                    className="mt-3 rounded-lg bg-red-500/15 px-3 py-2 text-xs text-red-200"
                  >
                    {predError}
                  </p>
                )}

                {!user && (
                  <button
                    type="button"
                    onClick={() => setAuthOpen(true)}
                    className="mt-3 w-full rounded-xl bg-emerald-500 py-2 text-xs font-bold text-pitch-950 hover:bg-emerald-400"
                  >
                    Sign in to predict and score points
                  </button>
                )}

                {predictions.length > 0 && (
                  <div className="mt-4 border-t border-emerald-900/50 pt-3">
                    <h3 className="text-xs font-semibold uppercase tracking-wide text-slate-400">
                      Your predictions
                    </h3>
                    <ul className="mt-2 space-y-1.5 text-xs">
                      {predictions.slice(0, 8).map((p) => (
                        <li
                          key={p.id}
                          className="flex items-center justify-between rounded-lg bg-pitch-950/60 px-3 py-1.5"
                        >
                          <span>
                            Inn {p.innings} · Ov {p.over + 1} · Pick{" "}
                            <strong>{p.bucket}</strong>
                          </span>
                          {p.settled ? (
                            <span
                              className={`font-bold ${
                                p.points === 10
                                  ? "text-emerald-400"
                                  : p.points === 3
                                    ? "text-amber-300"
                                    : "text-slate-400"
                              }`}
                            >
                              {p.actualRuns} runs (+{p.points})
                            </span>
                          ) : (
                            <span className="text-sky-300">Pending</span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>

              <section className="rounded-2xl border border-emerald-900/60 bg-pitch-900 p-4">
                <div className="flex items-center gap-2">
                  <Award className="h-4 w-4 text-amber-300" />
                  <h2 className="text-sm font-bold text-white">Live leaderboard</h2>
                </div>
                {leaderboard.length === 0 ? (
                  <p className="mt-4 text-xs text-slate-400">
                    No settled predictions yet. Make a pick before the next over starts!
                  </p>
                ) : (
                  <ul className="mt-3 divide-y divide-emerald-900/40 text-sm">
                    {leaderboard.map((entry) => (
                      <li
                        key={entry.userId}
                        className="flex items-center justify-between py-2"
                      >
                        <div className="flex items-center gap-2.5">
                          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-pitch-800 text-xs font-bold text-emerald-300 tabular-nums">
                            {entry.rank}
                          </span>
                          <div>
                            <div className="font-semibold text-white">
                              {entry.userName}
                            </div>
                            <div className="text-[11px] text-slate-400">
                              {entry.exactHits} exact · {entry.adjacentHits} close ·{" "}
                              {entry.predictions} picks
                            </div>
                          </div>
                        </div>
                        <span className="text-base font-black text-emerald-400 tabular-nums">
                          {entry.points} pts
                        </span>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          )}

          {tab === "chat" && (
            <section
              aria-label="Live fan chat"
              className="flex h-[28rem] flex-col rounded-2xl border border-emerald-900/60 bg-pitch-900"
            >
              <div className="flex items-center justify-between border-b border-emerald-900/50 px-4 py-3">
                <h2 className="text-sm font-bold text-white">Fan chat</h2>
                <span className="text-[11px] text-slate-400">
                  5 msgs / 10s · AI moderated
                </span>
              </div>

              <div className="flex-1 space-y-2 overflow-y-auto px-4 py-3">
                {chatMessages.length === 0 ? (
                  <p className="py-10 text-center text-xs text-slate-400">
                    No messages yet. Cheer your team!
                  </p>
                ) : (
                  chatMessages.map((msg) => (
                    <div
                      key={msg.id}
                      className="rounded-xl bg-pitch-950/60 px-3 py-2 text-sm"
                    >
                      <div className="flex items-center gap-2 text-[11px]">
                        <span className="font-bold text-emerald-300">
                          {msg.userName}
                        </span>
                        {msg.role === "admin" && (
                          <span className="rounded bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-300">
                            ADMIN
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 text-slate-100 break-words">{msg.text}</p>
                    </div>
                  ))
                )}
                <div ref={chatEndRef} />
              </div>

              <form
                onSubmit={handleSendChat}
                className="border-t border-emerald-900/50 p-3"
              >
                {chatError && (
                  <p
                    role="alert"
                    className="mb-2 rounded-lg bg-red-500/15 px-3 py-1.5 text-xs text-red-200"
                  >
                    {chatError}
                  </p>
                )}
                <div className="flex gap-2">
                  <input
                    type="text"
                    aria-label="Fan chat message"
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    placeholder={
                      user ? "Say something to the crowd…" : "Sign in to chat…"
                    }
                    className="flex-1 rounded-xl border border-emerald-900 bg-pitch-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-emerald-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
                  />
                  <button
                    type="submit"
                    disabled={chatSending}
                    aria-label="Send message"
                    className="inline-flex items-center gap-1 rounded-xl bg-emerald-500 px-3.5 py-2 text-sm font-bold text-pitch-950 hover:bg-emerald-400 disabled:opacity-50"
                  >
                    <Send className="h-4 w-4" />
                  </button>
                </div>
              </form>
            </section>
          )}

          {tab === "ask" && (
            <section
              aria-label="Ask the match AI"
              className="rounded-2xl border border-emerald-900/60 bg-pitch-900 p-4"
            >
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-bold text-white flex items-center gap-1.5">
                  <Sparkles className="h-4 w-4 text-emerald-400" />
                  Ask the match
                </h2>
                <span className="text-[11px] text-emerald-300/90">
                  Grounded strictly in stored data
                </span>
              </div>

              <div className="mt-3 flex flex-wrap gap-1.5">
                {QUICK_QUESTIONS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => void handleAsk(q)}
                    className="rounded-full border border-emerald-800 bg-pitch-800 px-2.5 py-1 text-[11px] text-slate-200 hover:border-emerald-400 hover:text-white"
                  >
                    {q}
                  </button>
                ))}
              </div>

              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void handleAsk();
                }}
                className="mt-3 flex gap-2"
              >
                <input
                  type="text"
                  aria-label="Ask the match a question"
                  value={askInput}
                  onChange={(e) => setAskInput(e.target.value)}
                  placeholder="Ask e.g. who is the top scorer?"
                  className="flex-1 rounded-xl border border-emerald-900 bg-pitch-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-emerald-400 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-400"
                />
                {voiceSupported && (
                  <button
                    type="button"
                    onClick={handleVoiceAsk}
                    disabled={askLoading}
                    aria-label={listening ? "Listening for your question" : "Ask using voice"}
                    title={listening ? "Listening..." : "Ask using voice"}
                    className={`inline-flex items-center justify-center rounded-xl border px-3 py-2 transition disabled:opacity-50 ${
                      listening
                        ? "border-red-400 bg-red-500/20 text-red-200 animate-pulse"
                        : "border-emerald-800 bg-pitch-800 text-emerald-300 hover:border-emerald-400 hover:text-white"
                    }`}
                  >
                    {listening ? (
                      <MicOff className="h-4 w-4" />
                    ) : (
                      <Mic className="h-4 w-4" />
                    )}
                  </button>
                )}
                <button
                  type="submit"
                  disabled={askLoading}
                  className="rounded-xl bg-emerald-500 px-4 py-2 text-sm font-bold text-pitch-950 hover:bg-emerald-400 disabled:opacity-50"
                >
                  {askLoading ? "…" : "Ask"}
                </button>
              </form>
              {voiceError && (
                <p role="alert" className="mt-2 text-xs text-amber-300">
                  {voiceError}
                </p>
              )}

              <div className="mt-4 space-y-2.5">
                {qaHistory.length === 0 ? (
                  <p className="py-6 text-center text-xs text-slate-400">
                    Try a question above. Out-of-scope questions are refused instead of hallucinated.
                  </p>
                ) : (
                  qaHistory.map((item) => (
                    <div
                      key={item.id}
                      className="rounded-xl border border-emerald-900/50 bg-pitch-950/60 p-3 text-sm"
                    >
                      <div className="text-xs font-semibold text-emerald-300">
                        Q: {item.question}
                      </div>
                      <p className="mt-1 text-slate-100">{item.answer}</p>
                    </div>
                  ))
                )}
              </div>
            </section>
          )}
        </div>
      </main>

      <AuthModal
        open={authOpen}
        onClose={() => setAuthOpen(false)}
        onSuccess={handleAuthSuccess}
      />
    </div>
  );
}
