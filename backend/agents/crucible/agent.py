"""The board as an ADK graph workflow.

START → intake → researcher → check_sources → convene → 5 seats (Round 1) → round1 join → open_rebuttal
      → 5 seats (Round 2) → round2 join → close_debate → chairman

Session state written along the way (read by the frontend from each event's stateDelta):
  intake, evidence_mode, evidence, round1, round2, verdict; the owner later adds ratification.
check_sources rewrites `evidence`, adding `check` = {status, checked_at, http_status} to every fact
whose source is an http(s) URL (see sources.py).
"""

from __future__ import annotations

import json
import logging
import re
from typing import Any

import litellm
from google.adk import Event
from google.adk.agents import LlmAgent
from google.adk.agents.callback_context import CallbackContext
from google.adk.models.llm_request import LlmRequest
from google.adk.models.llm_response import LlmResponse
from google.adk.tools import google_search
from google.adk.workflow import JoinNode, RetryConfig, Workflow
from google.genai import types
from pydantic import ValidationError

from . import config, sources
from .schemas import Evidence, Intake, Verdict
from .seats import (
    ROUND1_PROMPT,
    ROUND2_PROMPT,
    SEATS,
    Seat,
    chairman_instruction,
    render_round,
    researcher_instruction,
    seat_instruction,
)

# Some models leak prompt-format tags into their answers (seen: `</reasoning_effort>` from Claude Haiku 5.5 via
# OpenRouter). Our answers are plain text, so any bare XML-like tag is an artifact the owner should never see.
_LEAKED_TAG = re.compile(r"</?[a-z][a-z_]*>")

log = logging.getLogger(__name__)

# A meeting is paid for as a whole, so one bad answer or a short outage shouldn't lose it. A model call runs once more,
# 1.5-4.5 s later, after an answer that doesn't fit its schema or is empty, or after a 429 or 5xx that LiteLLM's own
# retries didn't get past (LiteLLM tries 5 times in all: 429s 1, 2 then 4 s apart, other errors back to back). A retry
# repeats only that call; finished nodes never rerun.
# Never retried, so the meeting ends (classify_model_error, reject_empty_answer):
# - a call that timed out or lost its connection, at any layer: the model may have answered, and billed, upstream;
# - any other 4xx (bad request, key, credit, access, model not found): asking again gets the same answer;
# - an answer the provider withheld itself (a content filter, SAFETY).
# Worst case per model call: 2 billed answers, or 10 failed requests; a timeout or dropped connection stays at
# LiteLLM's 5 requests, as before retries were added.
# frontend/src/lib/useBoardRun.ts (meetingOver) mirrors which failures end a meeting: keep the two in step.
RETRY_ONCE = RetryConfig(
    max_attempts=2,
    initial_delay=3.0,
    jitter=0.5,
    exceptions=[
        "ValidationError",  # the answer doesn't fit the node's output schema (cut off, missing a field, bad value)
        "EmptyAnswer",  # no answer text at all
        "APIError",  # a 429 or 5xx: LiteLLM's errors (OpenAI's APIError) and google-genai's
    ],
)
# A hung call ends the meeting instead of holding it open. The slowest node in the recordings, the Researcher with web
# search, took under 50 s.
CALL_TIMEOUT = 120.0
# The whole meeting, retries included, ends with a saved error before Vercel's 300 s function limit can end it
# silently. Recorded meetings took 55-80 s.
MEETING_TIMEOUT = 280.0
# Statuses of a request that timed out somewhere between us and the model, which may still have run.
_TIMED_OUT = {408, 504, 522, 524}


class EmptyAnswer(ValueError):
    """The model finished without answer text. ADK only marks that on the event, which would let the meeting go on."""


class AnswerWithheld(Exception):
    """The provider ended the answer itself (a content filter, SAFETY); asking again would likely end the same way."""


class ModelCallTimedOut(Exception):
    """The request timed out or lost its connection, so the model may have answered, and billed, upstream."""


class ModelCallRefused(Exception):
    """The provider refused the request (a 4xx other than 408 and 429); the same request would be refused again."""


def reject_empty_answer(callback_context: CallbackContext, llm_response: LlmResponse) -> LlmResponse | None:
    """Raises on a final response with no answer, so the node fails: EmptyAnswer is retried, AnswerWithheld is not."""
    if llm_response.partial:
        return None
    parts = llm_response.content.parts if llm_response.content else None
    # Gemini with Google Search answers with a function call first, which has no text.
    if any((part.text and part.text.strip() and not part.thought) or part.function_call for part in parts or []):
        return None
    if llm_response.error_code:
        reason = getattr(llm_response.error_code, "name", llm_response.error_code)
        raise AnswerWithheld(
            f"{callback_context.agent_name}'s answer was withheld: {reason}. {llm_response.error_message or ''}".strip()
        )
    raise EmptyAnswer(f"{callback_context.agent_name} returned no answer.")


