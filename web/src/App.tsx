import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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

interface OverGroup {
  key: string;
  gameNo: number;
  innings: 1 | 2;
  over: number;
  battingTeam: string;
  bowler: string;
  totalRuns: number;
  wickets: number;
  balls: BallEvent[];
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
            setReplayNotice(
              `Caught up: replayed ${msg.replayedCount} missed ball${msg.replayedCount === 1 ? "" : "s"}`
            );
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
        {
          id: crypto.randomUUID(),
          question: q,
          answer: res.answer,
          intent: res.intent,
        },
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

    const SpeechRecognitionCtor =
      (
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
      setVoiceError(
        "Could not capture voice. Please try again or type your question."
      );
    };
    recognition.onresult = (event: any) => {
      const transcript = String(
        event.results?.[0]?.[0]?.transcript ?? ""
      ).trim();
      if (transcript) {
        setAskInput(transcript);
        void handleAsk(transcript);
      }
    };

    try {
      recognition.start();
    } catch {
      setListening(false);
      setVoiceError(
        "Voice recognition could not start. Please type your question."
      );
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

  // Group commentary balls by (gameNo, innings, over), newest over first
  const overGroups = useMemo<OverGroup[]>(() => {
    const map = new Map<string, OverGroup>();
    for (const ball of balls) {
      const key = `${ball.gameNo}-${ball.innings}-${ball.over}`;
      let group = map.get(key);
      if (!group) {
        group = {
          key,
          gameNo: ball.gameNo,
          innings: ball.innings,
          over: ball.over,
          battingTeam: ball.battingTeam,
          bowler: ball.bowler,
          totalRuns: 0,
          wickets: 0,
          balls: [],
        };
        map.set(key, group);
      }
      group.totalRuns += ball.totalRuns;
      if (ball.wicket) group.wickets += 1;
      group.balls.push(ball);
    }
    return Array.from(map.values());
  }, [balls]);

  const latestInningsBalls = scorecard?.currentOverBalls ?? [];
  const activeSummary =
    scorecard &&
    summaries.find(
      (s) =>
        s.gameNo === scorecard.gameNo &&
        s.innings === (scorecard.innings2 ? 1 : scorecard.currentInnings)
    );

  const navItems = [
    { id: "feed", label: "Balls", icon: Activity },
    { id: "predict", label: "Predict", icon: Trophy },
    { id: "chat", label: "Chat", icon: MessageSquare },
    { id: "ask", label: "Ask AI", icon: Sparkles },
  ] as const;

  return (
    <div className="min-h-screen page-pattern-bg text-slate-900">
      {/* Deep green sticky header + score strip */}
      <header className="sticky top-0 z-30 header-stadium-bg text-white shadow-lg">
        {/* Top brand bar */}
        <div className="mx-auto flex max-w-5xl items-center justify-between gap-2 px-4 py-2.5 border-b border-white/10">
          <div className="flex items-center gap-2 min-w-0">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-emerald-400 text-cricket-950 shadow-sm">
              <Zap className="h-5 w-5 fill-current" />
            </div>
            <div className="min-w-0">
              <h1 className="truncate text-sm font-extrabold tracking-tight text-white leading-tight sm:text-base">
                Krikbuzz Live
              </h1>
              <p className="hidden text-[11px] text-emerald-200/90 sm:block">
                Real-time AI Match Centre
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            <span
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-bold tracking-wide ${
                wsStatus === "live"
                  ? "border-emerald-400/50 bg-emerald-400/15 text-emerald-200"
                  : "border-amber-300/60 bg-amber-400/20 text-amber-100"
              }`}
              aria-live="polite"
            >
              {wsStatus === "live" ? (
                <>
                  <span className="relative flex h-2 w-2 live-dot">
                    <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-300" />
                  </span>
                  <Wifi className="h-3 w-3 hidden sm:inline" />
                  LIVE
                </>
              ) : (
                <>
                  <WifiOff className="h-3 w-3" />
                  Syncing
                </>
              )}
            </span>

            {user?.role === "admin" && (
              <button
                type="button"
                onClick={handleAdminSimulate}
                disabled={simLoading}
                className="hidden sm:inline-flex items-center gap-1 rounded-lg border border-amber-300/40 bg-amber-400/20 px-2.5 py-1 text-xs font-semibold text-amber-100 hover:bg-amber-400/30 disabled:opacity-50"
              >
                <Radio className="h-3.5 w-3.5" />
                {simLoading ? "Bowling…" : "Bowl next"}
              </button>
            )}

            {user ? (
              <div className="flex items-center gap-1">
                <span className="hidden sm:inline-flex items-center gap-1 rounded-lg bg-cricket-800 px-2.5 py-1 text-xs font-semibold text-emerald-50">
                  {user.role === "admin" ? (
                    <ShieldCheck className="h-3.5 w-3.5 text-amber-300" />
                  ) : (
                    <User className="h-3.5 w-3.5 text-emerald-300" />
                  )}
                  {user.name}
                </span>
                <button
                  type="button"
                  onClick={handleLogout}
                  aria-label="Log out"
                  className="rounded-lg p-1.5 text-emerald-100 hover:bg-cricket-800 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
                >
                  <LogOut className="h-4 w-4" />
                </button>
              </div>
            ) : (
              <button
                type="button"
                onClick={() => setAuthOpen(true)}
                className="rounded-lg bg-white px-3 py-1 text-xs font-bold text-cricket-900 shadow-sm hover:bg-emerald-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300"
              >
                Sign in
              </button>
            )}
          </div>
        </div>

        {/* Sticky Score Strip with very large score */}
        <section
          aria-label="Live scoreboard"
          className="mx-auto max-w-5xl px-4 pb-3 pt-2.5"
        >
          {matches.length > 1 && (
            <div className="mb-2 flex gap-1.5 overflow-x-auto pb-0.5">
              {matches.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={m.id === matchId}
                  onClick={() => setMatchId(m.id)}
                  className={`whitespace-nowrap rounded-full px-2.5 py-0.5 text-[11px] font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-300 ${
                    m.id === matchId
                      ? "bg-emerald-400 text-cricket-950"
                      : "bg-white/10 text-emerald-100 hover:bg-white/20"
                  }`}
                >
                  {m.shortA} vs {m.shortB}
                  {m.id === "demo" ? " · Demo" : ""}
                </button>
              ))}
            </div>
          )}

          {loading && !scorecard ? (
            <div className="animate-pulse space-y-2 py-2">
              <div className="h-3 w-40 rounded bg-white/15" />
              <div className="h-12 w-52 rounded bg-white/15" />
            </div>
          ) : scorecard ? (
            <>
              <div className="flex items-end justify-between gap-3">
                <div className="min-w-0">
                  <div className="flex items-center gap-2 text-[11px] font-semibold uppercase tracking-wider text-emerald-200/90">
                    <span className="truncate">{scorecard.battingTeam}</span>
                    <span className="opacity-60">•</span>
                    <span className="shrink-0">Inn {scorecard.currentInnings}</span>
                    <span className="hidden opacity-60 sm:inline">•</span>
                    <span className="hidden truncate sm:inline">
                      Game #{scorecard.gameNo}
                    </span>
                  </div>
                  <div className="mt-0.5 flex items-baseline gap-2.5 tabular-nums">
                    <span className="text-5xl font-black leading-none tracking-tight text-white sm:text-6xl">
                      {scorecard.runs}/{scorecard.wickets}
                    </span>
                    <span className="text-lg font-bold text-emerald-200 sm:text-xl">
                      ({scorecard.overs})
                    </span>
                  </div>
                </div>

                <div className="flex shrink-0 items-end gap-3.5 tabular-nums text-right">
                  <div>
                    <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-200/80">
                      CRR
                    </div>
                    <div className="text-lg font-extrabold text-white sm:text-xl">
                      {scorecard.runRate.toFixed(2)}
                    </div>
                  </div>
                  {scorecard.target !== undefined && (
                    <div>
                      <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-200/80">
                        Target
                      </div>
                      <div className="text-lg font-extrabold text-amber-300 sm:text-xl">
                        {scorecard.target}
                      </div>
                    </div>
                  )}
                  {scorecard.requiredRunRate !== undefined &&
                    scorecard.runsRequired !== undefined &&
                    scorecard.runsRequired > 0 && (
                      <div>
                        <div className="text-[10px] font-semibold uppercase tracking-wider text-emerald-200/80">
                          RRR
                        </div>
                        <div className="text-lg font-extrabold text-sky-200 sm:text-xl">
                          {scorecard.requiredRunRate.toFixed(2)}
                        </div>
                      </div>
                    )}
                </div>
              </div>

              {(scorecard.result || scorecard.runsRequired !== undefined) && (
                <div className="mt-2 inline-block rounded-lg bg-cricket-950/60 px-2.5 py-1 text-xs font-semibold text-amber-200">
                  {scorecard.result
                    ? scorecard.result
                    : `${scorecard.battingTeam} need ${scorecard.runsRequired} off ${scorecard.ballsRemaining} balls`}
                </div>
              )}

              {/* This over coloured balls inside sticky green header */}
              <div className="mt-2.5 flex items-center gap-1.5 overflow-x-auto pt-1">
                <span className="mr-1 shrink-0 text-[10px] font-bold uppercase tracking-wider text-emerald-200/90">
                  This Over
                </span>
                {latestInningsBalls.length === 0 ? (
                  <span className="text-xs text-emerald-100/70">
                    Waiting for first ball…
                  </span>
                ) : (
                  latestInningsBalls.map((b) => (
                    <BallBadge key={b.seq} ball={b} size="sm" onDark />
                  ))
                )}
              </div>
            </>
          ) : (
            <p className="py-3 text-sm text-emerald-100">
              No scorecard available yet.
            </p>
          )}
        </section>
      </header>

      <main className="mx-auto max-w-5xl px-4 pb-24 pt-4 md:pb-10">
        {/* Replay catch-up toast */}
        {replayNotice && (
          <div
            role="status"
            className="mb-3 rounded-xl border border-sky-300 bg-sky-50 px-3.5 py-2 text-xs font-semibold text-sky-900 shadow-sm"
          >
            {replayNotice}
          </div>
        )}

        {error && (
          <div
            role="alert"
            className="mb-4 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900 shadow-sm"
          >
            <p className="font-bold">Connection error</p>
            <p className="mt-0.5 text-xs text-red-700">{error}</p>
            <button
              type="button"
              onClick={() => void loadMatchData(matchId)}
              className="mt-2 rounded-lg bg-red-600 px-3 py-1 text-xs font-semibold text-white hover:bg-red-700"
            >
              Retry
            </button>
          </div>
        )}

        {/* Compact Batters & Bowler rows card */}
        {scorecard && (
          <section
            aria-label="Current batters and bowler"
            className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
          >
            <div className="divide-y divide-slate-100">
              {/* Batters header */}
              <div className="grid grid-cols-[1fr_repeat(5,auto)] items-center gap-3 bg-cricket-50 px-4 py-1.5 text-[10px] font-bold uppercase tracking-wider text-cricket-900/70">
                <span>Batter</span>
                <span className="w-7 text-right">R</span>
                <span className="w-7 text-right">B</span>
                <span className="hidden w-6 text-right sm:block">4s</span>
                <span className="hidden w-6 text-right sm:block">6s</span>
                <span className="w-11 text-right">SR</span>
              </div>

              {[
                { player: scorecard.striker, striker: true },
                { player: scorecard.nonStriker, striker: false },
              ]
                .filter((row) => row.player)
                .map(({ player, striker }) => (
                  <div
                    key={player!.name}
                    className="grid grid-cols-[1fr_repeat(5,auto)] items-center gap-3 px-4 py-2 text-xs tabular-nums"
                  >
                    <span
                      className={`truncate ${
                        striker
                          ? "font-bold text-cricket-900"
                          : "font-medium text-slate-700"
                      }`}
                    >
                      {player!.name}
                      {striker ? " *" : ""}
                    </span>
                    <span className="w-7 text-right font-extrabold text-slate-900">
                      {player!.runs}
                    </span>
                    <span className="w-7 text-right text-slate-600">
                      {player!.balls}
                    </span>
                    <span className="hidden w-6 text-right text-slate-600 sm:block">
                      {player!.fours}
                    </span>
                    <span className="hidden w-6 text-right text-slate-600 sm:block">
                      {player!.sixes}
                    </span>
                    <span className="w-11 text-right text-slate-600">
                      {player!.strikeRate.toFixed(1)}
                    </span>
                  </div>
                ))}

              {/* Bowler row */}
              <div className="grid grid-cols-[1fr_repeat(4,auto)] items-center gap-3 bg-slate-50 px-4 py-1.5 text-[10px] font-bold uppercase tracking-wider text-slate-500">
                <span>Bowler</span>
                <span className="w-8 text-right">O</span>
                <span className="w-7 text-right">R</span>
                <span className="w-7 text-right">W</span>
                <span className="w-11 text-right">ECO</span>
              </div>
              <div className="grid grid-cols-[1fr_repeat(4,auto)] items-center gap-3 px-4 py-2 text-xs tabular-nums">
                <span className="truncate font-semibold text-slate-900">
                  {scorecard.currentBowler?.name ?? "—"}
                </span>
                <span className="w-8 text-right text-slate-600">
                  {scorecard.currentBowler?.overs ?? "—"}
                </span>
                <span className="w-7 text-right text-slate-600">
                  {scorecard.currentBowler?.runsConceded ?? "—"}
                </span>
                <span className="w-7 text-right font-extrabold text-cricket-900">
                  {scorecard.currentBowler?.wickets ?? "—"}
                </span>
                <span className="w-11 text-right text-slate-600">
                  {scorecard.currentBowler
                    ? scorecard.currentBowler.economy.toFixed(2)
                    : "—"}
                </span>
              </div>
            </div>
          </section>
        )}

        {/* G2: AI Innings Summary Banner */}
        {activeSummary && (
          <section
            aria-label="AI innings summary"
            className="mt-4 rounded-2xl border border-amber-300 bg-amber-50 p-4 shadow-sm"
          >
            <div className="flex items-center gap-2 text-xs font-extrabold uppercase tracking-wider text-amber-900">
              <Sparkles className="h-4 w-4 text-amber-600" />
              {activeSummary.title}
            </div>
            <ul className="mt-2 space-y-1 text-sm text-amber-950">
              {activeSummary.highlights.map((h, i) => (
                <li key={i} className="flex gap-2">
                  <span className="font-bold text-amber-700">{i + 1}.</span>
                  <span>{h}</span>
                </li>
              ))}
            </ul>
          </section>
        )}

        {/* Desktop inline tabs (phones use bottom tab bar) */}
        <nav
          aria-label="Match centre sections"
          className="mt-4 hidden grid-cols-4 gap-1 rounded-xl border border-slate-200 bg-white p-1 shadow-sm md:grid"
        >
          {navItems.map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              aria-current={tab === id ? "page" : undefined}
              className={`flex items-center justify-center gap-1.5 rounded-lg py-2 text-sm font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cricket-700 ${
                tab === id
                  ? "bg-cricket-900 text-white shadow-sm"
                  : "text-slate-600 hover:bg-slate-100 hover:text-slate-900"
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
              aria-label="Ball-by-ball commentary grouped by over"
              className="space-y-3"
            >
              {overGroups.length === 0 ? (
                <div className="rounded-2xl border border-slate-200 bg-white px-4 py-10 text-center text-sm text-slate-500 shadow-sm">
                  No deliveries bowled yet. Live commentary updates automatically.
                </div>
              ) : (
                overGroups.map((group) => (
                  <div
                    key={group.key}
                    className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
                  >
                    {/* Over group header */}
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-200 bg-cricket-50 px-4 py-2">
                      <div className="flex items-center gap-2 text-xs">
                        <span className="rounded-md bg-cricket-900 px-2 py-0.5 text-[11px] font-extrabold text-white tabular-nums">
                          OV {group.over + 1}
                        </span>
                        <span className="font-bold text-slate-800">
                          {group.battingTeam} · Inn {group.innings}
                        </span>
                        <span className="text-slate-500 hidden sm:inline">
                          ({group.bowler})
                        </span>
                      </div>
                      <div className="flex items-center gap-2">
                        <div className="flex items-center gap-1">
                          {[...group.balls].reverse().map((b) => (
                            <BallBadge key={b.seq} ball={b} size="sm" />
                          ))}
                        </div>
                        <span className="text-xs font-extrabold text-cricket-900 tabular-nums">
                          {group.totalRuns} run{group.totalRuns === 1 ? "" : "s"}
                          {group.wickets > 0 ? ` · ${group.wickets}W` : ""}
                        </span>
                      </div>
                    </div>

                    {/* Deliveries inside this over */}
                    <ul className="divide-y divide-slate-100">
                      {group.balls.map((ball) => (
                        <li
                          key={ball.seq}
                          className="flex items-start gap-3 px-4 py-3 hover:bg-slate-50/80"
                        >
                          <div className="flex w-10 shrink-0 flex-col items-center gap-1">
                            <span className="text-[11px] font-bold text-slate-500 tabular-nums">
                              {ball.over}.{ball.ball}
                            </span>
                            <BallBadge ball={ball} size="sm" />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-x-2 text-xs text-slate-600">
                              <span className="font-bold text-slate-900">
                                {ball.bowler} to {ball.batter}
                              </span>
                              <span className="text-slate-400 tabular-nums">
                                #{ball.seq}
                              </span>
                            </div>
                            <p className="mt-1 text-sm leading-snug text-slate-700">
                              {ball.commentary ?? (
                                <span className="italic text-slate-400">
                                  Generating AI commentary…
                                </span>
                              )}
                            </p>
                          </div>
                        </li>
                      ))}
                    </ul>
                  </div>
                ))
              )}
            </section>
          )}

          {tab === "predict" && (
            <div className="grid gap-4 lg:grid-cols-2">
              <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-sm font-extrabold text-slate-900">
                    Predict next over runs
                  </h2>
                  <span className="rounded-full bg-cricket-100 px-2.5 py-0.5 text-[11px] font-bold text-cricket-900">
                    Exact +10 · Next +3
                  </span>
                </div>

                {openTarget ? (
                  <>
                    <p className="mt-2 text-xs text-slate-600">
                      Open now:{" "}
                      <strong>
                        Innings {openTarget.innings}, Over {openTarget.over + 1}
                      </strong>
                      . Locks automatically when the first ball of that over is
                      bowled.
                    </p>
                    <div className="mt-3 grid grid-cols-3 gap-2">
                      {(["0-5", "6-10", "11+"] as const).map((bucket) => (
                        <button
                          key={bucket}
                          type="button"
                          disabled={predLoading}
                          onClick={() => void handlePredict(bucket)}
                          className="rounded-xl border border-cricket-700/30 bg-cricket-50 py-3 text-center text-sm font-black text-cricket-900 transition hover:bg-cricket-900 hover:text-white focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cricket-700 disabled:opacity-50"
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
                  <p className="mt-3 text-xs text-slate-500">
                    Waiting for the next over or new game to open predictions.
                  </p>
                )}

                {predStatus && (
                  <p className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-900">
                    {predStatus}
                  </p>
                )}
                {predError && (
                  <p
                    role="alert"
                    className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs font-medium text-red-700"
                  >
                    {predError}
                  </p>
                )}

                {!user && (
                  <button
                    type="button"
                    onClick={() => setAuthOpen(true)}
                    className="mt-3 w-full rounded-xl bg-cricket-900 py-2 text-xs font-bold text-white hover:bg-cricket-800"
                  >
                    Sign in to predict and score points
                  </button>
                )}

                {predictions.length > 0 && (
                  <div className="mt-4 border-t border-slate-100 pt-3">
                    <h3 className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
                      Your predictions
                    </h3>
                    <ul className="mt-2 space-y-1.5 text-xs">
                      {predictions.slice(0, 8).map((p) => (
                        <li
                          key={p.id}
                          className="flex items-center justify-between rounded-lg bg-slate-50 px-3 py-1.5"
                        >
                          <span className="text-slate-700">
                            Inn {p.innings} · Ov {p.over + 1} · Pick{" "}
                            <strong className="text-slate-900">{p.bucket}</strong>
                          </span>
                          {p.settled ? (
                            <span
                              className={`font-bold ${
                                p.points === 10
                                  ? "text-emerald-700"
                                  : p.points === 3
                                    ? "text-amber-700"
                                    : "text-slate-500"
                              }`}
                            >
                              {p.actualRuns} runs (+{p.points})
                            </span>
                          ) : (
                            <span className="font-semibold text-sky-700">
                              Pending
                            </span>
                          )}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>

              <section className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm">
                <div className="flex items-center gap-2">
                  <Award className="h-4 w-4 text-amber-600" />
                  <h2 className="text-sm font-extrabold text-slate-900">
                    Live leaderboard
                  </h2>
                </div>
                {leaderboard.length === 0 ? (
                  <div className="mt-4 flex flex-col items-center gap-2 py-4 text-center">
                    <img
                      src="/empty.webp"
                      alt=""
                      className="h-28 w-28 rounded-2xl object-cover shadow-sm"
                    />
                    <p className="text-xs text-slate-500">
                      No settled predictions yet. Make a pick before the next
                      over starts!
                    </p>
                  </div>
                ) : (
                  <ul className="mt-3 divide-y divide-slate-100 text-sm">
                    {leaderboard.map((entry) => (
                      <li
                        key={entry.userId}
                        className="flex items-center justify-between py-2"
                      >
                        <div className="flex items-center gap-2.5">
                          <span className="flex h-6 w-6 items-center justify-center rounded-full bg-cricket-100 text-xs font-extrabold text-cricket-900 tabular-nums">
                            {entry.rank}
                          </span>
                          <div>
                            <div className="font-bold text-slate-900">
                              {entry.userName}
                            </div>
                            <div className="text-[11px] text-slate-500">
                              {entry.exactHits} exact · {entry.adjacentHits}{" "}
                              close · {entry.predictions} picks
                            </div>
                          </div>
                        </div>
                        <span className="text-base font-black text-cricket-900 tabular-nums">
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
              className="flex h-[26rem] flex-col rounded-2xl border border-slate-200 bg-white shadow-sm"
            >
              <div className="flex items-center justify-between border-b border-slate-100 px-4 py-3">
                <h2 className="text-sm font-extrabold text-slate-900">
                  Fan chat
                </h2>
                <span className="text-[11px] font-medium text-slate-500">
                  5 msgs / 10s · AI moderated
                </span>
              </div>

              <div className="flex-1 space-y-2 overflow-y-auto px-4 py-3">
                {chatMessages.length === 0 ? (
                  <div className="flex flex-col items-center gap-2 py-8 text-center">
                    <img
                      src="/empty.webp"
                      alt=""
                      className="h-28 w-28 rounded-2xl object-cover shadow-sm"
                    />
                    <p className="text-xs text-slate-500">
                      No messages yet. Cheer your team!
                    </p>
                  </div>
                ) : (
                  chatMessages.map((msg) => (
                    <div
                      key={msg.id}
                      className="rounded-xl border border-slate-100 bg-slate-50 px-3 py-2 text-sm"
                    >
                      <div className="flex items-center gap-2 text-[11px]">
                        <span className="font-bold text-cricket-900">
                          {msg.userName}
                        </span>
                        {msg.role === "admin" && (
                          <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900">
                            ADMIN
                          </span>
                        )}
                      </div>
                      <p className="mt-0.5 break-words text-slate-800">
                        {msg.text}
                      </p>
                    </div>
                  ))
                )}
                <div ref={chatEndRef} />
              </div>

              <form
                onSubmit={handleSendChat}
                className="border-t border-slate-100 p-3"
              >
                {chatError && (
                  <p
                    role="alert"
                    className="mb-2 rounded-lg border border-red-200 bg-red-50 px-3 py-1.5 text-xs font-medium text-red-700"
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
                    className="flex-1 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder-slate-400 focus:border-cricket-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cricket-700/30"
                  />
                  <button
                    type="submit"
                    disabled={chatSending}
                    aria-label="Send message"
                    className="inline-flex items-center justify-center rounded-xl bg-cricket-900 px-3.5 py-2 text-sm font-bold text-white hover:bg-cricket-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cricket-700 disabled:opacity-50"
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
              className="rounded-2xl border border-slate-200 bg-white p-4 shadow-sm"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="flex items-center gap-1.5 text-sm font-extrabold text-slate-900">
                  <Sparkles className="h-4 w-4 text-cricket-700" />
                  Ask the match
                </h2>
                <span className="text-[11px] font-semibold text-cricket-700">
                  Grounded strictly in stored data
                </span>
              </div>

              <div className="mt-3 flex flex-wrap gap-1.5">
                {QUICK_QUESTIONS.map((q) => (
                  <button
                    key={q}
                    type="button"
                    onClick={() => void handleAsk(q)}
                    className="rounded-full border border-slate-200 bg-cricket-50 px-2.5 py-1 text-[11px] font-medium text-cricket-900 hover:border-cricket-700 hover:bg-cricket-100"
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
                  className="flex-1 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder-slate-400 focus:border-cricket-700 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cricket-700/30"
                />
                {voiceSupported && (
                  <button
                    type="button"
                    onClick={handleVoiceAsk}
                    disabled={askLoading}
                    aria-label={
                      listening
                        ? "Listening for your question"
                        : "Ask using voice"
                    }
                    title={listening ? "Listening..." : "Ask using voice"}
                    className={`inline-flex items-center justify-center rounded-xl border px-3 py-2 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cricket-700 disabled:opacity-50 ${
                      listening
                        ? "border-red-400 bg-red-50 text-red-700 animate-pulse"
                        : "border-slate-300 bg-cricket-50 text-cricket-900 hover:border-cricket-700"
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
                  className="rounded-xl bg-cricket-900 px-4 py-2 text-sm font-bold text-white hover:bg-cricket-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cricket-700 disabled:opacity-50"
                >
                  {askLoading ? "…" : "Ask"}
                </button>
              </form>
              {voiceError && (
                <p role="alert" className="mt-2 text-xs font-medium text-amber-800">
                  {voiceError}
                </p>
              )}

              <div className="mt-4 space-y-2.5">
                {qaHistory.length === 0 ? (
                  <p className="py-6 text-center text-xs text-slate-500">
                    Try a question above. Out-of-scope questions are refused
                    instead of hallucinated.
                  </p>
                ) : (
                  qaHistory.map((item) => (
                    <div
                      key={item.id}
                      className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-sm"
                    >
                      <div className="text-xs font-bold text-cricket-900">
                        Q: {item.question}
                      </div>
                      <p className="mt-1 text-slate-800">{item.answer}</p>
                    </div>
                  ))
                )}
              </div>
            </section>
          )}
        </div>
      </main>

      {/* Fixed Bottom Tabs for Phones */}
      <nav
        aria-label="Mobile match centre navigation"
        className="fixed inset-x-0 bottom-0 z-40 grid grid-cols-4 border-t border-slate-200 bg-white/95 backdrop-blur-md pb-safe md:hidden"
      >
        {navItems.map(({ id, label, icon: Icon }) => {
          const active = tab === id;
          return (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              aria-current={active ? "page" : undefined}
              className={`flex flex-col items-center justify-center gap-0.5 py-2 text-[11px] font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-cricket-700 ${
                active ? "text-cricket-900" : "text-slate-500"
              }`}
            >
              <span
                className={`flex h-7 w-12 items-center justify-center rounded-full transition ${
                  active ? "bg-cricket-100 text-cricket-900" : ""
                }`}
              >
                <Icon className="h-4 w-4" />
              </span>
              {label}
            </button>
          );
        })}
      </nav>

      <AuthModal
        open={authOpen}
        onClose={() => setAuthOpen(false)}
        onSuccess={handleAuthSuccess}
      />
    </div>
  );
}
