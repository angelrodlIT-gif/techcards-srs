"""Offline grounding checks for editable card drafts."""

import re
from collections.abc import Iterator
from typing import Annotated, Literal

from pydantic import BaseModel, Field, StringConstraints

from app.generator import GLOSSARY, MockGenerator
from app.schemas import (
    MAX_ACCEPTED_ANSWER_CHARS,
    MAX_ACCEPTED_ANSWERS,
    Excerpt,
    Explanation,
    Kind,
    NoNul,
    Text,
)

SENTENCE_END = re.compile(r"(?<=[.!?])\s++|(?m:^)[ \t]*+(?:[-*•]|[0-9]++[.)])[ \t]++")
CLAIM = re.compile(
    r"\b(?:i|we)(?: have|'ve)? (?:led|built|designed|architected|migrated|"
    r"reduced|improved|increased|cut|saved|managed|owned|maintained|deployed|"
    r"automated|created|implemented|developed|resolved|fixed|troubleshot|configured|"
    r"optimized|scaled|delivered|launched|supported|administered|operated|monitored|"
    r"wrote|authored|spearheaded|drove|achieved|eliminated|prevented|handled|worked)\b"
)
PLACEHOLDER = re.compile(r"\[[^\[\]]++\]")
METRIC = re.compile(
    r"(?<!\w)(?P<sign>[+-]?)(?P<currency>[$€£]?)"
    r"(?P<number>"
    r"[0-9]{1,3}(?P<group>[,. \u00a0\u2009\u202f])[0-9]{3}(?:(?P=group)[0-9]{3})*+"
    r"(?:(?!(?P=group))[,.][0-9]++)?(?![0-9])"
    r"|[0-9]++(?:\.[0-9]++)?"
    r")(?P<unit>[^\S\r\n]*+%)?"
)
PROPERTY_QUESTION = re.compile(
    r"^(?:which|what|who) (?:[\w-]+ ){0,12}?(?:is|are|was|were) (?P<property>[^?]+)\?$"
)
COUNT_QUESTION = re.compile(
    r"^how many (?P<entity>[\w-]+(?: [\w-]+){0,11}?)"
    r"(?: (?:did|do|does|were|are|was|is|have|has|had|can|could|would|will) (?P<rest>[^?]+))?\?$"
)
COPULA = re.compile(r" (?:is|are|was|were) ")
NON_ASSERTION = re.compile(
    r"\b(?:whether|if|unless|might|may|could|apparently|allegedly|"
    r"asks?|asked|wonders?|wondered|questions?|questioned|"
    r"says?|said|claims?|claimed|believes?|believed|thinks?|thought|"
    r"assumes?|assumed|reports?|reported|suggests?|suggested|"
    r"knows?|knew|denies|denied|doubts?|doubted|that)\b"
)
SUBJECT = re.compile(r"[\w-]+(?: [\w-]+){0,7}")
DraftAnswer = Annotated[
    str, StringConstraints(strip_whitespace=True, max_length=MAX_ACCEPTED_ANSWER_CHARS), NoNul
]
Metric = tuple[str, str, str, str]


class DraftEvaluationInput(BaseModel):
    front: Text
    back: Text
    kind: Kind = "vocabulary"
    source_text: Excerpt
    explanation: Explanation | None = None
    accepted_answers: list[DraftAnswer] = Field(
        default_factory=list, max_length=MAX_ACCEPTED_ANSWERS
    )


class Finding(BaseModel):
    field: str
    code: Literal[
        "unsupported_metric", "unsupported_claim", "unresolved_placeholder", "unresolved_question"
    ]


class DraftEvaluation(BaseModel):
    findings: list[Finding]


def normalize(text: str) -> str:
    return " ".join(text.casefold().replace("’", "'").split())


def metric_matches(text: str) -> Iterator[re.Match[str]]:
    for match in METRIC.finditer(text):
        end = match.end()
        if end == len(text) or not (text[end].isalnum() or text[end] == "_"):
            yield match


