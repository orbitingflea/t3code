/**
 * Matches user messages whose stored text is the attachment-only placeholder but that now hold
 * at least one non-empty completed voice transcript, so FTS5 and thread search index them.
 */
export const completedVoiceTranscriptConditionSql = (row: string): string => `(
  json_valid(${row}.payload_json)
  AND json_type(${row}.payload_json, '$.voiceTranscripts') = 'object'
  AND EXISTS (
    SELECT 1
    FROM json_each(${row}.payload_json, '$.voiceTranscripts') AS vt
    WHERE json_extract(vt.value, '$.status') = 'completed'
      AND length(trim(COALESCE(json_extract(vt.value, '$.transcript'), ''))) > 0
  )
)`;
