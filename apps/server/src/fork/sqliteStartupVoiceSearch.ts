/**
 * Matches user messages whose stored text is the attachment-only placeholder but that now hold
 * at least one non-empty completed voice transcript and populated `search_text`, so FTS5 and
 * thread search index the transcript instead of falling back to the literal placeholder text.
 */
export const completedVoiceTranscriptConditionSql = (row: string): string => `(
  ${row}.search_text IS NOT NULL
  AND length(trim(${row}.search_text)) > 0
  AND json_valid(${row}.payload_json)
  AND json_type(${row}.payload_json, '$.voiceTranscripts') = 'object'
  AND EXISTS (
    SELECT 1
    FROM json_each(${row}.payload_json, '$.voiceTranscripts') AS vt
    WHERE json_extract(vt.value, '$.status') = 'completed'
      AND length(trim(COALESCE(json_extract(vt.value, '$.transcript'), ''))) > 0
  )
)`;
