import type {
  BallEvent,
  InningsAiSummary,
  InningsSummary,
  Scorecard,
} from "@krikbuzz/shared";
import { env } from "./env.js";

// ---- Optional Gemini REST helper (zero extra dependency) ----

type GeminiLane = "commentary" | "interactive";

const laneBackoffUntil: Record<GeminiLane, number> = {
  commentary: 0,
  interactive: 0,
};

function isInGeminiBackoff(lane: GeminiLane): boolean {
  return Date.now() < laneBackoffUntil[lane];
}

function laneForPurpose(purpose: string): GeminiLane {
  return purpose === "commentary" ? "commentary" : "interactive";
}

async function callGemini(
  purpose: string,
  prompt: string,
  timeoutMs = 6000
): Promise<string | null> {
  if (!env.geminiApiKey) return null;
  const lane = laneForPurpose(purpose);
  if (isInGeminiBackoff(lane)) {
    console.info(`[ai:${purpose}] skipped (${lane} 429 backoff active)`);
    return null;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
      env.geminiModel
    )}:generateContent?key=${encodeURIComponent(env.geminiApiKey)}`;

    const res = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.3,
          maxOutputTokens: purpose === "commentary" ? 420 : 160,
        },
      }),
    });

    if (!res.ok) {
      if (res.status === 429) {
        laneBackoffUntil[lane] = Date.now() + 60_000;
        console.warn(`[ai:${purpose}] gemini HTTP 429 — backing off ${lane} lane for 60s`);
      }
      const errText = await res.text().catch(() => "");
      const safeSnippet = errText
        .replace(env.geminiApiKey, "[REDACTED]")
        .replace(/\s+/g, " ")
        .slice(0, 200);
      console.warn(
        `[ai:${purpose}] gemini HTTP ${res.status} (${env.geminiModel}): ${safeSnippet || res.statusText}`
      );
      return null;
    }

    const data = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const text = data.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
    if (!text) {
      console.warn(`[ai:${purpose}] gemini returned empty candidate text`);
      return null;
    }
    return text;
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = rawMsg.replace(env.geminiApiKey, "[REDACTED]");
    console.warn(`[ai:${purpose}] gemini request failed: ${safeMsg}`);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

// ---- M6(a): One-line ball commentary (never blocks live feed) ----

export function templateCommentary(ball: BallEvent): string {
  const overLabel = `${ball.over}.${ball.ball}`;

  if (ball.wicket) {
    const how = ball.wicketType ? ball.wicketType.toUpperCase() : "OUT";
    const who = ball.dismissedBatter ?? ball.batter;
    return `${overLabel} WICKET! ${who} is ${how} off ${ball.bowler} — huge breakthrough for ${ball.bowlingTeam}.`;
  }
  if (ball.extraType === "wide") {
    return `${overLabel} Wide ball from ${ball.bowler}, straying down the leg side (+${ball.extras} extra).`;
  }
  if (ball.extraType === "noball") {
    return `${overLabel} No-ball! ${ball.bowler} oversteps; ${ball.batter} picks up ${ball.runsBat} off the bat (+${ball.extras} extra).`;
  }
  if (ball.extraType === "bye" || ball.extraType === "legbye") {
    return `${overLabel} ${ball.extras} ${ball.extraType}${ball.extras === 1 ? "" : "s"} stolen by ${ball.batter} off ${ball.bowler}.`;
  }
  if (ball.runsBat === 6) {
    return `${overLabel} MASSIVE SIX! ${ball.batter} launches ${ball.bowler} deep into the stands.`;
  }
  if (ball.runsBat === 4) {
    return `${overLabel} CRACKING FOUR! ${ball.batter} finds the gap off ${ball.bowler} with crisp timing.`;
  }
  if (ball.runsBat === 0) {
    return `${overLabel} Dot ball. ${ball.bowler} keeps it tight to ${ball.batter}.`;
  }
  return `${overLabel} ${ball.batter} works ${ball.bowler} for ${ball.runsBat} run${ball.runsBat === 1 ? "" : "s"} to keep the board moving.`;
}

export async function generateBatchedCommentary(
  items: Array<{ ball: BallEvent; scorecard: Scorecard }>,
  options: { hasViewers?: boolean } = {}
): Promise<Array<{ seq: number; commentary: string; source: "llm" | "template" }>> {
  const fallbacks = items.map(({ ball }) => ({
    seq: ball.seq,
    commentary: templateCommentary(ball),
    source: "template" as const,
  }));

  if (items.length === 0) return [];
  if (!env.geminiApiKey) {
    console.info(
      `[ai:commentary] batch=${items.map((i) => i.ball.seq).join(",")} source=fallback(template:no_key)`
    );
    return fallbacks;
  }
  if (options.hasViewers === false) {
    console.info(
      `[ai:commentary] batch=${items.map((i) => i.ball.seq).join(",")} source=fallback(template:no_viewers)`
    );
    return fallbacks;
  }

  const payload = items.map(({ ball, scorecard }) => ({
    seq: ball.seq,
    over: `${ball.over}.${ball.ball}`,
    batter: ball.batter,
    bowler: ball.bowler,
    runsBat: ball.runsBat,
    extras: ball.extras,
    extraType: ball.extraType,
    wicket: ball.wicket,
    wicketType: ball.wicketType ?? "none",
    dismissedBatter: ball.dismissedBatter ?? null,
    score: `${scorecard.runs}/${scorecard.wickets}`,
  }));

  const prompt = [
    "Write exactly ONE punchy line of cricket commentary (max 20 words) for each ball in the JSON array below.",
    "Use ONLY the facts provided for each ball. Do NOT invent extra numbers, speeds, or distances.",
    "Return ONLY valid JSON mapping each seq number (as string key) to its one-line commentary string.",
    JSON.stringify(payload),
  ].join("\n");

  const llmText = await callGemini("commentary", prompt, 7000);
  if (!llmText) {
    console.info(
      `[ai:commentary] batch=${items.map((i) => i.ball.seq).join(",")} source=fallback(template:gemini_failed)`
    );
    return fallbacks;
  }

  try {
    const cleaned = llmText
      .replace(/^```(?:json)?\s*/i, "")
      .replace(/\s*```$/i, "")
      .trim();
    const parsed = JSON.parse(cleaned) as Record<string, unknown>;
    const results: Array<{ seq: number; commentary: string; source: "llm" | "template" }> = [];
    let llmHits = 0;

    for (let i = 0; i < items.length; i++) {
      const seq = items[i].ball.seq;
      const line = parsed[String(seq)];
      if (typeof line === "string" && line.trim().length > 0) {
        llmHits += 1;
        results.push({
          seq,
          commentary: line.replace(/\s+/g, " ").trim().slice(0, 220),
          source: "llm",
        });
      } else {
        results.push(fallbacks[i]);
      }
    }

    console.info(
      `[ai:commentary] batch=${items.map((i) => i.ball.seq).join(",")} source=gemini(${llmHits}/${items.length})`
    );
    return results;
  } catch {
    console.warn(`[ai:commentary] batch JSON parse failed, falling back to templates`);
    return fallbacks;
  }
}

export async function generateBallCommentary(
  ball: BallEvent,
  scorecard: Scorecard,
  options: { hasViewers?: boolean } = {}
): Promise<{ commentary: string; source: "llm" | "template" }> {
  const [res] = await generateBatchedCommentary([{ ball, scorecard }], options);
  return { commentary: res.commentary, source: res.source };
}

// ---- M5: Chat moderation (blocks abuse with HTTP 422) ----

const ABUSIVE_PATTERNS: RegExp[] = [
  /\b(idiot|moron|stupid\s+bitch|bastard|asshole|fuck(?:ing|er|off)?|shit(?:ty|head)?|bitch|slut|whore|dickhead|cunt|retard|scumbag|loser|trash\s+player)\b/i,
  /\b(kill\s+yourself|kys|go\s+die|die\s+you)\b/i,
  /\b(hate\s+all|go\s+back\s+to\s+your\s+country)\b/i,
  // Common Hinglish / Hindi-Romanized abuse (works even when Gemini is unavailable)
  /\b(bc|mc|bkl|mkc|bhenchod|behenchod|madarchod|maderchod|chutiya|chutia|chutiyapa|gandu|gaandu|harami|haramkhor|kamina|kameena|kutta|kutte|kutti|saala|saale|sala|sale|ullu|bewakoof|pagal|gadha|gadhe|bhosdike|bsdk|randi|lodu|laude|lavde|chapri|chappri|nikamma|ghatiya)\b/i,
];

export async function moderateChatMessage(
  text: string
): Promise<{ allowed: boolean; reason?: string }> {
  const trimmed = text.trim();
  if (!trimmed) {
    return { allowed: false, reason: "Message cannot be empty" };
  }

  for (const pattern of ABUSIVE_PATTERNS) {
    if (pattern.test(trimmed)) {
      console.info(`[ai:moderation] source=fallback(pattern) verdict=block`);
      return {
        allowed: false,
        reason: "Message blocked by moderation: abusive or hateful language is not allowed.",
      };
    }
  }

  if (env.geminiApiKey) {
    const prompt = [
      "You are a live cricket chat moderator. Reply with ONLY 'ALLOW' or 'BLOCK: <short reason>'.",
      "IMPORTANT: ALLOW ordinary cricket cheers, banter, mild criticism of a shot, emojis, numbered or repetitive test messages (like 'Go India 1', 'Contract cheer 3', 'msg 4', 'hello', 'test'), and harmless Hindi/Hinglish.",
      "BLOCK ONLY clear abuse, profanity, slurs, hate speech, personal harassment, or threats of violence.",
      "When unsure, reply ALLOW.",
      `Message: ${JSON.stringify(trimmed)}`,
    ].join("\n");

    const verdict = await callGemini("moderation", prompt, 4000);
    if (!verdict) {
      console.info(`[ai:moderation] source=fallback(gemini_failed) verdict=allow`);
      return { allowed: true };
    }
    if (/^BLOCK\s*:/i.test(verdict.trim())) {
      const reason =
        verdict.replace(/^BLOCK\s*:\s*/i, "").trim() ||
        "Message blocked by AI moderation.";
      console.info(`[ai:moderation] source=gemini verdict=block`);
      return { allowed: false, reason };
    }
    console.info(`[ai:moderation] source=gemini verdict=allow`);
    return { allowed: true };
  }

  console.info(`[ai:moderation] source=fallback(no_key) verdict=allow`);
  return { allowed: true };
}

// ---- M6(b): Grounded "Ask the match" with numeric hallucination guard ----

export interface AskResult {
  answer: string;
  grounded: boolean;
  intent: string;
  facts: Record<string, unknown>;
}

const ASK_INTENTS = [
  "top_scorer",
  "top_bowler",
  "player_stats",
  "boundaries",
  "chase_equation",
  "last_ball",
  "score_summary",
  "out_of_scope",
  "unsupported",
] as const;

type AskIntent = (typeof ASK_INTENTS)[number];

const OUT_OF_SCOPE_PATTERNS: RegExp[] = [
  /weather|rain|temperature|forecast|humidity|wind|mausam|barish/i,
  /ticket|price|seat|broadcast|channel|tv|stream/i,
  /injury|injured|fitness|medical|squad\s+news/i,
  /pitch\s+report|toss|umpire|referee/i,
  /who\s+will\s+win|predict|prediction|bet|odds|kaun\s+jeetega|jeet\s+sakta/i,
  /what\s+will\s+.+\s+(score|make|hit|take|get)|how\s+many\s+(runs|wickets)\s+will|will\s+.+\s+(score|hit|take|win|reach|make)/i,
  /stock|crypto|election|president|prime\s+minister|movie|recipe/i,
  /\b(better|greatest|goat|worst|overrated|underrated|favorite|favourite)\b/i,
];

function extractNumbers(text: string): string[] {
  return (text.match(/\d+(?:\.\d+)?/g) ?? []).map((n) => String(Number(n)));
}

function collectAllowedNumbers(value: unknown, set = new Set<string>()): Set<string> {
  if (typeof value === "number" && Number.isFinite(value)) {
    set.add(String(Number(value)));
    set.add(String(Math.round(value)));
  } else if (typeof value === "string") {
    for (const num of extractNumbers(value)) {
      set.add(num);
    }
  } else if (Array.isArray(value)) {
    for (const item of value) collectAllowedNumbers(item, set);
  } else if (value && typeof value === "object") {
    for (const v of Object.values(value)) collectAllowedNumbers(v, set);
  }
  return set;
}

function numbersAreGrounded(answer: string, facts: Record<string, unknown>): boolean {
  const allowed = collectAllowedNumbers(facts);
  const found = extractNumbers(answer);
  return found.every((n) => allowed.has(n));
}

function isValidAskIntent(value: unknown): value is AskIntent {
  return typeof value === "string" && (ASK_INTENTS as readonly string[]).includes(value);
}

function normalizeToken(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function playerMatchesQuery(fullName: string, query: string): boolean {
  const qNorm = normalizeToken(query);
  if (qNorm.length < 2) return false;
  const fullNorm = normalizeToken(fullName);
  if (fullNorm.includes(qNorm)) return true;
  const parts = fullName
    .split(/[\s.]+/)
    .map(normalizeToken)
    .filter((p) => p.length >= 2);
  return parts.some((p) => p === qNorm || p.startsWith(qNorm));
}

function detectPlayerInQuestion(q: string, knownPlayers: string[]): string | undefined {
  const tokens = q
    .toLowerCase()
    .split(/[^a-z]+/)
    .filter((t) => t.length >= 3);
  const stopWords = new Set([
    "who", "has", "have", "had", "how", "many", "runs", "run", "made", "score",
    "scored", "scoring", "most", "top", "best", "wicket", "wickets", "bowler",
    "batter", "batsman", "player", "team", "the", "for", "and", "did", "does",
    "what", "which", "with", "from", "this", "that", "game", "match", "over",
    "overs", "last", "ball", "balls", "rate", "need", "target", "chase", "kitne",
    "kitna", "kisne", "banaye", "liye", "zyada", "sabse", "hai", "hain", "batao",
    "fours", "sixes", "four", "six", "out", "not", "yet", "batted", "bowled",
    "will", "win", "stats", "status", "batting", "bowling", "singh", "sharma",
  ]);
  for (const player of knownPlayers) {
    const parts = player
      .split(/[\s.]+/)
      .map((p) => p.toLowerCase())
      .filter((p) => p.length >= 3);
    for (const part of parts) {
      if (tokens.includes(part)) return part;
    }
  }
  // Common surname catch even if player hasn't batted/bowled yet
  const possibleUnknown = tokens.find(
    (t) =>
      /^[a-z]{4,}$/.test(t) &&
      !stopWords.has(t) &&
      /\b(kohli|rohit|bumrah|pandya|pant|jadeja|surya|yadav|siraj|kuldeep|arshdeep|warner|head|marsh|maxwell|stoinis|david|wade|cummins|starc|zampa|hazlewood|tendulkar|dhoni|raina|gill|rahul|ashwin|shami|chahal)\b/.test(t)
  );
  return possibleUnknown;
}

function classifyWithRegex(
  question: string,
  knownPlayers: string[]
): { intent: AskIntent; player?: string } {
  const q = question.trim().toLowerCase();

  if (OUT_OF_SCOPE_PATTERNS.some((p) => p.test(q))) {
    return { intent: "out_of_scope" };
  }

  // Hinglish + English top scorer
  if (
    /top\s*scorer|highest\s*scorer|most\s*runs|best\s*batter|who(?:'s|\s+is)?\s+scor(?:ed|ing)\s+(?:the\s+)?most|leading\s+run|sabse\s+zyada\s+runs?\s+kisne|kisne\s+sabse\s+zyada\s+runs?|highest\s+runs?/.test(q)
  ) {
    return { intent: "top_scorer" };
  }

  // Hinglish + English top bowler / wickets
  if (
    /top\s*wicket|most\s*wickets|best\s*bowler|leading\s*wicket|which\s+bowler\s+has\s+(?:the\s+)?most|sabse\s+zyada\s+wickets?\s+kisne|kisne\s+sabse\s+zyada\s+wickets?/.test(q)
  ) {
    return { intent: "top_bowler" };
  }

  // Per-player lookup (English & Hinglish, e.g. "how many runs has Kohli made?", "Bumrah ne kitne wicket liye?")
  const detectedPlayer = detectPlayerInQuestion(q, knownPlayers);
  if (
    detectedPlayer &&
    /run|runs|score|scored|made|wicket|wickets|ball|balls|six|four|stat|batted|bowled|kitne|kitna|kiye|liye|banaye|khela|out|economy|strike/.test(q)
  ) {
    return { intent: "player_stats", player: detectedPlayer };
  }

  if (/six|four|boundar|chauke|chhakke|chakka|chauka/.test(q)) {
    return { intent: "boundaries" };
  }
  if (/target|need|require|chase|equation|kitne\s+chahiye|kitne\s+baki/.test(q)) {
    return { intent: "chase_equation" };
  }
  if (/last\s*ball|recent|latest|pichli\s+ball|aakhri\s+ball/.test(q)) {
    return { intent: "last_ball" };
  }
  if (/score|run\s*rate|over|wicket|status|who\s*is\s*batting|striker|kitna\s+hua|kya\s+score/.test(q)) {
    return { intent: "score_summary" };
  }
  return { intent: "unsupported" };
}

async function classifyQuestionIntent(
  question: string,
  knownPlayers: string[]
): Promise<{ intent: AskIntent; player?: string; source: "gemini" | "regex" }> {
  // Always apply hard out-of-scope guard first (never let LLM override predictions/opinions).
  if (OUT_OF_SCOPE_PATTERNS.some((p) => p.test(question.trim()))) {
    return { intent: "out_of_scope", source: "regex" };
  }

  if (env.geminiApiKey) {
    const prompt = [
      "Classify the cricket fan's question (English or Hinglish) into ONLY this JSON format:",
      '{"intent": "<one allowed intent>", "player": "<optional player name or null>"}',
      `Allowed intents: ${ASK_INTENTS.join(", ")}.`,
      "Rules:",
      "- Use 'player_stats' when asking about a specific player's runs, wickets, overs, or performance (e.g. 'how many runs has Kohli made?', 'Bumrah ne kitne wicket liye?'). Put the player name in 'player'.",
      "- Use 'top_scorer' for who scored the most runs (e.g. 'who\\'s scoring the most?', 'sabse zyada run kisne banaye?').",
      "- Use 'top_bowler' for who took the most wickets (e.g. 'which bowler has the most wickets?').",
      "- Use 'out_of_scope' for predictions ('who will win?', 'what will Kohli score?'), opinions, weather, tickets, injuries, or unrelated topics.",
      "- Do NOT answer the question or invent any numbers. Return ONLY valid JSON.",
      `Known active players: ${JSON.stringify(knownPlayers)}`,
      `Question: ${JSON.stringify(question)}`,
    ].join("\n");

    const raw = await callGemini("ask_classify", prompt, 4000);
    if (raw) {
      try {
        const cleaned = raw
          .replace(/^```(?:json)?\s*/i, "")
          .replace(/\s*```$/i, "")
          .trim();
        const parsed = JSON.parse(cleaned) as {
          intent?: unknown;
          player?: unknown;
        };
        if (isValidAskIntent(parsed.intent)) {
          const player =
            typeof parsed.player === "string" && parsed.player.trim().length >= 2
              ? parsed.player.trim()
              : undefined;
          console.info(
            `[ai:ask_classify] intent=${parsed.intent} player=${player ?? "-"} source=gemini`
          );
          return { intent: parsed.intent, player, source: "gemini" };
        }
      } catch {
        console.warn("[ai:ask_classify] invalid JSON from gemini, falling back to regex");
      }
    }
  }

  const fallback = classifyWithRegex(question, knownPlayers);
  console.info(
    `[ai:ask_classify] intent=${fallback.intent} player=${fallback.player ?? "-"} source=regex`
  );
  return { ...fallback, source: "regex" };
}

export async function askTheMatch(
  question: string,
  scorecard: Scorecard,
  gameBalls: BallEvent[]
): Promise<AskResult> {
  const q = question.trim();

  if (!q) {
    return {
      answer: "Please ask a question about the current match data, such as the score, top scorer, wickets, or run rate.",
      grounded: true,
      intent: "empty",
      facts: {},
    };
  }

  const allBatters = [
    ...(scorecard.innings1?.batters ?? []),
    ...(scorecard.innings2?.batters ?? []),
  ];
  const allBowlers = [
    ...(scorecard.innings1?.bowlers ?? []),
    ...(scorecard.innings2?.bowlers ?? []),
  ];
  const knownPlayers = Array.from(
    new Set([...allBatters.map((b) => b.name), ...allBowlers.map((bw) => bw.name)])
  );

  // Classify intent via Gemini (or regex fallback when Gemini is off/fails)
  const classification = await classifyQuestionIntent(q, knownPlayers);

  if (classification.intent === "out_of_scope") {
    return {
      answer:
        "I can't answer that from the stored match data. I only have live ball-by-ball stats like score, overs, run rate, batters, bowlers, wickets, boundaries, and recent balls.",
      grounded: true,
      intent: "out_of_scope",
      facts: {},
    };
  }

  if (classification.intent === "unsupported") {
    return {
      answer:
        "I can only answer questions supported by the stored match data — try asking about the current score, run rate, top scorer, best bowler, a specific player's stats, boundaries, chase target, or last ball.",
      grounded: true,
      intent: "unsupported",
      facts: {},
    };
  }

  if (gameBalls.length === 0) {
    return {
      answer: "No deliveries have been bowled in this match yet, so there are no stats to report.",
      grounded: true,
      intent: "no_data",
      facts: { balls: 0 },
    };
  }

  let intent: string = classification.intent;
  let facts: Record<string, unknown> = {};
  let deterministicAnswer = "";

  if (classification.intent === "top_scorer") {
    const sorted = [...allBatters].sort((a, b) => b.runs - a.runs || a.balls - b.balls);
    const top = sorted[0];
    facts = {
      batter: top.name,
      runs: top.runs,
      balls: top.balls,
      fours: top.fours,
      sixes: top.sixes,
      strikeRate: top.strikeRate,
    };
    deterministicAnswer = `${top.name} is the top scorer with ${top.runs} runs off ${top.balls} balls (SR ${top.strikeRate}, ${top.fours} fours, ${top.sixes} sixes).`;
  } else if (classification.intent === "top_bowler") {
    const sorted = [...allBowlers].sort(
      (a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded
    );
    const top = sorted[0];
    if (!top || top.wickets === 0) {
      facts = { wickets: 0 };
      deterministicAnswer = "No wickets have fallen to a bowler yet.";
      return { answer: deterministicAnswer, grounded: true, intent, facts };
    }
    facts = {
      bowler: top.name,
      wickets: top.wickets,
      runsConceded: top.runsConceded,
      overs: top.overs,
      economy: top.economy,
    };
    deterministicAnswer = `${top.name} leads the bowling with ${top.wickets} wicket${top.wickets === 1 ? "" : "s"} for ${top.runsConceded} runs in ${top.overs} overs (economy ${top.economy}).`;
  } else if (classification.intent === "player_stats") {
    const queryName = classification.player ?? "";
    const matchingNames = knownPlayers.filter((n) => playerMatchesQuery(n, queryName));

    if (matchingNames.length > 1) {
      facts = { matchingPlayers: matchingNames };
      deterministicAnswer = `More than one player matches "${queryName}" in this game: ${matchingNames.join(", ")}. Please specify the full name.`;
      return { answer: deterministicAnswer, grounded: true, intent, facts };
    }

    if (matchingNames.length === 0) {
      facts = { playerQuery: queryName, played: false };
      deterministicAnswer = queryName
        ? `I couldn't find stats for "${queryName}" — they haven't batted or bowled yet in this game (or aren't in the stored match data).`
        : "Please mention a player name to look up their match stats.";
      return { answer: deterministicAnswer, grounded: true, intent, facts };
    }

    const fullName = matchingNames[0];
    const bat = allBatters.find((b) => b.name === fullName);
    const bowl = allBowlers.find((bw) => bw.name === fullName);
    const parts: string[] = [];

    if (bat) {
      parts.push(
        `${fullName} has scored ${bat.runs} run${bat.runs === 1 ? "" : "s"} off ${bat.balls} ball${bat.balls === 1 ? "" : "s"} (SR ${bat.strikeRate}, ${bat.fours} fours, ${bat.sixes} sixes)`
      );
      facts.batter = fullName;
      facts.runs = bat.runs;
      facts.balls = bat.balls;
      facts.fours = bat.fours;
      facts.sixes = bat.sixes;
      facts.strikeRate = bat.strikeRate;
    }
    if (bowl) {
      parts.push(
        `${bat ? "and bowled" : `${fullName} has bowled`} ${bowl.overs} over${bowl.overs === "1.0" ? "" : "s"}, taking ${bowl.wickets} wicket${bowl.wickets === 1 ? "" : "s"} for ${bowl.runsConceded} runs (economy ${bowl.economy})`
      );
      facts.bowler = fullName;
      facts.wickets = bowl.wickets;
      facts.runsConceded = bowl.runsConceded;
      facts.overs = bowl.overs;
      facts.economy = bowl.economy;
    }

    if (parts.length === 0) {
      facts = { player: fullName, played: false };
      deterministicAnswer = `${fullName} hasn't batted or bowled yet in this game.`;
      return { answer: deterministicAnswer, grounded: true, intent, facts };
    }
    deterministicAnswer = `${parts.join(" ")}.`;
  } else if (classification.intent === "boundaries") {
    const fours =
      (scorecard.innings1?.fours ?? 0) + (scorecard.innings2?.fours ?? 0);
    const sixes =
      (scorecard.innings1?.sixes ?? 0) + (scorecard.innings2?.sixes ?? 0);
    facts = { fours, sixes, totalBoundaries: fours + sixes };
    deterministicAnswer = `There have been ${fours} fours and ${sixes} sixes so far (${fours + sixes} boundaries in total).`;
  } else if (classification.intent === "chase_equation") {
    if (scorecard.target !== undefined) {
      facts = {
        battingTeam: scorecard.battingTeam,
        target: scorecard.target,
        runsRequired: scorecard.runsRequired ?? 0,
        ballsRemaining: scorecard.ballsRemaining ?? 0,
        requiredRunRate: scorecard.requiredRunRate ?? 0,
        result: scorecard.result ?? null,
      };
      deterministicAnswer = scorecard.result
        ? scorecard.result
        : `${scorecard.battingTeam} need ${scorecard.runsRequired} runs off ${scorecard.ballsRemaining} balls to chase ${scorecard.target} (RRR ${scorecard.requiredRunRate}).`;
    } else {
      facts = { currentInnings: scorecard.currentInnings, runs: scorecard.runs };
      deterministicAnswer = `This is still the first innings (${scorecard.battingTeam} are on ${scorecard.runs}/${scorecard.wickets}), so no target has been set yet.`;
    }
  } else if (classification.intent === "last_ball") {
    const last = gameBalls[gameBalls.length - 1];
    facts = {
      over: `${last.over}.${last.ball}`,
      batter: last.batter,
      bowler: last.bowler,
      totalRuns: last.totalRuns,
      wicket: last.wicket,
      extraType: last.extraType,
    };
    deterministicAnswer = last.wicket
      ? `Last ball (${last.over}.${last.ball}): WICKET! ${last.dismissedBatter ?? last.batter} dismissed by ${last.bowler}.`
      : `Last ball (${last.over}.${last.ball}): ${last.batter} scored ${last.totalRuns} off ${last.bowler} (${last.extraType}).`;
  } else if (classification.intent === "score_summary") {
    facts = {
      battingTeam: scorecard.battingTeam,
      runs: scorecard.runs,
      wickets: scorecard.wickets,
      overs: scorecard.overs,
      runRate: scorecard.runRate,
      striker: scorecard.striker?.name ?? null,
      strikerRuns: scorecard.striker?.runs ?? 0,
      strikerBalls: scorecard.striker?.balls ?? 0,
      bowler: scorecard.currentBowler?.name ?? null,
      result: scorecard.result ?? null,
    };
    deterministicAnswer = scorecard.result
      ? `${scorecard.result}. Latest score: ${scorecard.battingTeam} ${scorecard.runs}/${scorecard.wickets} in ${scorecard.overs} overs (RR ${scorecard.runRate}).`
      : `${scorecard.battingTeam} are ${scorecard.runs}/${scorecard.wickets} in ${scorecard.overs} overs (run rate ${scorecard.runRate}).`;
  }

  // Optional LLM phrasing with strict numeric grounding verification
  if (env.geminiApiKey) {
    const prompt = [
      "Answer the cricket fan's question in 1-2 short sentences using ONLY the JSON facts provided.",
      "CRITICAL: Never invent or introduce any number that is not explicitly in the JSON facts.",
      `Question: ${question}`,
      `Facts: ${JSON.stringify(facts)}`,
    ].join("\n");

    const llmAnswer = await callGemini("ask", prompt, 6500);
    if (llmAnswer && numbersAreGrounded(llmAnswer, facts)) {
      console.info(`[ai:ask] intent=${intent} source=gemini`);
      return {
        answer: llmAnswer,
        grounded: true,
        intent,
        facts,
      };
    }
    const reason = llmAnswer ? "numeric_guard_rejected" : "gemini_failed";
    console.info(`[ai:ask] intent=${intent} source=fallback(${reason})`);
  } else {
    console.info(`[ai:ask] intent=${intent} source=fallback(no_key)`);
  }

  return {
    answer: deterministicAnswer,
    grounded: true,
    intent,
    facts,
  };
}

