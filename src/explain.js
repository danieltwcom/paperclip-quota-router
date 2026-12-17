// Plain-language explanation of one switching decision: why an agent is on the
// model it is on, and what each model in its chain looks like right now.

const PROVIDERS = { claude_local: "Claude", codex_local: "Codex", agy_local: "Gemini" };
const BUCKET_LABELS = { claude_all: "Claude", claude_fable: "Claude Fable", codex: "Codex", gemini: "Gemini" };

function providerOf(profile) {
  return PROVIDERS[profile?.adapterType] ?? profile?.adapterType ?? "?";
}

function poolOf(bucket) {
  return BUCKET_LABELS[bucket] ?? bucket ?? "its subscription";
}

/** "1 h 40 m", "25 m", "3 d 4 h". */
export function formatDuration(hours) {
  if (typeof hours !== "number" || !Number.isFinite(hours) || hours < 0) return null;
  const mins = Math.round(hours * 60);
  if (mins < 60) return `${mins} m`;
  const h = Math.floor(mins / 60);
  if (h < 48) return mins % 60 ? `${h} h ${mins % 60} m` : `${h} h`;
  return `${Math.floor(h / 24)} d ${h % 24} h`;
}

function forecastText(q) {
  const f = q?.forecast;
  if (!f) return null;
  if (f.hoursToHard === null || f.hoursToHard === undefined) return "forecast: not on track to fill before it resets";
  const d = formatDuration(f.hoursToHard);
  return f.beforeReset ? `forecast: full in ${d}` : `forecast: would fill in ${d}, after it resets`;
}

function worstBucket(profile, quotas) {
  let best = null;
  for (const b of profile?.buckets ?? []) {
    const q = quotas?.[b];
    if (!best || (q?.worstUsedPct ?? -1) > (quotas?.[best]?.worstUsedPct ?? -1)) best = b;
  }
  return best;
}

/**
 * One step per model in the chain:
 *   state: using | target | full | unknown | early | waiting | passed | later
 *   text:  what that means, with the live numbers.
 */
function describeStep({ profile, ev, index, decision, quotas, thresholds, onIndex }) {
  const bucket = ev.bucket ?? worstBucket(profile, quotas);
  const q = quotas?.[bucket];
  const pct = typeof ev.pct === "number" ? Math.round(ev.pct) : null;
  const pool = poolOf(bucket);
  const forecast = forecastText(q);
  const step = {
    model: profile.model,
    provider: providerOf(profile),
    rank: profile.qualityRank ?? index + 1,
    usedPct: pct,
    forecast,
    state: "ok",
    text: "",
  };
  const isTarget = index === decision.targetIndex;
  const isOn = index === onIndex;
  const usedText = pct !== null ? `${pool} ${pct}% used` : "";

  if (index > decision.targetIndex) {
    step.state = "later";
    const status = ev.hardBlocked ? `${pool} is full` : ev.unknown ? `${pool} usage can't be read` : usedText;
    step.text = [status, "next in line if needed"].filter(Boolean).join("; ");
  } else if (isTarget) {
    step.state = isOn ? "using" : "target";
    step.text = ev.unknown ? `${pool} usage can't be read right now` : usedText;
  } else if (ev.hardBlocked) {
    const quotaError = q?.reactiveExhausted || (typeof q?.worstUsedPct === "number" && q.worstUsedPct < thresholds.hardPct);
    const until = q?.reactiveInfo?.cooldownUntil
      ? new Date(q.reactiveInfo.cooldownUntil).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : null;
    step.state = "full";
    step.text = quotaError
      ? `${pool} returned a usage-limit error${until ? `; treated as full until ${until}` : ""}`
      : `${pool} is ${pct}% used (full at ${thresholds.hardPct}%)`;
  } else if (ev.unknown) {
    step.state = "unknown";
    step.text = `${pool} usage can't be read right now`;
  } else if (ev.softBlocked) {
    step.state = "early";
    step.text = ev.forecastHit
      ? `skipped early: ${pool} is on track to be full before it resets`
      : `skipped early: ${pool} is ${pct}% used (soft limit ${thresholds.softPct}%)`;
  } else if (decision.currentIndex === decision.targetIndex && ev.elevated) {
    step.state = "waiting";
    step.text = `waiting to return: ${pool} is ${pct}%, needs ${thresholds.restorePct}% or less`;
  } else {
    step.state = "passed";
    step.text = decision.balanced ? `usable (${pct}%), but another same-rank option has more room` : `usable (${pct}%)`;
  }
  return step;
}

