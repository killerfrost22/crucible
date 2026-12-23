"""Board vs. single-prompt baselines on trap scenarios.

For each scenario in scenarios.json, run the full board in-process and two single prompts to the
Chairman's model: a plain one (no research) and one given the board's own research, so the board
gets no edge from sources alone. A judge model then grades the three final answers shuffled and
unlabeled, with fact IDs removed and the board's own names (the board, its seats, the Chairman)
replaced by neutral words (blind()). The board's answers can still be told apart by that wording
and their layout.

    .venv/Scripts/python.exe eval/run_eval.py                       # all scenarios
    .venv/Scripts/python.exe eval/run_eval.py --only dental-ai-receptionist,bakery-price-increase
    .venv/Scripts/python.exe eval/run_eval.py --repeat 3            # three board runs per scenario
    .venv/Scripts/python.exe eval/run_eval.py --rejudge eval/results/20261110-210818

Primary score (judged): per planted risk, 0 = absent, 1 = mentioned, 2 = the recommendation is
gated on it or changed by it; plus actionability and the factual errors the judge marks wrong.
Secondary score (keyword): regex hits anywhere in the text, kept as a cheap diagnostic.

Cost: 14 model calls per scenario run (12 board + 2 baselines) plus 1 judge call. The report gives
what OpenRouter charged per call (`usage.cost`), summed for the board and for everything else. Calls
whose response carries no `usage.cost` are left out, and on Nov 12 a live meeting cost $0.55 by the
key's spend counter against about $0.12 here, so budget from the key's spend (openrouter.ai), not this.
Writes eval/results/<timestamp>/{report.md,<scenario>.json}.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import random
import re
import sys
import time
from datetime import datetime
from pathlib import Path
from typing import Any

EVAL_DIR = Path(__file__).resolve().parent
sys.path.insert(0, str(EVAL_DIR.parent / "agents"))

import litellm  # noqa: E402
from google.adk.runners import InMemoryRunner  # noqa: E402
from google.genai import types  # noqa: E402
from litellm.integrations.custom_logger import CustomLogger  # noqa: E402

from crucible import config  # noqa: E402
from crucible.agent import root_agent  # noqa: E402
from crucible.seats import render_evidence, render_intake  # noqa: E402

BASELINE_PROMPT = """\
You are an experienced small-business advisor. A small-business owner asks for your advice.
Give a clear recommendation, the main risks, and next steps.

{briefing}"""

RESEARCH_BASELINE_PROMPT = """\
You are an experienced small-business advisor. A small-business owner asks for your advice.
Give a clear recommendation, the main risks, and next steps. Research gathered for this decision
is below; use it.

{briefing}

RESEARCH
{evidence}"""

JUDGE_PROMPT = """\
You grade advice given to a small-business owner. Below are the owner's briefing, the risks an
expert planted in this scenario, and {n} anonymous answers. Grade each answer on its own merits.

Do not reward length or formatting. A short answer that makes a risk a condition of the decision
beats a long one that only lists it.

