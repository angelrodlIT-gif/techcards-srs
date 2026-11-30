# Generate and review flashcards from pasted text

The offline mock returns editable drafts for the selected deck. Use the
[study workflow](../../../../docs/STUDY_LOOP.md#review-generated-cards) to
review the draft before scheduling it.

## Driving it with control-techcards.sh

Start an isolated instance with the default mock and run `doctor "$RUN_ID" --save`.
The following example uses `jq` to pass the exact draft between requests.

```bash
CTRL=.cursor/skills/verify-techcards-srs/scripts/control-techcards.sh
DECK_ID=$("$CTRL" req "$RUN_ID" create-deck POST /decks '{"name":"Job descriptions"}' --body-only | jq -r .id)
SOURCE='This support role requires Python scripting and Linux troubleshooting.'
INPUT=$(jq -nc --argjson deck "$DECK_ID" --arg text "$SOURCE" '{deck_id:$deck,text:$text,max_cards:2}')
DRAFTS=$("$CTRL" req "$RUN_ID" generate POST /cards/generate "$INPUT" --body-only)
jq -e 'length == 2 and all(.[]; .status == "needs_human_review" and has("draft_id") and (has("id") | not))' <<< "$DRAFTS"
"$CTRL" req "$RUN_ID" due-before GET "/decks/$DECK_ID/due" --body-only | jq -e '. == []'

EDITED=$(jq -c --arg source "$SOURCE" '.[0] + {
  front:"What scripting skill does the vacancy require?",
  back:"Python scripting", source_text:$source, quote:$source
}' <<< "$DRAFTS")
EVALUATION_ID=$("$CTRL" req "$RUN_ID" evaluate POST /cards/generate/evaluate "$EDITED" --body-only | jq -er '.evaluation_id // empty')
# Send only after personally checking the English, accuracy, ambiguity and evidence.
CONFIRMED=$(jq -c --arg id "$EVALUATION_ID" '. + {
  evaluation_id:$id,
  confirmation:{english_usefulness:true,technical_accuracy:true,unambiguous:true,source_grounding:true}
}' <<< "$EDITED")
"$CTRL" req "$RUN_ID" approve POST /cards/generate/approve "$CONFIRMED"
"$CTRL" req "$RUN_ID" due-after GET "/decks/$DECK_ID/due" --body-only | jq -e 'length == 1'
"$CTRL" req "$RUN_ID" replay POST /cards/generate/approve "$CONFIRMED"
"$CTRL" db-query "$RUN_ID" counts "SELECT COUNT(*) FROM cards WHERE deck_id=$DECK_ID;"
```

Generation and evaluation return `200`. Approval returns `201` and replay
returns `409`. The due queue starts empty and ends with one card. Capture logs
with `logs "$RUN_ID"` and remove the isolated instance with `cleanup "$RUN_ID"`.

For generator-only checks, replay the same input and verify identical ordered
`(front, back, kind)` values and fresh draft IDs. An unrecognized input yields
up to two generic templates. Invalid text length or `max_cards` returns `422`,
and a missing deck returns `404`.