/**
 * Explain a decision from selectProfileForAgent.
 * Returns { summary, steps, onIndex }.
 */
export function explainDecision({ agentPolicy, decision, quotas, thresholds, tier = "standard", mode = "classic" }) {
  const profiles = agentPolicy.profiles ?? [];
  const evals = decision.evals ?? [];
  if (!profiles.length || !evals.length) return { summary: decision.reason ?? "", steps: [], onIndex: -1 };
  const onIndex = decision.previousIndex ?? -1;
  const steps = profiles.map((profile, index) =>
    describeStep({ profile, ev: evals[index] ?? {}, index, decision, quotas, thresholds, onIndex }),
  );

  const target = profiles[decision.targetIndex];
  const first = profiles[0];
  const firstStep = steps[0];
  const targetRank = target.qualityRank ?? decision.targetIndex + 1;
  const firstRank = first.qualityRank ?? 1;
  const firstPool = poolOf(evals[0]?.bucket ?? worstBucket(first, quotas));
  const why = (i) => steps[i].text.replace(/^skipped early: /, "").replace(/^waiting to return: /, "");
  const sentences = [];

  if (decision.allExhausted) {
    sentences.push(`Every model in its chain is full or can't be read, so it stays on ${target.model}.`);
  } else if (decision.currentIndex === decision.targetIndex && evals[decision.targetIndex]?.unknown) {
    sentences.push(`${target.model}'s usage can't be read right now, so it stays where it is until it can.`);
  } else if (decision.targetIndex === 0) {
    if (evals[0]?.softBlocked && evals[0]?.forecastHit) {
      sentences.push(`${firstPool} is on track to be full before it resets, but no other rank-${firstRank} option is in better shape, so it stays on its first choice, ${target.model}.`);
    } else if (evals[0]?.softBlocked) {
      sentences.push(`${firstPool} is ${Math.round(evals[0].pct ?? 0)}% used, over the soft limit (${thresholds.softPct}%), but no other rank-${firstRank} option is below its own soft limit, so it stays on its first choice, ${target.model}.`);
    } else {
      sentences.push(`On its first choice, ${target.model}.`);
    }
    const f = quotas?.[evals[0]?.bucket ?? worstBucket(first, quotas)]?.forecast;
    if (f?.beforeReset && typeof f.hoursToHard === "number") sentences.push(`${firstPool} is on track to be full in ${formatDuration(f.hoursToHard)}.`);
  } else {
    // Why it isn't on the first model.
    const blocker = steps.findIndex((st, i) => i < decision.targetIndex && ["full", "unknown", "early", "waiting"].includes(st.state));
    const because = blocker >= 0 ? why(blocker) : `${first.model} isn't usable right now`;
    if (steps[0].state === "waiting") {
      sentences.push(`${first.model} is its first choice, but ${because}, so it stays on ${target.model} for now.`);
    } else if (targetRank === firstRank) {
      const how = decision.balanced
        ? mode === "simple"
          ? `, the least used rank-${targetRank} option`
          : `, the rank-${targetRank} option with the most usage left per hour`
        : "";
      sentences.push(`${because[0].toUpperCase()}${because.slice(1)}, so it uses ${target.model}${how}: same quality rank, different subscription.`);
    } else {
      sentences.push(
        `${because[0].toUpperCase()}${because.slice(1)}, and no other rank-${firstRank} model is usable, so it uses ${target.model}, ${targetRank - firstRank === 1 ? "one quality step down" : `${targetRank - firstRank} quality steps down`}.`,
      );
    }
    if (steps[0].state !== "unknown") {
      sentences.push(`It goes back to ${first.model} when ${firstPool} drops to ${thresholds.restorePct}% or less.`);
    }
  }
  if (decision.deferred) sentences.push(`It is running a task now, so it moves to ${target.model} when that finishes.`);
  if (tier === "critical") sentences.push("Critical tier: it only leaves a model that is full.");
  else if (tier === "flexible") sentences.push(`Flexible tier: it uses lower limits (full at ${thresholds.hardPct}%).`);

  return { summary: sentences.join(" "), steps, onIndex };
}