// ---- G2: AI Innings Summary (3 highlights when an innings ends) ----

export async function generateInningsSummary(
  matchId: string,
  gameNo: number,
  innings: 1 | 2,
  summary: InningsSummary,
  options: { hasViewers?: boolean } = {}
): Promise<InningsAiSummary> {
  const topBatter = [...summary.batters].sort((a, b) => b.runs - a.runs)[0];
  const topBowler = [...summary.bowlers].sort(
    (a, b) => b.wickets - a.wickets || a.runsConceded - b.runsConceded
  )[0];

  const defaultHighlights = [
    `${summary.battingTeam} posted ${summary.runs}/${summary.wickets} in ${summary.overs} overs at a run rate of ${summary.runRate}.`,
    topBatter
      ? `Top knock: ${topBatter.name} made ${topBatter.runs} off ${topBatter.balls} balls (${topBatter.fours}x4, ${topBatter.sixes}x6).`
      : `Boundary count: ${summary.fours} fours and ${summary.sixes} sixes.`,
    topBowler
      ? `Pick of the bowlers: ${topBowler.name} returned ${topBowler.wickets}/${topBowler.runsConceded} in ${topBowler.overs} overs.`
      : `${summary.extras} extras conceded in the innings.`,
  ];

  let highlights = defaultHighlights;
  let generatedBy: "llm" | "template" = "template";

  if (options.hasViewers === false) {
    console.info(`[ai:summary] game=${gameNo} inn=${innings} source=fallback(template:no_viewers)`);
  } else if (env.geminiApiKey) {
    const facts = {
      battingTeam: summary.battingTeam,
      bowlingTeam: summary.bowlingTeam,
      runs: summary.runs,
      wickets: summary.wickets,
      overs: summary.overs,
      runRate: summary.runRate,
      fours: summary.fours,
      sixes: summary.sixes,
      topBatter,
      topBowler,
    };
    const prompt = [
      "Return exactly 3 bullet highlights (one per line, no markdown bullets or numbering) summarizing this cricket innings.",
      "Use ONLY the numbers from the JSON facts.",
      JSON.stringify(facts),
    ].join("\n");

    const text = await callGemini("summary", prompt, 4000);
    if (text) {
      const lines = text
        .split("\n")
        .map((l) => l.replace(/^[-*•\d.)\s]+/, "").trim())
        .filter(Boolean)
        .slice(0, 3);
      if (lines.length === 3 && lines.every((l) => numbersAreGrounded(l, facts))) {
        highlights = lines;
        generatedBy = "llm";
        console.info(`[ai:summary] game=${gameNo} inn=${innings} source=gemini`);
      } else {
        console.info(`[ai:summary] game=${gameNo} inn=${innings} source=fallback(guard_rejected)`);
      }
    } else {
      console.info(`[ai:summary] game=${gameNo} inn=${innings} source=fallback(gemini_failed)`);
    }
  } else {
    console.info(`[ai:summary] game=${gameNo} inn=${innings} source=fallback(no_key)`);
  }

  return {
    matchId,
    gameNo,
    innings,
    title: `${summary.battingTeam} Innings ${innings} Summary`,
    highlights,
    generatedBy,
    createdAt: new Date().toISOString(),
  };
}
