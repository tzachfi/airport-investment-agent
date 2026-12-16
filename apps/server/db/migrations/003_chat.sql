CREATE SCHEMA chat;

CREATE TABLE chat.chat_session (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  title       text,
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE chat.chat_message (
  id          bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  session_id  uuid NOT NULL REFERENCES chat.chat_session ON DELETE CASCADE,
  seq         integer NOT NULL CHECK (seq >= 0),
  role        text NOT NULL CHECK (role IN ('user', 'assistant', 'tool')),
  content     jsonb NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (session_id, seq)
);