def metric_key(match: re.Match[str]) -> Metric:
    number = match["number"]
    if group := match["group"]:
        number = number.replace(group, "").replace(",", ".")
    whole, _, fraction = number.partition(".")
    magnitude = whole.lstrip("0") or "0"
    if fraction := fraction.rstrip("0"):
        magnitude += f".{fraction}"
    sign = "-" if match["sign"] == "-" and magnitude != "0" else "+"
    return sign, match["currency"], magnitude, "%" if match["unit"] else ""


def sentences(text: str) -> list[str]:
    return [
        normalized
        for part in SENTENCE_END.split(text)
        if (normalized := normalize(part).removesuffix("."))
    ]


def assertions(parts: list[str]) -> list[str]:
    return [part for part in parts if "?" not in part and not NON_ASSERTION.search(part)]


def property_asserted(part: str, expected: str) -> bool:
    copula = COPULA.search(part)
    if copula is None:
        return False
    subject = part[: copula.start()]
    return bool(SUBJECT.fullmatch(subject)) and part[copula.end() :] == expected


def entity_counts(parts: list[str], entity: str, action: str | None) -> set[Metric]:
    noun = re.compile(rf" {re.escape(entity)}(?![\w-])")
    verbs = () if action is None else (action, action + "s", action + "d", action + "ed")
    counts = set()
    for part in parts:
        for match in metric_matches(part):
            if not noun.match(part, match.end()):
                continue
            if verbs and not any(
                part.endswith(f" {verb} ", 0, match.start())
                or match.start() == len(verb) + 1
                and part.startswith(f"{verb} ")
                for verb in verbs
            ):
                continue
            key = metric_key(match)
            if key[0] == "+" and not key[1] and not key[3] and "." not in key[2]:
                counts.add(key)
    return counts


def answers_question(front: str, answer: list[str], evidence: list[str]) -> bool:
    if question := PROPERTY_QUESTION.fullmatch(front):
        return any(
            part in evidence and property_asserted(part, question["property"]) for part in answer
        )
    if question := COUNT_QUESTION.fullmatch(front):
        rest = (question["rest"] or "").split()
        action = rest[1] if len(rest) > 1 and rest[0] in {"you", "we", "they"} else None
        counts = entity_counts(answer, question["entity"], action)
        return len(counts) == 1 and counts <= entity_counts(evidence, question["entity"], action)
    return True


def evaluate_draft(draft: DraftEvaluationInput) -> DraftEvaluation:
    source_metrics = {metric_key(match) for match in metric_matches(draft.source_text)}
    source_parts = sentences(draft.source_text)
    source_sentences = set(source_parts)
    source_evidence = assertions(source_parts)
    front = normalize(draft.front)
    practice_answer = draft.kind == "interview_phrase" and any(
        card.kind == draft.kind
        and normalize(card.front) == normalize(draft.front)
        and normalize(card.back) == normalize(draft.back)
        for card in MockGenerator().generate(draft.source_text, len(GLOSSARY) + 2)
    )
    fields = [("front", draft.front), ("back", draft.back)]
    if draft.explanation:
        fields.append(("explanation", draft.explanation))
    fields.extend(
        (f"accepted_answers[{index}]", answer)
        for index, answer in enumerate(draft.accepted_answers)
        if answer
    )

    findings = []
    for field, value in fields:
        if field == "back" and practice_answer:
            continue
        if PLACEHOLDER.search(value):
            findings.append(Finding(field=field, code="unresolved_placeholder"))
        if any(metric_key(match) not in source_metrics for match in metric_matches(value)):
            findings.append(Finding(field=field, code="unsupported_metric"))
        parts = sentences(value)
        if any(CLAIM.search(part) and part not in source_sentences for part in parts):
            findings.append(Finding(field=field, code="unsupported_claim"))
        if (field == "back" or field.startswith("accepted_answers[")) and not answers_question(
            front, assertions(parts), source_evidence
        ):
            findings.append(Finding(field=field, code="unresolved_question"))
    return DraftEvaluation(findings=findings)
