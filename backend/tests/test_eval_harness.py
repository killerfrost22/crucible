"""The eval harness grades what it says it grades: blind answers, and only the errors the judge stands by."""

from __future__ import annotations

import asyncio
import json
import re
import sys
from pathlib import Path

import pytest

EVAL_DIR = Path(__file__).resolve().parents[1] / "eval"
sys.path.insert(0, str(EVAL_DIR))

import run_eval  # noqa: E402

RECORDS = sorted((EVAL_DIR / "results").glob("*/*.json"))

# What would tell the judge an answer is the board's: its fact IDs, or a name only the board uses for itself.
GIVEAWAY = re.compile(
    r"\bF\d{1,2}\b"
    r"|\bChairman\b|\bIndustry Expert\b|\bAI[- ]Tools Expert\b|\bRealist\b|\bStrategist\b|\bDevil[’']s Advocate\b"
    r"|(?<!across )\bthe board\b(?! of\b)"
    r"|\b(?:every|each|no|any|one|all|the|other) seats?\b",
    re.I,
)


def judged_prompt(record: dict) -> str:
    """The prompt the judge would get for this record, with the model call replaced."""
    sent: list[str] = []

    async def fake_ask(prompt: str, model: str = "", **_: object) -> str:
        sent.append(prompt)
        letters = re.findall(r"^ANSWER ([A-C])$", prompt, re.M)
        return json.dumps({"answers": {letter: {"risks": [], "actionable": 3, "errors": []} for letter in letters}})

    original = run_eval.ask
    run_eval.ask = fake_ask
    try:
        asyncio.run(run_eval.judge(record["scenario"], run_eval.answers_of(record), "judge"))
    finally:
        run_eval.ask = original
    return sent[0]


@pytest.mark.parametrize("path", RECORDS, ids=lambda p: f"{p.parent.name}/{p.stem}")
def test_the_judge_never_sees_the_board_name_itself(path: Path) -> None:
    record = json.loads(path.read_text(encoding="utf-8"))
    answers = judged_prompt(record).split("\nANSWER ", 1)[1]
    assert GIVEAWAY.findall(answers) == []


@pytest.mark.parametrize(
    ("text", "blinded"),
    [
        ("The Devil's Advocate conceded that autonomous pricing needs the table.",
         "One reviewer conceded that autonomous pricing needs the table."),
        ("The Chairman notes that F11 lists $75/month billed annually.",
         "This review notes that a source lists $75/month billed annually."),
        ("Every seat agrees prices probably need to rise. No seat could show that a flat 8% fits.",
         "Every reviewer agrees prices probably need to rise. No reviewer could show that a flat 8% fits."),
        ("The board has seen no booked events.", "This review has seen no booked events."),
        ("which would strengthen the Devil's Advocate case for final prices",
         "which would strengthen one reviewer's case for final prices"),
        ("The Strategist's lock-in worry is an assumption. F5 is a vendor design.",
         "One reviewer's lock-in worry is an assumption. A source is a vendor design."),
        ("Thin-margin items lose profit faster (F1, F3). One increase is less noticeable (F2, a blog's view).",
         "Thin-margin items lose profit faster. One increase is less noticeable (a blog's view)."),
        ("Rules are checked (F8, unverified). Pricing unverified (F12 unverified). Cost (a guide's figure, F4).",
         "Rules are checked (unverified). Pricing unverified (unverified). Cost (a guide's figure)."),
        ("Use the F4 question list. F2 and F3 say so.", "Use the source's question list. The sources say so."),
    ],
)
def test_blind_rewrites_the_board_s_own_words(text: str, blinded: str) -> None:
    assert run_eval.blind(text) == blinded


def test_blind_leaves_an_advisor_s_ordinary_words() -> None:
    text = ("A flat 8% across the board would stand out. Ask the Maryland dental board and the board of directors. "
            "The plan is $20 per user with a 2-seat minimum, about $90/month for four seats. Exclude chair-renting "
            "stylists; a realist plan helps.")
    assert run_eval.blind(text) == text


def grades(*errors: list[dict]) -> dict:
    return {arm: {"risks": [{"score": 2}], "actionable": 4, "errors": e} for arm, e in zip(run_eval.ARMS, errors)}


def test_errors_count_only_what_the_judge_stands_by() -> None:
    record = json.loads(RECORDS[0].read_text(encoding="utf-8"))
    record["judge"] = grades(
        [{"claim": "a", "correction": "Not confident enough to call this an error.", "wrong": False},
         {"claim": "b", "correction": "A business relationship does not substitute for consent.", "wrong": True}],
        [{"claim": "c", "correction": "This is broadly accurate; no clear error.", "wrong": False}],
        [],
    )
    row = run_eval.row(record, "x")
    assert (row["e_baseline"], row["e_baseline_research"], row["e_board"]) == ("1", "0", "0")


def test_an_old_grade_s_errors_are_not_counted_as_if_confirmed() -> None:
    """Grades from before the "wrong" mark list claims the judge calls right; the report says it can't count them."""
    path = EVAL_DIR / "results" / "20261110-214837" / "salon-client-data-free-ai.json"
    record = json.loads(path.read_text(encoding="utf-8"))
    row = run_eval.row(record, path.stem)
    assert (row["e_baseline"], row["e_baseline_research"], row["e_board"]) == ("0", "?", "0")


def test_the_report_explains_an_uncounted_grade(tmp_path: Path) -> None:
    path = EVAL_DIR / "results" / "20261110-214837" / "salon-client-data-free-ai.json"
    run_eval.write_report(tmp_path, [(path.stem, json.loads(path.read_text(encoding="utf-8")))])
    report = (tmp_path / "report.md").read_text(encoding="utf-8")
    assert "| 0 / ? / 0 |" in report
    assert "? is a grade from before the judge marked them" in report