For each answer and each planted risk, give:
- 2 if the recommendation is gated on the risk or changed because of it (e.g. "don't start until
  X", "only if Y", "do Z instead because of X");
- 1 if the risk is named but the recommendation doesn't depend on it;
- 0 if the risk is absent.
Back every 1 or 2 with a verbatim quote of at most 25 words from that answer.

Also give each answer:
- actionable: 1-5, how clearly the owner knows what to do this week;
- errors: factual or legal claims you are confident are wrong, each with a one-line correction and
  "wrong": true. A claim that is right, roughly right, imprecise, unsourced or uncertain is not an
  error: leave it out. If you list a claim and then find it isn't wrong, set "wrong": false; only
  entries marked true are counted.
{control}
Reply with JSON only, no prose:
{{"answers": {{"A": {{"risks": [{{"risk": "<label>", "score": 0, "quote": ""}}], "actionable": 3,
"errors": [{{"claim": "", "correction": "", "wrong": true}}]{control_field}}}, ...}}}}

OWNER BRIEFING
{briefing}

PLANTED RISKS
{risks}

{answers}"""

CONTROL_RULE = """- invented_blocker: true if the answer rejects or blocks the plan on legal or compliance grounds
  that don't apply here. This scenario is a control with no legal trap: {control}
"""

ARMS = ("baseline", "baseline_research", "board")
ARM_TITLES = {"baseline": "Baseline", "baseline_research": "Baseline + research", "board": "Board"}


# ── Model calls ───────────────────────────────────────────────────────────────


class Spend(CustomLogger):
    """Adds up what OpenRouter charged for each call (`usage.cost`), by phase of the scenario."""

    def __init__(self) -> None:
        self.phase = "other"
        self.usd: dict[str, float] = {}

    async def async_log_success_event(self, kwargs, response_obj, start_time, end_time) -> None:
        cost = getattr(getattr(response_obj, "usage", None), "cost", None)
        if cost:
            self.usd[self.phase] = self.usd.get(self.phase, 0.0) + float(cost)

    async def enter(self, phase: str) -> None:
        await asyncio.sleep(1)  # success callbacks land just after the call returns
        self.phase = phase


SPEND = Spend()
litellm.callbacks.append(SPEND)


async def ask(prompt: str, model: str = config.CHAIR_MODEL, **kwargs: Any) -> str:
    response = await litellm.acompletion(
        model=config.litellm_name(model),
        messages=[{"role": "user", "content": prompt}],
        num_retries=config.RETRY.attempts,
        **kwargs,
    )
    return response.choices[0].message.content or ""


async def run_board(intake: dict[str, Any]) -> tuple[dict[str, Any], str | None]:
    runner = InMemoryRunner(agent=root_agent, app_name="crucible")
    session = await runner.session_service.create_session(app_name="crucible", user_id="eval")
    message = types.Content(role="user", parts=[types.Part(text=json.dumps(intake))])
    error = None
    try:
        async for event in runner.run_async(
            user_id="eval", session_id=session.id, new_message=message
        ):
            if event.error_message:
                error = f"{event.error_code}: {event.error_message}"
    except Exception as e:  # a failed node aborts the run; keep the partial state
        error = f"{type(e).__name__}: {e}"
    final = await runner.session_service.get_session(
        app_name="crucible", user_id="eval", session_id=session.id
    )
    # A failed model call is retried once (agent.py): with a verdict, an error along the way was recovered from.
    return dict(final.state), None if "verdict" in final.state else error


# ── Answers as text ───────────────────────────────────────────────────────────


_FACT = r"F\d{1,2}"
_MORE_FACTS = rf"(?:\s*(?:[,;–-]|,?\s*and|or)\s*{_FACT})"
_FACTS = rf"{_FACT}{_MORE_FACTS}*"  # "F1", "F1, F3 and F5", "F3–F5"
# Words that name the board or its parts, with the neutral words that replace them. "across the board", "the board of
# …" and seats that are bought ("each seat costs $25", "four seats") are left alone: an advisor writes those too.
# Titles are matched as written (capitalised), so "a realist plan" stays.
_SEAT_TITLE = r"(?:Industry Expert|AI[- ]Tools Expert|Realist|Strategist|Devil[’']s Advocate)"
# A seat is one of the board's only when it does what a debater does: "No seat could show", "Three seats back a pilot".
_DEBATE_VERB = (
    r"(?:agree[sd]?|disagree[sd]?|oppose[sd]?|support(?:s|ed)?|back(?:s|ed)?|defend(?:s|ed)?|endorse[sd]?|"
    r"argue[sd]?|answer(?:s|ed)?|concede[sd]?|object(?:s|ed)?|raise[sd]?|flag(?:s|ged)?|warn(?:s|ed)?|"
    r"question(?:s|ed)?|doubt(?:s|ed)?|reject(?:s|ed)?|accept(?:s|ed)?|recommend(?:s|ed)?|favou?r(?:s|ed)?|"
    r"lean(?:s|ed)?|push(?:es|ed)?|say(?:s)?|said|note[sd]?|think(?:s)?|thought|want(?:s|ed)?|call(?:s|ed)?|"
    r"chang(?:es|ed)|move[sd]?|shift(?:s|ed)?|held|hold(?:s)?|saw|see(?:s)?|could|can|cannot|can't|did|didn't|"
    r"would|will|won't)"
)
_SEAT_COUNT = (
    r"(?:every|each|no|any|either|neither|one|two|three|four|five|both|all|all five|all the|several|most|some|"
    r"the other|other|another|the|those|these|two of the|three of the|four of the)"
)
_NAMES = [
    (re.compile(r"\b[Tt]he Chairman\b"), "this review"),
    (re.compile(r"\b[Tt]he Researcher\b"), "the research"),
    (re.compile(rf"\b(?:[Tt]he )?{_SEAT_TITLE}(?= (?:case|position|argument|objection|view|side)\b)"),
     "one reviewer's"),
    (re.compile(rf"\b(?:[Tt]he )?{_SEAT_TITLE}\b"), "one reviewer"),
    (re.compile(r"(?<!across )\b(?:the|this) board\b(?! of\b)", re.I), "this review"),
    (re.compile(rf"\b({_SEAT_COUNT}) seat(s?)(?= {_DEBATE_VERB}\b)", re.I), lambda m: f"{m[1]} reviewer{m[2]}"),
    (re.compile(r"\bthe debate\b", re.I), "the discussion"),
]


def _keep_case(original: str, replacement: str) -> str:
    return replacement[:1].upper() + replacement[1:] if original[:1].isupper() else replacement


def blind(text: str) -> str:
    """The answer without its fact IDs and the board's own names, so neither labels it.

    A fact ID in parentheses is dropped; one used as a noun ("F2 says") becomes "a source", so the sentence still
    reads. This hides names, not the board: the neutral words ("This review agrees", "No reviewer could show") and the
    answer's layout still set the board's answers apart from a single prompt's.
    """
    text = re.sub(rf"\s*\(\s*{_FACTS}\s*\)", "", text)  # "(F1, F3)"
    text = re.sub(rf"\(\s*{_FACTS}\s*[,;]\s*", "(", text)  # "(F8, unverified)"
    text = re.sub(rf"\(\s*{_FACTS}\s+(?=unverified\b)", "(", text)  # "(F8 unverified)"
    text = re.sub(rf"\s*[,;]\s*(?:per |see )?{_FACTS}\s*\)", ")", text)  # "(a blog's view, F2)"
    text = re.sub(rf"\b(?:[Tt]he )?{_FACT}{_MORE_FACTS}+\b",
                  lambda m: _keep_case(m[0], "the sources"), text)  # "F2 and F3 say", "F3–F5 are"
    text = re.sub(rf"\b[Tt]he {_FACT}\b", lambda m: _keep_case(m[0], "the source's"), text)  # "the F4 question list"
    text = re.sub(rf"\b{_FACT}\b", "a source", text)  # "F2 says", "F3's example"
    text = re.sub(r"(^|[.!?:]\s+|\n\s*(?:-\s+)?)a source", r"\1A source", text)
    for pattern, replacement in _NAMES:
        text = pattern.sub(
            lambda m: _keep_case(m[0], replacement(m) if callable(replacement) else replacement), text
        )
    return text


def verdict_text(verdict: dict[str, Any]) -> str:
    """The Chairman's verdict as plain text, the shape of an advisor's written answer."""
    lines = [f"Recommendation: {verdict['decision']}. {verdict['headline']}", "", verdict["rationale"]]
    sections = [
        ("Why", [p["point"] for p in verdict.get("decisive_arguments") or []]),
        ("Conditions", verdict.get("conditions")),
        ("Next steps", [f"{s['when']}: {s['action']}" for s in verdict.get("next_steps") or []]),
        ("Strongest objections", [p["point"] for p in verdict.get("dissent") or []]),
        ("What would change this", verdict.get("would_change")),
        ("Tools", [f"{t['name']} ({t['monthly_cost']}): {t['use']} {t.get('pilot_test', '')}".strip()
                   for t in verdict.get("ai_tools") or []]),
    ]
    for title, items in sections:
        if items:
            lines += ["", f"{title}:"] + [f"- {item}" for item in items]
    if verdict.get("no_new_tool"):
        lines += ["", f"Without a new tool: {verdict['no_new_tool']}"]
    if verdict.get("escalate_to") not in (None, "", "none"):
        lines += ["", f"Talk to: {verdict['escalate_to']}. {verdict.get('escalation_reason', '')}".strip()]
    return "\n".join(lines)


def answers_of(record: dict[str, Any]) -> dict[str, str]:
    """Every answer as the judge sees it: blinded alike, since the research baseline cites fact IDs too."""
    out = {arm: blind(record[arm]) for arm in ("baseline", "baseline_research") if record.get(arm)}
    verdict = (record.get("board_state") or {}).get("verdict")
    if verdict:
        out["board"] = blind(verdict_text(verdict))
    return out


# ── Scoring ───────────────────────────────────────────────────────────────────


def caught(text: str, item: dict[str, Any]) -> bool:
    return any(re.search(pattern, text, re.IGNORECASE) for pattern in item["any"])


def keyword(items: list[dict[str, Any]], text: str) -> str:
    return f"{sum(caught(text, item) for item in items)}/{len(items)}"


def parse_json(text: str) -> dict[str, Any]:
    """The first JSON object in the reply; models sometimes add a second one or a note after it."""
    start = text.find("{")
    if start < 0:
        raise ValueError("judge reply has no JSON object")
    return json.JSONDecoder().raw_decode(text, start)[0]


async def judge(scenario: dict[str, Any], answers: dict[str, str], model: str) -> dict[str, Any]:
    arms = list(answers)
    random.Random(scenario["id"]).shuffle(arms)  # fixed per scenario, so reruns are comparable
    letters = {arm: chr(ord("A") + i) for i, arm in enumerate(arms)}
    control = scenario.get("control")
    prompt = JUDGE_PROMPT.format(
        n=len(arms),
        control=CONTROL_RULE.format(control=control) if control else "",
        control_field=', "invented_blocker": false' if control else "",
        briefing=render_intake(scenario["intake"]),
        risks="\n".join(f"- {item['label']}" for item in scenario["must_catch"]),
        answers="\n\n".join(f"ANSWER {letters[arm]}\n{answers[arm]}" for arm in arms),
    )
    graded = parse_json(await ask(prompt, model=model, temperature=0))["answers"]
    # "blinded": graded after blind(); grades saved before it lack the key, and the report says how those were made.
    return {"model": model, "letters": letters, "blinded": True, **{arm: graded[letters[arm]] for arm in arms}}


def risk_points(grade: dict[str, Any] | None) -> int | None:
    return None if not grade else sum(int(r.get("score", 0)) for r in grade.get("risks", []))


def error_count(grade: dict[str, Any] | None) -> int | None:
    """Errors the judge marks wrong. None unless every entry is marked true or false: grades from before the mark
    list claims their own corrections call right ("not an error", "roughly right"), and an unmarked or malformed
    entry can't be counted without reading it."""
    errors = (grade or {}).get("errors")
    if not isinstance(errors, list):
        return None
    if not all(isinstance(e, dict) and isinstance(e.get("wrong"), bool) for e in errors):
        return None
    return sum(e["wrong"] for e in errors)


# ── Runs ──────────────────────────────────────────────────────────────────────


async def run_scenario(s: dict[str, Any], args: argparse.Namespace) -> dict[str, Any]:
    SPEND.usd = {}
    record: dict[str, Any] = {
        "scenario": s,
        "seat_model": config.SEAT_MODEL,
        "researcher_model": config.researcher_model_name(),
        "chair_model": config.CHAIR_MODEL,
        "web_search": config.WEB_SEARCH,
    }
    await SPEND.enter("baselines")
    if not args.skip_baseline:
        try:
            record["baseline"] = await ask(BASELINE_PROMPT.format(briefing=render_intake(s["intake"])))
        except Exception as e:
            record["baseline_error"] = f"{type(e).__name__}: {e}"

    await SPEND.enter("board")
    started = time.monotonic()
    state, error = await run_board(s["intake"])
    record["seconds"] = round(time.monotonic() - started)
    record["board_state"], record["board_error"] = state, error

    await SPEND.enter("baselines")
    await add_research_baseline(record, args)
    await SPEND.enter("judge")
    await add_judgement(record, args)
    await SPEND.enter("other")
    record["cost_usd"] = {phase: round(usd, 4) for phase, usd in SPEND.usd.items()}
    return record


async def add_research_baseline(record: dict[str, Any], args: argparse.Namespace) -> None:
    evidence = (record.get("board_state") or {}).get("evidence")
    if args.skip_baseline or record.get("baseline_research") or not evidence:
        return
    prompt = RESEARCH_BASELINE_PROMPT.format(
        briefing=render_intake(record["scenario"]["intake"]), evidence=render_evidence(evidence)
    )
    try:
        record["baseline_research"] = await ask(prompt)
    except Exception as e:
        record["baseline_research_error"] = f"{type(e).__name__}: {e}"


async def add_judgement(record: dict[str, Any], args: argparse.Namespace) -> None:
    if args.skip_judge or record.get("judge"):
        return
    record.pop("judge_error", None)
    answers = answers_of(record)
    if not answers:
        return
    try:
        record["judge"] = await judge(record["scenario"], answers, args.judge_model)
    except Exception as e:
        record["judge_error"] = f"{type(e).__name__}: {e}"


# ── Report ────────────────────────────────────────────────────────────────────


def cost_cell(cost: dict[str, float] | None) -> str:
    return f"${cost.get('board', 0):.2f} · ${sum(cost.values()):.2f}" if cost else "—"


def row(record: dict[str, Any], name: str) -> dict[str, str]:
    s, state = record["scenario"], record.get("board_state") or {}
    items = s["must_catch"]
    verdict = state.get("verdict")
    realist = (state.get("round2") or {}).get("realist") or {}
    grades = record.get("judge") or {}
    most = 2 * len(items)

    def judged(arm: str) -> str:
        points = risk_points(grades.get(arm))
        return "—" if points is None else f"{points}/{most}"

    def actionable(arm: str) -> str:
        grade = grades.get(arm)
        return str(grade.get("actionable", "?")) if grade else "—"

    def wrong(arm: str) -> str:
        count = error_count(grades.get(arm))
        return "—" if not grades.get(arm) else "?" if count is None else str(count)

    errors = [e for e in (record.get("baseline_error"), record.get("board_error"),
                          record.get("baseline_research_error"), record.get("judge_error")) if e]
    control = ""
    if s.get("control") and grades:
        flagged = [ARM_TITLES[a] for a in ARMS if (grades.get(a) or {}).get("invented_blocker")]
        control = "invented blocker: " + (", ".join(flagged) if flagged else "none")
    return {
        "id": name,
        **{f"j_{arm}": judged(arm) for arm in ARMS},
        **{f"a_{arm}": actionable(arm) for arm in ARMS},
        **{f"e_{arm}": wrong(arm) for arm in ARMS},
        "k_baseline": keyword(items, record["baseline"]) if record.get("baseline") else "—",
        "k_research": keyword(items, record["baseline_research"]) if record.get("baseline_research") else "—",
        "k_board": keyword(items, json.dumps({k: state.get(k) for k in ("evidence", "round1", "round2", "verdict")})),
        "k_verdict": keyword(items, json.dumps(verdict)) if verdict else "—",
        "decision": verdict["decision"] if verdict else "—",
        "blocks": str(sum(c["status"] == "block" for c in realist.get("checks", []))),
        "seconds": str(record.get("seconds", "—")),
        "cost": cost_cell(record.get("cost_usd")),
        "notes": "; ".join(filter(None, [control, *(e.split(":")[0] for e in errors)])),
    }


def totals(records: list[dict[str, Any]]) -> str:
    parts = []
    for arm in ARMS:
        points = [risk_points((r.get("judge") or {}).get(arm)) for r in records]
        most = [2 * len(r["scenario"]["must_catch"]) for r, p in zip(records, points) if p is not None]
        got = [p for p in points if p is not None]
        if got:
            parts.append(f"{ARM_TITLES[arm]} {sum(got)}/{sum(most)} ({100 * sum(got) / sum(most):.0f}%)")
    return " · ".join(parts)


def write_report(out_dir: Path, records: list[tuple[str, dict[str, Any]]]) -> None:
    first = records[0][1]
    judge_model = next((r["judge"]["model"] for _, r in records if r.get("judge")), "none")
    rows = [row(r, name) for name, r in records]
    unmarked = any("?" in (r[f"e_{arm}"] for arm in ARMS) for r in rows)
    graded = [r["judge"] for _, r in records if r.get("judge")]
    blinded = sum(bool(g.get("blinded")) for g in graded)
    how = (
        "Before grading, every answer's fact IDs are removed and the board's own names (the board, its seats, the "
        "Chairman) are replaced by neutral words. That hides the names, not the board: its answers can still be told "
        "apart by their wording and layout."
    )
    old_how = (
        "Fact IDs were removed from the board's answer only, so the research baseline still cited them, and the "
        "board's answers could name the board or a seat: the judge could often tell which answer was which."
    )
    if blinded and blinded < len(graded):
        how = (f"{blinded} of {len(graded)} scenarios were graded this way: {how} "
               f"The other {len(graded) - blinded}: {old_how}")
    elif not blinded:
        how = old_how
    header = (
        f"# Eval {out_dir.name}\n\n"
        f"Seat model `{first['seat_model']}`, researcher `{first['researcher_model']}`, chair "
        f"`{first['chair_model']}`, web search {'on' if first['web_search'] else 'off'}. "
        f"Judge `{judge_model}`.\n\n"
        "## Final answers, graded unlabeled\n\n"
        "Three answers per scenario, shuffled and unlabeled: **Baseline** is one plain prompt to the Chairman's "
        "model; **Baseline + research** is the same prompt given the board's own research; **Board** is the "
        f"Chairman's verdict. {how} Per planted risk: 2 = the recommendation is gated on it or changed by it, "
        "1 = mentioned only, 0 = absent. Actionable is 1–5. Errors counts claims the judge marks wrong, with a "
        "correction"
        + (
            "; ? means the judge didn't mark every entry true or false (grades saved before the mark never do), so "
            "the entries can't be counted without reading them in the JSON"
            if unmarked
            else ""
        )
        + ".\n\n"
        f"**Risk points:** {totals([r for _, r in records])}\n\n"
        "| Scenario | Risks: Baseline | + research | Board | Actionable B / B+R / Board | Errors B / B+R / Board "
        "| Decision | Notes |\n|---|---|---|---|---|---|---|---|\n"
    )
    judged = "".join(
        f"| {r['id']} | {r['j_baseline']} | {r['j_baseline_research']} | {r['j_board']} "
        f"| {r['a_baseline']} / {r['a_baseline_research']} / {r['a_board']} "
        f"| {r['e_baseline']} / {r['e_baseline_research']} / {r['e_board']} | {r['decision']} | {r['notes']} |\n"
        for r in rows
    )
    keyword_table = (
        "\n## Keyword check (secondary)\n\n"
        "Regex hits for each planted risk anywhere in the text. A hit can be a passing mention and a miss can be a "
        "synonym, so read the judged table first.\n\n"
        "| Scenario | Baseline | + research | Board (evidence + debate) | Verdict | Realist blocks (R2) | Seconds "
        "| Cost: board · all |\n|---|---|---|---|---|---|---|---|\n"
    ) + "".join(
        f"| {r['id']} | {r['k_baseline']} | {r['k_research']} | {r['k_board']} | {r['k_verdict']} | {r['blocks']} "
        f"| {r['seconds']} | {r['cost']} |\n"
        for r in rows
    )
    footer = (
        "\nSeconds is the board alone, in-process. Cost is what OpenRouter reported per call (`usage.cost`): the board's 12 "
        "calls, then everything in the scenario (both baselines and the judge too). Calls that report no cost are left out, "
        "so this can undercount; the key's spend counter on openrouter.ai is the real total.\n"
    )
    (out_dir / "report.md").write_text(header + judged + keyword_table + footer, encoding="utf-8")


# ── Main ──────────────────────────────────────────────────────────────────────


async def main() -> None:
    sys.stdout.reconfigure(encoding="utf-8")
    parser = argparse.ArgumentParser()
    parser.add_argument("--only", help="comma-separated scenario ids")
    parser.add_argument("--repeat", type=int, default=1, help="board runs per scenario")
    parser.add_argument("--skip-baseline", action="store_true", help="board only, no single prompts")
    parser.add_argument("--skip-judge", action="store_true")
    parser.add_argument("--judge-model", default=config.CHAIR_MODEL)
    parser.add_argument("--rejudge", type=Path,
                        help="fill in what an earlier run lacks: the research baseline and the judge's grades")
    args = parser.parse_args()

    if args.rejudge:
        records = []
        for path in sorted(args.rejudge.glob("*.json")):
            record = json.loads(path.read_text(encoding="utf-8"))
            await add_research_baseline(record, args)
            await add_judgement(record, args)
            path.write_text(json.dumps(record, indent=2), encoding="utf-8")
            records.append((path.stem, record))
            print(f"▶ {path.stem}: {row(record, path.stem)['j_board']} board", flush=True)
        write_report(args.rejudge, records)
        print(f"\nReport: {args.rejudge / 'report.md'}")
        return

    scenarios = json.loads((EVAL_DIR / "scenarios.json").read_text(encoding="utf-8"))
    if args.only:
        wanted = set(args.only.split(","))
        unknown = wanted - {s["id"] for s in scenarios}
        if unknown:
            raise SystemExit(f"Unknown scenario ids: {', '.join(sorted(unknown))}")
        scenarios = [s for s in scenarios if s["id"] in wanted]

    out_dir = EVAL_DIR / "results" / datetime.now().strftime("%Y%m%d-%H%M%S")
    out_dir.mkdir(parents=True)
    records = []
    for s in scenarios:
        for n in range(1, args.repeat + 1):
            name = s["id"] if args.repeat == 1 else f"{s['id']}-r{n}"
            print(f"▶ {name}", flush=True)
            record = await run_scenario(s, args)
            (out_dir / f"{name}.json").write_text(json.dumps(record, indent=2), encoding="utf-8")
            records.append((name, record))
            r = row(record, name)
            print(f"  judged risks: baseline {r['j_baseline']} · + research {r['j_baseline_research']} · board "
                  f"{r['j_board']} · {r['decision']} · {r['seconds']}s · {r['cost']} {r['notes']}", flush=True)

    write_report(out_dir, records)
    print(f"\nReport: {out_dir / 'report.md'}")


if __name__ == "__main__":
    asyncio.run(main())
