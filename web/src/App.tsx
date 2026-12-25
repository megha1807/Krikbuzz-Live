import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  ArrowLeft,
  Award,
  BarChart3,
  MessageSquare,
  Mic,
  MicOff,
  Play,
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
import { InitialAvatar } from "./components/Avatar.tsx";
import { RunsPerOverChart } from "./components/RunsPerOverChart.tsx";
import { navigate, parseRoute, type AppRoute } from "./router.ts";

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

interface EventBanner {
  id: number;
  kind: "FOUR" | "SIX" | "WICKET";
  detail: string;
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
  const [route, setRoute] = useState<AppRoute>(() =>
    parseRoute(window.location.pathname)
  );
  const [matches, setMatches] = useState<MatchInfo[]>([]);
  const [match, setMatch] = useState<MatchInfo | null>(null);
  const [scorecard, setScorecard] = useState<Scorecard | null>(() => {
    const initial = parseRoute(window.location.pathname);
    const id = initial.name === "home" ? "demo" : initial.matchId;
    try {
      const cached = localStorage.getItem(`${SCORECARD_CACHE_PREFIX}${id}`);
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
  const [eventBanner, setEventBanner] = useState<EventBanner | null>(null);
  const [isScrolled, setIsScrolled] = useState(false);

  useEffect(() => {
    const onScroll = () => setIsScrolled(window.scrollY > 90);
    onScroll();
    window.addEventListener("scroll", onScroll, { passive: true });
    return () => window.removeEventListener("scroll", onScroll);
  }, []);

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
  const bannerTimerRef = useRef<number | null>(null);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const activeMatchId = route.name === "home" ? "demo" : route.matchId;

  // Listen for browser back/forward + pushState navigation
  useEffect(() => {
    const onPop = () => setRoute(parseRoute(window.location.pathname));
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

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

  // Always load match list for home page and switcher
  useEffect(() => {
    api
      .listMatches()
      .then((res) => setMatches(res.matches))
      .catch(() => {
        // Keep cached/fallback UI on offline
      });
  }, [route.name]);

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

  // Hydrate match data whenever viewing /match/:id or /leaderboard/:id
  const loadMatchData = useCallback(
    async (id: string, mode: "match" | "leaderboard") => {
      setLoading(true);
      setError(null);
      // Load cached scorecard immediately for offline support
      try {
        const cached = localStorage.getItem(`${SCORECARD_CACHE_PREFIX}${id}`);
        if (cached) setScorecard(JSON.parse(cached) as Scorecard);
      } catch {
        // ignore cache error
      }
      try {
        if (mode === "leaderboard") {
          const [matchesRes, lbRes] = await Promise.all([
            api.listMatches(),
            api.getLeaderboard(id),
          ]);
          setMatches(matchesRes.matches);
          setMatch(matchesRes.matches.find((m) => m.id === id) ?? null);
          setLeaderboard(lbRes.leaderboard);
          return;
        }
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
    if (route.name === "home") {
      setLoading(false);
      setError(null);
      return;
    }
    void loadMatchData(route.matchId, route.name);
  }, [route, loadMatchData]);

  // Trigger animated FOUR / SIX / WICKET banner on live balls
  const triggerBanner = useCallback((ball: BallEvent) => {
    let kind: EventBanner["kind"] | null = null;
    let detail = "";
    if (ball.wicket) {
      kind = "WICKET";
      detail = `${ball.dismissedBatter ?? ball.batter} out b ${ball.bowler}`;
    } else if (ball.runsBat === 6) {
      kind = "SIX";
      detail = `${ball.batter} launches ${ball.bowler} for 6!`;
    } else if (ball.runsBat === 4) {
      kind = "FOUR";
      detail = `${ball.batter} cracks ${ball.bowler} for 4!`;
    }
    if (!kind) return;

    setEventBanner({ id: ball.seq, kind, detail });
    if (bannerTimerRef.current !== null) {
      window.clearTimeout(bannerTimerRef.current);
    }
    bannerTimerRef.current = window.setTimeout(() => {
      setEventBanner((prev) => (prev?.id === ball.seq ? null : prev));
    }, 2700);
  }, []);

  // WebSocket live hub connection — ONLY on /match/:id, cleanly closed on switch/unmount
  useEffect(() => {
    if (route.name !== "match") {
      wsRef.current?.close();
      wsRef.current = null;
      return;
    }

    const currentMatchId = route.matchId;
    let unmounted = false;
    let attempt = 0;
    let initialReplayDone = false;

    function connect() {
      if (unmounted) return;
      // Ensure no lingering socket before opening a new one
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }

      setWsStatus(attempt === 0 ? "connecting" : "reconnecting");
      const ws = new WebSocket(getWsUrl(currentMatchId, lastSeqRef.current));
      wsRef.current = ws;

      ws.onopen = () => {
        if (unmounted || wsRef.current !== ws) return;
        attempt = 0;
        setWsStatus("live");
      };

      ws.onmessage = (event) => {
        if (unmounted || wsRef.current !== ws) return;
        const msg = JSON.parse(String(event.data)) as WsServerMessage;

        if (msg.type === "ball") {
          const isNew = msg.seq > lastSeqRef.current;
          lastSeqRef.current = Math.max(lastSeqRef.current, msg.seq);
          setScorecard(msg.scorecard);
          localStorage.setItem(
            `${SCORECARD_CACHE_PREFIX}${currentMatchId}`,
            JSON.stringify(msg.scorecard)
          );
          setBalls((prev) => {
            if (prev.some((b) => b.seq === msg.seq)) return prev;
            return [msg.ball, ...prev].slice(0, 60);
          });
          if (isNew && initialReplayDone) {
            triggerBanner(msg.ball);
          }
          setOpenTarget((prev) => {
            const nextOver = msg.ball.over + 1;
            if (match && nextOver >= match.oversPerInnings) {
              return msg.ball.innings === 1 ? { innings: 2, over: 0 } : null;
            }
            if (
              !prev ||
              prev.innings !== msg.ball.innings ||
              prev.over <= msg.ball.over
            ) {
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
          initialReplayDone = true;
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
          if (token) void refreshPredictions(currentMatchId, token);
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
        if (unmounted || wsRef.current !== ws) return;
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
      if (wsRef.current) {
        wsRef.current.onclose = null;
        wsRef.current.close();
        wsRef.current = null;
      }
    };
  }, [route, match, token, refreshPredictions, triggerBanner]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: "smooth" });
  }, [chatMessages, tab]);

  const handleCloseAuth = useCallback(() => setAuthOpen(false), []);

  function handleAuthSuccess(newToken: string, newUser: PublicUser) {
    localStorage.setItem(TOKEN_KEY, newToken);
    setToken(newToken);
    setUser(newUser);
    if (route.name === "match") {
      void refreshPredictions(route.matchId, newToken);
    }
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
      await api.submitPrediction(activeMatchId, token, {
        innings: openTarget.innings,
        over: openTarget.over,
        bucket,
      });
      setPredStatus(
        `Locked in "${bucket}" for Innings ${openTarget.innings}, Over ${openTarget.over + 1}.`
      );
      await refreshPredictions(activeMatchId, token);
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
      const res = await api.sendChat(activeMatchId, token, text);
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
      const res = await api.askMatch(activeMatchId, q);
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
      await api.simulateBall(activeMatchId, token);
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

  // Chase progress % for gold bar
  const chasePct =
    scorecard && scorecard.target && scorecard.target > 0
      ? Math.min(100, Math.round((scorecard.runs / scorecard.target) * 100))
      : 0;

  const navItems = [
    { id: "feed", label: "Balls", icon: Activity },
    { id: "predict", label: "Predict", icon: Trophy },
    { id: "chat", label: "Chat", icon: MessageSquare },
    { id: "ask", label: "Ask AI", icon: Sparkles },
  ] as const;

  const topBrandBar = (showBackToHome = false) => (
    <div className="mx-auto flex max-w-6xl items-center justify-between gap-2 px-4 py-3 border-b border-white/15">
      <div className="flex items-center gap-2 min-w-0">
        {showBackToHome && (
          <button
            type="button"
            onClick={() => navigate({ name: "home" })}
            aria-label="Back to home"
            className="rounded-lg bg-white/10 p-1.5 text-white hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
          >
            <ArrowLeft className="h-4 w-4" />
          </button>
        )}
        <button
          type="button"
          onClick={() => navigate({ name: "home" })}
          className="flex items-center gap-2 text-left min-w-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 rounded-lg"
        >
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-amber-400 text-cricket-950 shadow-md">
            <Zap className="h-5 w-5 fill-current" />
          </span>
          <span className="min-w-0">
            <span className="block whitespace-nowrap text-sm font-black tracking-tight text-white leading-tight sm:text-base">
              Krikbuzz Live
            </span>
            <span className="hidden text-[11px] font-medium text-emerald-100/90 sm:block">
              Broadcast Match Centre
            </span>
          </span>
        </button>
      </div>

      <div className="flex items-center gap-1.5 shrink-0 sm:gap-2">
        {route.name === "match" && (
          <span
            className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-bold tracking-wide sm:px-2.5 ${
              wsStatus === "live"
                ? "border-emerald-300/60 bg-emerald-500/25 text-white"
                : "border-amber-300/70 bg-amber-400/25 text-amber-100"
            }`}
            aria-live="polite"
            aria-label={wsStatus === "live" ? "Live connection active" : "Reconnecting"}
          >
            {wsStatus === "live" ? (
              <>
                <span className="relative flex h-2 w-2 live-dot">
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-300" />
                </span>
                <Wifi className="h-3 w-3 hidden sm:inline" />
                <span className="hidden sm:inline">LIVE</span>
              </>
            ) : (
              <>
                <WifiOff className="h-3 w-3" />
                <span className="hidden sm:inline">Syncing</span>
              </>
            )}
          </span>
        )}

        <button
          type="button"
          onClick={() =>
            navigate({ name: "leaderboard", matchId: activeMatchId })
          }
          aria-label="Open leaderboard page"
          className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-xs font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 sm:px-2.5 ${
            route.name === "leaderboard"
              ? "bg-amber-400 text-cricket-950"
              : "bg-white/15 text-white hover:bg-white/25"
          }`}
        >
          <Trophy className="h-3.5 w-3.5" />
          <span className="hidden sm:inline">Leaderboard</span>
        </button>

        {user?.role === "admin" && route.name === "match" && (
          <button
            type="button"
            onClick={handleAdminSimulate}
            disabled={simLoading}
            className="hidden md:inline-flex items-center gap-1 rounded-lg border border-amber-300/50 bg-amber-400/25 px-2.5 py-1 text-xs font-bold text-amber-100 hover:bg-amber-400/35 disabled:opacity-50"
          >
            <Radio className="h-3.5 w-3.5" />
            {simLoading ? "Bowling…" : "Bowl next"}
          </button>
        )}

        {user ? (
          <div className="flex items-center gap-1">
            <span className="hidden sm:inline-flex items-center gap-1 rounded-lg bg-cricket-950/50 px-2.5 py-1 text-xs font-semibold text-white">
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
              className="rounded-lg bg-white/10 p-1.5 text-white hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
            >
              <LogOut className="h-4 w-4" />
            </button>
          </div>
        ) : (
          <button
            type="button"
            onClick={() => setAuthOpen(true)}
            className="rounded-lg bg-white px-3 py-1 text-xs font-extrabold text-cricket-900 shadow-md hover:bg-amber-50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
          >
            Sign in
          </button>
        )}
      </div>
    </div>
  );

  // ==================== HOME VIEW (/) ====================
  if (route.name === "home") {
    return (
      <div className="min-h-screen page-pattern-bg text-slate-900">
        <header className="hero-stadium-bg text-white shadow-xl">
          {topBrandBar(false)}
          <div className="mx-auto max-w-6xl px-4 py-12 sm:py-16">
            <div className="inline-flex items-center gap-2 rounded-full bg-amber-400/20 border border-amber-300/50 px-3 py-1 text-xs font-bold text-amber-200">
              <span className="relative flex h-2 w-2 live-dot">
                <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-300" />
              </span>
              Real-time ball-by-ball with AI commentary
            </div>
            <h1 className="mt-4 max-w-2xl text-3xl font-black tracking-tight text-white sm:text-5xl">
              Every ball, every over, live under a second.
            </h1>
            <p className="mt-3 max-w-xl text-sm text-emerald-100/95 sm:text-base">
              Follow live scorecards, predict runs per over, chat with fans, and
              ask grounded AI questions straight from stored ball data.
            </p>
            <div className="mt-6 flex flex-wrap gap-3">
              <button
                type="button"
                onClick={() => navigate({ name: "match", matchId: "demo" })}
                className="inline-flex items-center gap-2 rounded-xl bg-amber-400 px-5 py-3 text-sm font-black text-cricket-950 shadow-lg transition hover:bg-amber-300 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-white"
              >
                <Play className="h-4 w-4 fill-current" />
                Watch live demo
              </button>
              <button
                type="button"
                onClick={() =>
                  navigate({ name: "leaderboard", matchId: "demo" })
                }
                className="inline-flex items-center gap-2 rounded-xl border border-white/30 bg-white/10 px-5 py-3 text-sm font-bold text-white backdrop-blur-sm transition hover:bg-white/20 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300"
              >
                <Trophy className="h-4 w-4 text-amber-300" />
                View leaderboard
              </button>
            </div>
          </div>
        </header>

        <main className="mx-auto max-w-6xl px-4 py-8">
          <div className="mb-4 flex items-center justify-between">
            <h2 className="text-lg font-black text-cricket-950">
              Live &amp; Featured Matches
            </h2>
            <span className="text-xs font-semibold text-slate-500">
              {matches.length || 1} available
            </span>
          </div>

          <div className="grid gap-4 md:grid-cols-2">
            {(matches.length > 0
              ? matches
              : [
                  {
                    id: "demo",
                    title: "India vs Australia · Live Demo",
                    teamA: "India",
                    teamB: "Australia",
                    shortA: "IND",
                    shortB: "AUS",
                    format: "T5 Demo",
                    venue: "Wankhede Stadium, Mumbai",
                    oversPerInnings: 5,
                    status: "live" as const,
                    currentSeq: 0,
                    currentGameNo: 1,
                    currentInnings: 1 as const,
                    updatedAt: "",
                  },
                ]
            ).map((m) => (
              <article
                key={m.id}
                className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-md transition hover:shadow-lg"
              >
                <div className="flex items-center justify-between bg-cricket-900 px-4 py-2 text-xs text-white">
                  <span className="font-bold uppercase tracking-wider text-emerald-200">
                    {m.format} · {m.venue}
                  </span>
                  <span
                    className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-extrabold uppercase ${
                      m.status === "live"
                        ? "bg-red-600 text-white"
                        : "bg-white/20 text-emerald-100"
                    }`}
                  >
                    {m.status}
                  </span>
                </div>
                <div className="p-5">
                  <div className="flex items-center justify-between gap-4">
                    <div className="flex items-center gap-3 min-w-0">
                      <InitialAvatar name={m.shortA} tone="blue" size="lg" />
                      <div className="min-w-0">
                        <div className="truncate text-base font-black text-slate-900">
                          {m.teamA}
                        </div>
                        <div className="text-xs font-medium text-slate-500">
                          {m.shortA}
                        </div>
                      </div>
                    </div>
                    <span className="text-xs font-black text-slate-400">VS</span>
                    <div className="flex items-center gap-3 min-w-0 text-right">
                      <div className="min-w-0">
                        <div className="truncate text-base font-black text-slate-900">
                          {m.teamB}
                        </div>
                        <div className="text-xs font-medium text-slate-500">
                          {m.shortB}
                        </div>
                      </div>
                      <InitialAvatar name={m.shortB} tone="gold" size="lg" />
                    </div>
                  </div>
                  <div className="mt-5 flex flex-wrap gap-2">
                    <button
                      type="button"
                      onClick={() => navigate({ name: "match", matchId: m.id })}
                      className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-cricket-900 px-4 py-2.5 text-sm font-bold text-white transition hover:bg-cricket-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cricket-700"
                    >
                      <Play className="h-4 w-4 fill-current" />
                      Watch live
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        navigate({ name: "leaderboard", matchId: m.id })
                      }
                      className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-sm font-bold text-amber-900 transition hover:bg-amber-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-500"
                    >
                      <Trophy className="h-4 w-4" />
                      Leaderboard
                    </button>
                  </div>
                </div>
              </article>
            ))}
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

  // ==================== LEADERBOARD VIEW (/leaderboard/:id) ====================
  if (route.name === "leaderboard") {
    return (
      <div className="min-h-screen page-pattern-bg text-slate-900">
        <header className="header-stadium-bg text-white shadow-lg">
          {topBrandBar(true)}
          <div className="mx-auto max-w-4xl px-4 py-7">
            <div className="inline-flex items-center gap-1.5 rounded-full bg-amber-400/20 border border-amber-300/50 px-3 py-0.5 text-xs font-bold text-amber-200">
              <Trophy className="h-3.5 w-3.5" />
              Predictions Leaderboard
            </div>
            <h1 className="mt-2 text-2xl font-black text-white sm:text-3xl">
              {match?.title ?? route.matchId}
            </h1>
            <p className="mt-1 text-xs text-emerald-100/90">
              +10 points for exact over bucket · +3 points for adjacent bucket
            </p>
            <div className="mt-4 flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() =>
                  navigate({ name: "match", matchId: route.matchId })
                }
                className="inline-flex items-center gap-1.5 rounded-xl bg-amber-400 px-4 py-2 text-xs font-black text-cricket-950 hover:bg-amber-300"
              >
                <Play className="h-3.5 w-3.5 fill-current" />
                Back to live match
              </button>
              {matches.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={m.id === route.matchId}
                  onClick={() => navigate({ name: "leaderboard", matchId: m.id })}
                  className={`rounded-xl px-3 py-2 text-xs font-bold ${
                    m.id === route.matchId
                      ? "bg-white text-cricket-900"
                      : "bg-white/15 text-white hover:bg-white/25"
                  }`}
                >
                  {m.shortA} vs {m.shortB}
                </button>
              ))}
            </div>
          </div>
        </header>

        <main className="mx-auto max-w-4xl px-4 py-6">
          <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-md">
            <div className="flex items-center justify-between bg-amber-50 border-b border-amber-200 px-5 py-3">
              <h2 className="flex items-center gap-2 text-sm font-extrabold text-amber-950">
                <Award className="h-4 w-4 text-amber-600" />
                Top Predictors
              </h2>
              <span className="text-xs font-semibold text-amber-900/70">
                {leaderboard.length} ranked
              </span>
            </div>
            {loading ? (
              <p className="p-8 text-center text-sm text-slate-500">
                Loading leaderboard…
              </p>
            ) : leaderboard.length === 0 ? (
              <div className="flex flex-col items-center gap-3 p-10 text-center">
                <img
                  src="/empty.webp"
                  alt=""
                  className="h-32 w-32 rounded-2xl object-cover shadow-sm"
                />
                <p className="text-sm font-semibold text-slate-700">
                  No settled predictions yet
                </p>
                <p className="text-xs text-slate-500">
                  Head to the live match and predict the next over to claim #1!
                </p>
                <button
                  type="button"
                  onClick={() =>
                    navigate({ name: "match", matchId: route.matchId })
                  }
                  className="mt-1 rounded-xl bg-cricket-900 px-4 py-2 text-xs font-bold text-white hover:bg-cricket-800"
                >
                  Make a prediction
                </button>
              </div>
            ) : (
              <ul className="divide-y divide-slate-100">
                {leaderboard.map((entry) => (
                  <li
                    key={entry.userId}
                    className={`flex items-center justify-between px-5 py-3.5 ${
                      entry.rank === 1 ? "bg-amber-50/60" : ""
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <span
                        className={`flex h-8 w-8 items-center justify-center rounded-full text-xs font-black tabular-nums ${
                          entry.rank === 1
                            ? "bg-amber-400 text-cricket-950"
                            : entry.rank === 2
                              ? "bg-slate-300 text-slate-900"
                              : entry.rank === 3
                                ? "bg-orange-200 text-orange-950"
                                : "bg-cricket-100 text-cricket-900"
                        }`}
                      >
                        {entry.rank}
                      </span>
                      <InitialAvatar name={entry.userName} tone="green" size="md" />
                      <div>
                        <div className="font-bold text-slate-900">
                          {entry.userName}
                        </div>
                        <div className="text-xs text-slate-500">
                          {entry.exactHits} exact · {entry.adjacentHits} close ·{" "}
                          {entry.predictions} picks
                        </div>
                      </div>
                    </div>
                    <span className="text-lg font-black text-cricket-900 tabular-nums">
                      {entry.points} pts
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>
        </main>

        <AuthModal
          open={authOpen}
          onClose={() => setAuthOpen(false)}
          onSuccess={handleAuthSuccess}
        />
      </div>
    );
  }

  // ==================== MATCH CENTRE VIEW (/match/:id) ====================
  const team1Name = scorecard?.innings1?.battingTeam ?? match?.teamA ?? "Team A";
  const team2Name =
    scorecard?.innings2?.battingTeam ??
    scorecard?.innings1?.bowlingTeam ??
    match?.teamB ??
    "Team B";

  return (
    <div className="min-h-screen page-pattern-bg text-slate-900">
      {/* Taller broadcast stadium header with both teams, both scores & gold chase bar */}
      <header className="sticky top-0 z-30 header-stadium-bg text-white shadow-xl">
        {topBrandBar(true)}

        <section
          aria-label="Live scoreboard"
          className="mx-auto max-w-6xl px-4 pb-3 pt-2.5 md:pb-5 md:pt-4"
        >
          {/* Mobile compact single-line score header when scrolled */}
          {isScrolled && scorecard && (
            <div className="flex items-center justify-between gap-2 text-xs tabular-nums md:hidden">
              <div className="flex items-center gap-2 min-w-0">
                <span className="truncate font-black uppercase text-emerald-100">
                  {scorecard.battingTeam}
                </span>
                <span className="text-base font-black text-white">
                  {scorecard.runs}/{scorecard.wickets}
                </span>
                <span className="font-bold text-emerald-200">
                  ({scorecard.overs})
                </span>
              </div>
              <span className="shrink-0 font-bold text-amber-300">
                {scorecard.runsRequired !== undefined && scorecard.runsRequired > 0
                  ? `Need ${scorecard.runsRequired}`
                  : `CRR ${scorecard.runRate.toFixed(1)}`}
              </span>
            </div>
          )}

          <div className={isScrolled ? "hidden md:block" : "block"}>
          {matches.length > 1 && (
            <div className="mb-3 flex gap-1.5 overflow-x-auto pb-0.5">
              {matches.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  aria-pressed={m.id === route.matchId}
                  onClick={() => navigate({ name: "match", matchId: m.id })}
                  className={`whitespace-nowrap rounded-full px-3 py-0.5 text-[11px] font-bold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-300 ${
                    m.id === route.matchId
                      ? "bg-amber-400 text-cricket-950"
                      : "bg-white/15 text-emerald-50 hover:bg-white/25"
                  }`}
                >
                  {m.shortA} vs {m.shortB}
                  {m.id === "demo" ? " · Demo" : ""}
                </button>
              ))}
            </div>
          )}

          {loading && !scorecard ? (
            <div className="animate-pulse space-y-2 py-4">
              <div className="h-4 w-48 rounded bg-white/20" />
              <div className="h-12 w-56 rounded bg-white/20" />
            </div>
          ) : scorecard ? (
            <>
              {/* Both teams scoreboard row */}
              <div className="grid gap-3 sm:grid-cols-[1fr_auto] sm:items-end">
                <div className="space-y-2">
                  {/* Team 1 / Batting first */}
                  <div className="flex items-center justify-between gap-3 sm:justify-start">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <InitialAvatar name={team1Name} tone="dark" size="md" />
                      <span className="truncate text-sm font-extrabold uppercase tracking-wide text-emerald-100 sm:text-base">
                        {team1Name}
                      </span>
                    </div>
                    {scorecard.innings1 ? (
                      <span className="tabular-nums text-white">
                        {scorecard.currentInnings === 1 ? (
                          <>
                            <span className="text-4xl font-black leading-none sm:text-5xl">
                              {scorecard.innings1.runs}/{scorecard.innings1.wickets}
                            </span>
                            <span className="ml-2 text-base font-bold text-emerald-200">
                              ({scorecard.innings1.overs})
                            </span>
                          </>
                        ) : (
                          <span className="text-base font-bold text-emerald-100/90 sm:text-lg">
                            {scorecard.innings1.runs}/{scorecard.innings1.wickets}{" "}
                            <span className="text-xs font-medium opacity-80">
                              ({scorecard.innings1.overs})
                            </span>
                          </span>
                        )}
                      </span>
                    ) : (
                      <span className="text-xs font-medium text-emerald-200/80">
                        Yet to bat
                      </span>
                    )}
                  </div>

                  {/* Team 2 / Chasing */}
                  <div className="flex items-center justify-between gap-3 sm:justify-start">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <InitialAvatar
                        name={team2Name}
                        tone={scorecard.currentInnings === 2 ? "gold" : "dark"}
                        size="md"
                      />
                      <span className="truncate text-sm font-extrabold uppercase tracking-wide text-white sm:text-base">
                        {team2Name}
                      </span>
                    </div>
                    {scorecard.innings2 ? (
                      <span className="tabular-nums text-white">
                        <span className="text-4xl font-black leading-none sm:text-5xl">
                          {scorecard.innings2.runs}/{scorecard.innings2.wickets}
                        </span>
                        <span className="ml-2 text-base font-bold text-amber-300">
                          ({scorecard.innings2.overs})
                        </span>
                      </span>
                    ) : (
                      <span className="text-xs font-semibold text-emerald-200/80">
                        Yet to bat
                      </span>
                    )}
                  </div>
                </div>

                {/* Right metrics: CRR / Target / RRR */}
                <div className="flex shrink-0 items-end gap-4 tabular-nums sm:text-right">
                  <div>
                    <div className="text-[10px] font-bold uppercase tracking-wider text-emerald-200/85">
                      CRR
                    </div>
                    <div className="text-lg font-black text-white sm:text-2xl">
                      {scorecard.runRate.toFixed(2)}
                    </div>
                  </div>
                  {scorecard.target !== undefined && (
                    <div>
                      <div className="text-[10px] font-bold uppercase tracking-wider text-amber-200">
                        Target
                      </div>
                      <div className="text-lg font-black text-amber-300 sm:text-2xl">
                        {scorecard.target}
                      </div>
                    </div>
                  )}
                  {scorecard.requiredRunRate !== undefined &&
                    scorecard.runsRequired !== undefined &&
                    scorecard.runsRequired > 0 && (
                      <div>
                        <div className="text-[10px] font-bold uppercase tracking-wider text-sky-200">
                          RRR
                        </div>
                        <div className="text-lg font-black text-sky-200 sm:text-2xl">
                          {scorecard.requiredRunRate.toFixed(2)}
                        </div>
                      </div>
                    )}
                </div>
              </div>

              {/* Gold Chase Progress Bar */}
              {(scorecard.result || scorecard.runsRequired !== undefined) && (
                <div className="mt-3 max-w-xl">
                  <div className="mb-1 flex items-center justify-between text-xs font-bold text-amber-200">
                    <span>
                      {scorecard.result
                        ? scorecard.result
                        : `${scorecard.battingTeam} need ${scorecard.runsRequired} off ${scorecard.ballsRemaining} balls`}
                    </span>
                    {scorecard.target !== undefined && (
                      <span className="tabular-nums">{chasePct}%</span>
                    )}
                  </div>
                  <div className="h-2 w-full overflow-hidden rounded-full bg-white/20">
                    <div
                      style={{ width: `${chasePct}%` }}
                      className="h-full rounded-full bg-gradient-to-r from-amber-400 to-yellow-300 transition-all duration-500"
                    />
                  </div>
                </div>
              )}

              {/* This Over coloured balls */}
              <div className="mt-3 flex items-center gap-1.5 overflow-x-auto pt-0.5">
                <span className="mr-1 shrink-0 text-[10px] font-extrabold uppercase tracking-wider text-emerald-100/90">
                  This Over
                </span>
                {latestInningsBalls.length === 0 ? (
                  <span className="text-xs text-emerald-100/80">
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
          </div>
        </section>
      </header>

      {/* Animated FOUR / SIX / WICKET broadcast banner */}
      {eventBanner && (
        <div
          role="status"
          aria-live="assertive"
          className="pointer-events-none fixed inset-x-0 bottom-24 z-50 flex justify-center px-4 md:bottom-auto md:top-4"
        >
          <div
            className={`event-banner-anim flex items-center gap-3 rounded-2xl border-2 px-5 py-3 text-white shadow-2xl ${
              eventBanner.kind === "WICKET"
                ? "border-red-300 bg-red-600"
                : eventBanner.kind === "SIX"
                  ? "border-purple-200 bg-purple-600"
                  : "border-blue-200 bg-blue-600"
            }`}
          >
            <span className="text-xl font-black tracking-wider">
              {eventBanner.kind}!
            </span>
            <span className="text-xs font-semibold opacity-95 sm:text-sm">
              {eventBanner.detail}
            </span>
          </div>
        </div>
      )}

      <main className="mx-auto max-w-6xl px-4 pb-28 pt-4 md:pb-10">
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
              onClick={() => void loadMatchData(route.matchId, "match")}
              className="mt-2 rounded-lg bg-red-600 px-3 py-1 text-xs font-semibold text-white hover:bg-red-700"
            >
              Retry
            </button>
          </div>
        )}

        {/* Two-column desktop layout (Left: tabs + content, Right: batters/bowler/chart/summary) */}
        <div className="grid gap-4 lg:grid-cols-[1fr_360px]">
          {/* RIGHT COLUMN on desktop; on mobile only shown inside the Balls tab so other tabs open instantly at the top */}
          <aside
            className={`space-y-4 lg:order-2 ${
              tab === "feed" ? "order-2 lg:block" : "hidden lg:block"
            }`}
          >
            {/* Batters & Bowler card with tinted title strip & initial avatars */}
            {scorecard && (
              <section
                aria-label="Current batters and bowler"
                className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
              >
                <div className="flex items-center justify-between bg-cricket-900 px-4 py-2 text-xs font-extrabold uppercase tracking-wider text-white">
                  <span>On the Crease</span>
                  <span className="text-[10px] font-semibold text-amber-300">
                    * Striker
                  </span>
                </div>

                <div className="divide-y divide-slate-100">
                  {[
                    { player: scorecard.striker, striker: true },
                    { player: scorecard.nonStriker, striker: false },
                  ]
                    .filter((row) => row.player)
                    .map(({ player, striker }) => (
                      <div
                        key={player!.name}
                        className={`flex items-center justify-between gap-2 px-4 py-3 ${
                          striker ? "bg-amber-50/70" : "bg-white"
                        }`}
                      >
                        <div className="flex items-center gap-2.5 min-w-0">
                          <InitialAvatar
                            name={player!.name}
                            tone={striker ? "gold" : "slate"}
                            size="md"
                          />
                          <div className="min-w-0">
                            <div
                              className={`truncate text-sm ${
                                striker
                                  ? "font-black text-cricket-950"
                                  : "font-bold text-slate-800"
                              }`}
                            >
                              {player!.name}
                              {striker ? " *" : ""}
                            </div>
                            <div className="flex gap-2 text-[11px] font-medium text-slate-500 tabular-nums">
                              <span className="text-blue-700 font-semibold">
                                {player!.fours}×4
                              </span>
                              <span className="text-purple-700 font-semibold">
                                {player!.sixes}×6
                              </span>
                              <span>SR {player!.strikeRate.toFixed(0)}</span>
                            </div>
                          </div>
                        </div>
                        <div className="text-right tabular-nums shrink-0">
                          <div className="text-lg font-black text-slate-900 leading-none">
                            {player!.runs}
                          </div>
                          <div className="text-[11px] font-semibold text-slate-500">
                            ({player!.balls})
                          </div>
                        </div>
                      </div>
                    ))}

                  {/* Bowler strip */}
                  <div className="bg-slate-100 px-4 py-1 text-[10px] font-extrabold uppercase tracking-wider text-slate-600">
                    Current Bowler
                  </div>
                  <div className="flex items-center justify-between gap-2 px-4 py-3">
                    <div className="flex items-center gap-2.5 min-w-0">
                      <InitialAvatar
                        name={scorecard.currentBowler?.name ?? "B"}
                        tone="blue"
                        size="md"
                      />
                      <div className="min-w-0">
                        <div className="truncate text-sm font-bold text-slate-900">
                          {scorecard.currentBowler?.name ?? "—"}
                        </div>
                        <div className="text-[11px] font-medium text-slate-500 tabular-nums">
                          {scorecard.currentBowler
                            ? `${scorecard.currentBowler.overs} ov · ECO ${scorecard.currentBowler.economy.toFixed(2)}`
                            : "—"}
                        </div>
                      </div>
                    </div>
                    <div className="text-right tabular-nums shrink-0">
                      <div className="text-lg font-black text-cricket-900 leading-none">
                        {scorecard.currentBowler
                          ? `${scorecard.currentBowler.wickets}/${scorecard.currentBowler.runsConceded}`
                          : "—"}
                      </div>
                      <div className="text-[10px] font-bold uppercase text-red-600">
                        W / R
                      </div>
                    </div>
                  </div>
                </div>
              </section>
            )}

            {/* Runs per over chart card */}
            <section
              aria-label="Runs per over chart"
              className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
            >
              <div className="flex items-center justify-between bg-cricket-50 border-b border-cricket-100 px-4 py-2">
                <h2 className="flex items-center gap-1.5 text-xs font-extrabold uppercase tracking-wider text-cricket-900">
                  <BarChart3 className="h-4 w-4 text-cricket-700" />
                  Runs Per Over
                </h2>
                <span className="flex items-center gap-2 text-[10px] font-semibold text-slate-500">
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-cricket-700" />
                    Inn 1
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-amber-500" />
                    Inn 2
                  </span>
                  <span className="inline-flex items-center gap-1">
                    <span className="h-2 w-2 rounded-full bg-red-500" />W
                  </span>
                </span>
              </div>
              <div className="px-4 pb-3">
                <RunsPerOverChart balls={balls} />
              </div>
            </section>

            {/* G2: AI Innings Summary Card */}
            {activeSummary && (
              <section
                aria-label="AI innings summary"
                className="overflow-hidden rounded-2xl border border-amber-300 bg-white shadow-sm"
              >
                <div className="flex items-center gap-2 bg-amber-100 border-b border-amber-200 px-4 py-2 text-xs font-extrabold uppercase tracking-wider text-amber-950">
                  <Sparkles className="h-4 w-4 text-amber-600" />
                  {activeSummary.title}
                </div>
                <ul className="space-y-2 p-4 text-xs text-slate-800 sm:text-sm">
                  {activeSummary.highlights.map((h, i) => (
                    <li key={i} className="flex gap-2">
                      <span className="font-black text-amber-600">{i + 1}.</span>
                      <span>{h}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </aside>

          {/* LEFT COLUMN: Tabs + Content */}
          <div className="order-1 min-w-0 lg:order-1">
            {/* Desktop inline tabs (phones use bottom tab bar) */}
            <nav
              aria-label="Match centre sections"
              className="mb-4 hidden grid-cols-4 gap-1 rounded-xl border border-slate-200 bg-white p-1 shadow-sm md:grid"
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
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-cricket-100 bg-cricket-50 px-4 py-2.5">
                        <div className="flex items-center gap-2 text-xs">
                          <span className="rounded-md bg-cricket-900 px-2 py-0.5 text-[11px] font-extrabold text-white tabular-nums">
                            OV {group.over + 1}
                          </span>
                          <span className="font-bold text-slate-900">
                            {group.battingTeam} · Inn {group.innings}
                          </span>
                          <span className="hidden text-slate-500 sm:inline">
                            ({group.bowler})
                          </span>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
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

                      <ul className="divide-y divide-slate-100">
                        {group.balls.map((ball) => (
                          <li
                            key={ball.seq}
                            className={`flex items-start gap-3 px-4 py-3 ${
                              ball.wicket
                                ? "bg-red-50/60"
                                : ball.runsBat === 6
                                  ? "bg-purple-50/50"
                                  : ball.runsBat === 4
                                    ? "bg-blue-50/50"
                                    : "hover:bg-slate-50/80"
                            }`}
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
                                {ball.commentary ??
                                  (ball.wicket
                                    ? `${ball.over}.${ball.ball} WICKET! ${ball.dismissedBatter ?? ball.batter} out off ${ball.bowler}.`
                                    : `${ball.over}.${ball.ball} ${ball.batter} scores ${ball.totalRuns} run${ball.totalRuns === 1 ? "" : "s"} off ${ball.bowler}.`)}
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
              <div className="grid gap-4 md:grid-cols-2">
                <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
                  <div className="flex items-center justify-between gap-2 bg-cricket-50 border-b border-cricket-100 px-4 py-2.5">
                    <h2 className="text-xs font-extrabold uppercase tracking-wider text-cricket-900">
                      Predict Next Over
                    </h2>
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-extrabold text-amber-900">
                      +10 / +3 pts
                    </span>
                  </div>
                  <div className="p-4">
                    {openTarget ? (
                      <>
                        <p className="text-xs text-slate-600">
                          Open now:{" "}
                          <strong>
                            Innings {openTarget.innings}, Over{" "}
                            {openTarget.over + 1}
                          </strong>
                          . Locks when the first ball is bowled.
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
                      <p className="text-xs text-slate-500">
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
                                <strong className="text-slate-900">
                                  {p.bucket}
                                </strong>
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
                                <span className="font-semibold text-blue-700">
                                  Pending
                                </span>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                </section>

                <section className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
                  <div className="flex items-center justify-between bg-amber-50 border-b border-amber-200 px-4 py-2.5">
                    <h2 className="flex items-center gap-1.5 text-xs font-extrabold uppercase tracking-wider text-amber-950">
                      <Award className="h-4 w-4 text-amber-600" />
                      Leaderboard
                    </h2>
                    <button
                      type="button"
                      onClick={() =>
                        navigate({ name: "leaderboard", matchId: route.matchId })
                      }
                      className="text-[11px] font-bold text-amber-900 underline hover:text-amber-700"
                    >
                      Full view
                    </button>
                  </div>
                  <div className="p-4">
                    {leaderboard.length === 0 ? (
                      <div className="flex flex-col items-center gap-2 py-2 text-center">
                        <img
                          src="/empty.webp"
                          alt=""
                          className="h-24 w-24 rounded-2xl object-cover shadow-sm"
                        />
                        <p className="text-xs text-slate-500">
                          No settled predictions yet. Make a pick before the next
                          over starts!
                        </p>
                      </div>
                    ) : (
                      <ul className="divide-y divide-slate-100 text-sm">
                        {leaderboard.slice(0, 6).map((entry) => (
                          <li
                            key={entry.userId}
                            className="flex items-center justify-between py-2"
                          >
                            <div className="flex items-center gap-2.5">
                              <span className="flex h-6 w-6 items-center justify-center rounded-full bg-amber-100 text-xs font-extrabold text-amber-950 tabular-nums">
                                {entry.rank}
                              </span>
                              <div>
                                <div className="font-bold text-slate-900">
                                  {entry.userName}
                                </div>
                                <div className="text-[11px] text-slate-500">
                                  {entry.exactHits} exact · {entry.adjacentHits}{" "}
                                  close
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
                  </div>
                </section>
              </div>
            )}

            {tab === "chat" && (
              <section
                aria-label="Live fan chat"
                className="flex h-[calc(100svh-18rem)] min-h-[20rem] max-h-[27rem] flex-col overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
              >
                <div className="flex items-center justify-between border-b border-blue-100 bg-blue-50 px-4 py-2.5">
                  <h2 className="text-xs font-extrabold uppercase tracking-wider text-blue-950">
                    Fan Chat
                  </h2>
                  <span className="text-[11px] font-semibold text-blue-800/80">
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
                  className="border-t border-slate-100 bg-slate-50/70 p-3"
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
                className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm"
              >
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-purple-100 bg-purple-50 px-4 py-2.5">
                  <h2 className="flex items-center gap-1.5 text-xs font-extrabold uppercase tracking-wider text-purple-950">
                    <Sparkles className="h-4 w-4 text-purple-600" />
                    Ask the Match
                  </h2>
                  <span className="text-[11px] font-semibold text-purple-800/80">
                    Grounded in stored data
                  </span>
                </div>

                <div className="p-4">
                  <div className="flex flex-wrap gap-1.5">
                    {QUICK_QUESTIONS.map((q) => (
                      <button
                        key={q}
                        type="button"
                        onClick={() => void handleAsk(q)}
                        className="rounded-full border border-purple-200 bg-purple-50/70 px-2.5 py-1 text-[11px] font-semibold text-purple-900 hover:bg-purple-100"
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
                      className="flex-1 rounded-xl border border-slate-300 bg-white px-3 py-2 text-sm text-slate-900 placeholder-slate-400 focus:border-purple-600 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-500/30"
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
                        className={`inline-flex items-center justify-center rounded-xl border px-3 py-2 transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-600 disabled:opacity-50 ${
                          listening
                            ? "border-red-400 bg-red-50 text-red-700 animate-pulse"
                            : "border-purple-200 bg-purple-50 text-purple-900 hover:border-purple-500"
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
                      className="rounded-xl bg-purple-700 px-4 py-2 text-sm font-bold text-white hover:bg-purple-800 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-purple-600 disabled:opacity-50"
                    >
                      {askLoading ? "…" : "Ask"}
                    </button>
                  </form>
                  {voiceError && (
                    <p
                      role="alert"
                      className="mt-2 text-xs font-medium text-amber-800"
                    >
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
                          <div className="text-xs font-bold text-purple-900">
                            Q: {item.question}
                          </div>
                          <p className="mt-1 text-slate-800">{item.answer}</p>
                        </div>
                      ))
                    )}
                  </div>
                </div>
              </section>
            )}
          </div>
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
        onClose={handleCloseAuth}
        onSuccess={handleAuthSuccess}
      />
    </div>
  );
}
