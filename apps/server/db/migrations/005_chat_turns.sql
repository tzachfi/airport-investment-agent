-- Keeps overlapping requests to one chat apart.

-- Taking numbers from the session row makes writers wait for each other, so none can collide.
ALTER TABLE chat.chat_session ADD COLUMN next_seq integer NOT NULL DEFAULT 0;
UPDATE chat.chat_session s SET next_seq = m.next_seq
FROM (SELECT session_id, max(seq) + 1 AS next_seq FROM chat.chat_message GROUP BY session_id) m
WHERE m.session_id = s.id;

ALTER TABLE chat.chat_message ADD COLUMN turn integer;
UPDATE chat.chat_message m SET turn = t.turn
FROM (
  SELECT id, coalesce(max(seq) FILTER (WHERE role = 'user')
                        OVER (PARTITION BY session_id ORDER BY seq), 0) AS turn
  FROM chat.chat_message
) t
WHERE t.id = m.id;
ALTER TABLE chat.chat_message ALTER COLUMN turn SET NOT NULL;
ALTER TABLE chat.chat_message ADD CHECK (turn BETWEEN 0 AND seq);

COMMENT ON COLUMN chat.chat_message.turn IS
  'seq of the question this message belongs to. Order a chat by turn, then seq.';