def classify_model_error(callback_context: CallbackContext, llm_request: LlmRequest, error: Exception) -> None:
    """Re-raises the failures RETRY_ONCE must not retry as exceptions outside its list; the message stays the same."""
    # LiteLLM's (and OpenAI's) errors carry `status_code`, google-genai's `code`.
    status = getattr(error, "status_code", None) or getattr(error, "code", None)
    if isinstance(error, (litellm.Timeout, litellm.APIConnectionError)) or status in _TIMED_OUT:
        raise ModelCallTimedOut(str(error)) from error
    if isinstance(status, int) and 400 <= status < 500 and status != 429:
        raise ModelCallRefused(str(error)) from error
    return None


def strip_leaked_tags(callback_context: CallbackContext, llm_response: LlmResponse) -> LlmResponse | None:
    parts = llm_response.content.parts if llm_response.content else None
    if not parts:
        return None
    for part in parts:
        if part.text:
            part.text = _LEAKED_TAG.sub("", part.text)
    return llm_response


def _message_text(node_input: Any) -> str:
    if isinstance(node_input, types.Content):
        return "".join(p.text or "" for p in node_input.parts or [])
    return str(node_input)


def intake(ctx, node_input: Any) -> Event:
    """Accepts an Intake JSON object (the app) or a bare question (ADK dev UI)."""
    text = _message_text(node_input).strip()
    try:
        payload = json.loads(text)
    except json.JSONDecodeError:
        payload = {"question": text}
    try:
        parsed = Intake.model_validate(payload)
    except ValidationError as e:
        raise ValueError(f"Invalid intake: {e}") from e
    ctx.state["intake"] = parsed.model_dump()
    ctx.state["evidence_mode"] = "web" if config.WEB_SEARCH else "model_knowledge"
    # With OpenRouter's web search this message is also the search query, so it names the decision.
    where = ", ".join(v for v in (parsed.profile.industry, parsed.profile.location) if v)
    return Event(output=f"Assemble the shared evidence for this decision: {parsed.question}" + (f" ({where})" if where else ""))


async def check_sources(ctx, node_input: Any) -> Event:
    """Opens every fact's source link; on any internal error the evidence passes through unchanged."""
    evidence = node_input if isinstance(node_input, dict) else ctx.state.get("evidence")
    try:
        checked = await sources.check_evidence(evidence)
    except Exception:
        log.exception("source check failed; passing the evidence through unchecked")
        return Event(output=evidence)
    ctx.state["evidence"] = checked
    return Event(output=checked)


def convene(node_input: Any) -> Event:
    return Event(output=ROUND1_PROMPT)


def open_rebuttal(ctx, node_input: dict[str, Any]) -> Event:
    round1 = {seat.id: node_input[f"{seat.id}_r1"] for seat in SEATS}
    ctx.state["round1"] = round1
    return Event(output=ROUND2_PROMPT.format(transcript=render_round(1, round1)))


def close_debate(ctx, node_input: dict[str, Any]) -> Event:
    round2 = {seat.id: node_input[f"{seat.id}_r2"] for seat in SEATS}
    ctx.state["round2"] = round2
    transcript = render_round(1, ctx.state["round1"]) + "\n\n" + render_round(2, round2)
    return Event(output=f"The full debate follows. Deliver your verdict.\n\n{transcript}")


def _seat_agent(seat: Seat, round_no: int) -> LlmAgent:
    return LlmAgent(
        name=f"{seat.id}_r{round_no}",
        description=f"{seat.title}, round {round_no}",
        model=config.model(config.seat_model_name(seat.id)),
        instruction=seat_instruction(seat),
        include_contents="none",
        output_schema=seat.round1_schema if round_no == 1 else seat.round2_schema,
        after_model_callback=[reject_empty_answer, strip_leaked_tags],
        on_model_error_callback=classify_model_error,
        retry_config=RETRY_ONCE,
        timeout=CALL_TIMEOUT,
    )


researcher = LlmAgent(
    name="researcher",
    description="Assembles the evidence every seat argues from.",
    model=config.model(config.researcher_model_name()),
    instruction=researcher_instruction(config.WEB_SEARCH),
    tools=[google_search] if config.GEMINI_SEARCH_TOOL else [],
    include_contents="none",
    output_schema=Evidence,
    output_key="evidence",
    after_model_callback=[reject_empty_answer, strip_leaked_tags],
    on_model_error_callback=classify_model_error,
    retry_config=RETRY_ONCE,
    timeout=CALL_TIMEOUT,
)

chairman = LlmAgent(
    name="chairman",
    description="Weighs the debate and recommends a decision.",
    model=config.model(config.CHAIR_MODEL),
    instruction=chairman_instruction,
    include_contents="none",
    output_schema=Verdict,
    output_key="verdict",
    after_model_callback=[reject_empty_answer, strip_leaked_tags],
    on_model_error_callback=classify_model_error,
    retry_config=RETRY_ONCE,
    timeout=CALL_TIMEOUT,
)

root_agent = Workflow(
    name="crucible",
    timeout=MEETING_TIMEOUT,
    edges=[
        (
            "START",
            intake,
            researcher,
            check_sources,
            convene,
            tuple(_seat_agent(s, 1) for s in SEATS),
            JoinNode(name="round1"),
            open_rebuttal,
            tuple(_seat_agent(s, 2) for s in SEATS),
            JoinNode(name="round2"),
            close_debate,
            chairman,
        )
    ],
)
