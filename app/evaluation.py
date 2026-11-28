"""Offline grounding checks for editable card drafts."""

import re
from typing import Literal

from pydantic import BaseModel

from app.generator import GLOSSARY, MockGenerator
from app.schemas import CardExtrasMixin, Excerpt, Kind, Text

SENTENCE_END = re.compile(r"(?<=[.!?])\s+|\n+")
CLAIM = re.compile(
    r"\b(?:i|we)(?: have|'ve)? (?:led|built|designed|architected|migrated|"
    r"reduced|improved|increased|cut|saved|managed|owned|maintained|deployed|"
    r"automated|created|implemented|developed|resolved|fixed|troubleshot|configured|"
    r"optimized|scaled|delivered|launched|supported|administered|operated|monitored|"
    r"wrote|authored|spearheaded|drove|achieved|eliminated|prevented|handled|worked)\b"
)
PLACEHOLDER = re.compile(r"\[[^\[\]\n]+\]")
METRIC = re.compile(
    r"(?<![\w.,])(?P<sign>[+-]?)(?P<currency>[$€£]?)"
    r"(?P<number>\d+(?:,\d+)*(?:\.\d+)?)(?P<unit>\s*%)?"
    r"(?!\w|[.,]\d)"
)


class DraftEvaluationInput(CardExtrasMixin):
    front: Text
    back: Text
    kind: Kind = "vocabulary"
    source_text: Excerpt


class Finding(BaseModel):
    field: str
    code: Literal["unsupported_metric", "unsupported_claim", "unresolved_placeholder"]


class DraftEvaluation(BaseModel):
    findings: list[Finding]


def normalize(text: str) -> str:
    return " ".join(text.casefold().replace("’", "'").split())


def metrics(text: str) -> set[tuple[str, str, str, str]]:
    return {
        (
            match["sign"] or "+",
            match["currency"],
            re.sub(r"(?<=\d),(?=\d{3}(?:,|\.|$))", "", match["number"]),
            "%" if match["unit"] else "",
        )
        for match in METRIC.finditer(text)
    }


def evaluate_draft(draft: DraftEvaluationInput) -> DraftEvaluation:
    source_metrics = metrics(draft.source_text)
    source_sentences = {
        normalize(sentence).removesuffix(".") for sentence in SENTENCE_END.split(draft.source_text)
    }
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
    )

    findings = []
    for field, value in fields:
        if field == "back" and practice_answer:
            continue
        if PLACEHOLDER.search(value):
            findings.append(Finding(field=field, code="unresolved_placeholder"))
        if metrics(value) - source_metrics:
            findings.append(Finding(field=field, code="unsupported_metric"))
        if any(
            CLAIM.search(sentence) and sentence.removesuffix(".") not in source_sentences
            for sentence in map(normalize, SENTENCE_END.split(value))
        ):
            findings.append(Finding(field=field, code="unsupported_claim"))
    return DraftEvaluation(findings=findings)
