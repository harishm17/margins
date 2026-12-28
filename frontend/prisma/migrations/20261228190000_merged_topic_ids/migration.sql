-- Review and voice sessions that still name a topic merged into another. Data rewrite; no schema change.
--
-- Until now a merge moved a session's `topic_ids` and the topic's concepts, and left the merged topic's id on the questions
-- inside the row. A review question with such an id could never be answered: its evidence named a topic that was not there. A
-- merge now rewrites them (moveItemSessions and moveVoiceQuestions in lib/topics/topic-references.ts); this does the rows
-- it left before.
--
-- A merge records no target, but it keeps the ids of the concepts it moves, so the topic a question's own concept (the
-- first it names) is in now is where the merged topic went. The concepts of a deleted topic went with it: its questions
-- match nothing here and stay as they are. The most common answer wins, for a question whose concept is from another topic.
-- Running it again finds nothing.
DO $$
DECLARE
  moved record;
BEGIN
  FOR moved IN
    SELECT named.project_id, named.old_id, mode() WITHIN GROUP (ORDER BY c.topic_id) AS new_id
    FROM (
      SELECT s.project_id, item ->> 'topicId' AS old_id, item -> 'conceptIds' ->> 0 AS concept_id
      FROM item_sessions s
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.items) = 'array' THEN s.items ELSE '[]'::jsonb END) AS item
      UNION ALL
      SELECT s.project_id, question ->> 'topic_id', question -> 'concept_ids' ->> 0
      FROM voice_drill_sessions s
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(s.question_set) = 'array' THEN s.question_set ELSE '[]'::jsonb END) AS question
    ) AS named
    JOIN concepts c ON c.id = named.concept_id AND c.project_id = named.project_id
    WHERE named.old_id <> '' AND NOT EXISTS (SELECT 1 FROM topics t WHERE t.id = named.old_id)
    GROUP BY named.project_id, named.old_id
  LOOP
    UPDATE item_sessions
    SET items = replace(items::text, to_json(moved.old_id)::text, to_json(moved.new_id)::text)::jsonb,
        results = replace(results::text, to_json(moved.old_id)::text, to_json(moved.new_id)::text)::jsonb
    WHERE project_id = moved.project_id
      AND (strpos(items::text, to_json(moved.old_id)::text) > 0 OR strpos(results::text, to_json(moved.old_id)::text) > 0);

    UPDATE voice_drill_sessions
    SET question_set = replace(question_set::text, to_json(moved.old_id)::text, to_json(moved.new_id)::text)::jsonb
    WHERE project_id = moved.project_id AND strpos(question_set::text, to_json(moved.old_id)::text) > 0;
  END LOOP;
END $$;
