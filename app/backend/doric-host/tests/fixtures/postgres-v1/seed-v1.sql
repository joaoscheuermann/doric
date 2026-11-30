-- T4.12's 1.x seed (plan S89, Q6; spec "Files, phase 4", the Compose test).
-- The rows of `seedLegacy` (tests/storage/persisted-v1.ts, without
-- `oversized`) on 1.x's chain at 20261117000000_drop_legacy_runtime_tables,
-- for a database at that migration whose search_path is the target schema
-- (`public` under Compose). Load it with `psql -v ON_ERROR_STOP=1` or as one
-- `pg` query. Regenerate it when persisted-v1.ts changes; test S6 of
-- tests/storage/migrate.test.ts fails when it drifts.
--
-- Generated once, not by a committed script:
-- 1. A server of 1.x's image, postgres:18.4-alpine3.24@sha256:9a8afca5…de15.
-- 2. `persistenceFixture` (tests/helpers/persistence-fixture.ts) on it, then
--    `seedLegacy(fixture.client)`, over `tsc -p tsconfig.spec.json`'s dist-tests.
-- 3. `pg_dump --data-only --inserts --schema=<s> --exclude-table=<s>._prisma_migrations`
--    with that image's pg_dump.
-- 4. Edits: the qualifier `persistence_<32 hex>.` is stripped, and the
--    schema name in pg_dump's comments becomes `-`; the lines
--    `SELECT pg_catalog.set_config('search_path', '', false);`, `\restrict …`
--    and `\unrestrict …` are dropped; the TRUNCATE below is prepended, over
--    every table of the schema but _prisma_migrations, sorted, since the
--    chain inserts rows of its own that the dump holds too.

TRUNCATE TABLE "credential", "storage_blob", "storage_commit", "storage_document", "storage_index_entry", "storage_meta", "storage_stream", "storage_stream_entry", "storage_truncation", "storage_type" RESTART IDENTITY CASCADE;

--
-- PostgreSQL database dump
--


-- Dumped from database version 18.4
-- Dumped by pg_dump version 18.4

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET transaction_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

--
-- Data for Name: credential; Type: TABLE DATA; Schema: -; Owner: doric
--

INSERT INTO credential VALUES ('00000000-0000-4000-8000-000000000002', 'API_TOKEN', 'OPENROUTER_API_KEY', NULL, NULL, '', '2026-11-30 12:37:27.965+00', '2026-11-30 12:37:27.965+00');
INSERT INTO credential VALUES ('66666666-6666-4666-8666-666666666666', 'GIT', 'github', 'jao', 'jao@example.com', 'v1:BwcHBwcHBwcHBwcH:Co3r+H9zYuZ2H4wYrMYxVg==:GqDYlFleR0uT4xQ9Fbs=', '2026-09-25 10:00:00+00', '2026-10-01 11:30:00.25+00');
INSERT INTO credential VALUES ('55555555-5555-4555-8555-555555555555', 'API_TOKEN', 'OPENAI_API_KEY', NULL, NULL, NULL, '2026-09-25 10:00:00+00', '2026-09-25 10:00:00+00');


--
-- Data for Name: storage_blob; Type: TABLE DATA; Schema: -; Owner: doric
--

INSERT INTO storage_blob VALUES ('sha256:6f794896c72963744f3b387ab13dc3f128dd0848078900f36937fa76935c45c3', '\x6120312e78206174746163686d656e74', 16, '2026-11-30 12:37:28.243+00');


--
-- Data for Name: storage_commit; Type: TABLE DATA; Schema: -; Owner: doric
--

INSERT INTO storage_commit VALUES (1, '[{"id": "host-config.configuration/v1", "type": "core.settings/v1"}, {"id": "global", "type": "core.settings-generation/v1"}]', '[]', '[]', '[]', '2026-11-30 12:37:27.965+00');
INSERT INTO storage_commit VALUES (2, '[{"id": "legacy-prisma", "type": "runtime.migration/v1"}]', '[]', '[]', '[]', '2026-11-30 12:37:27.965+00');
INSERT INTO storage_commit VALUES (7, '[]', '["runtime.thread.events/22222222-2222-4222-8222-222222222222"]', '[]', '[]', '2026-11-30 12:37:28.244+00');


--
-- Data for Name: storage_document; Type: TABLE DATA; Schema: -; Owner: doric
--

INSERT INTO storage_document VALUES ('core.settings/v1', 'host-config.configuration/v1', 2, '{"value": {"tools": {"webSearch": {"enabled": "true"}}, "models": {"execution": {"model": "gpt-5", "effort": "high", "providerId": "openai"}}, "execution": {"maxTurns": 32, "streaming": true, "maxToolResultChars": null}, "providers": [{"id": "openai", "kind": "openai", "label": "OpenAI", "models": [{"name": "gpt-5", "reasonings": ["low", "high"], "defaultEffort": "low"}], "configuration": {"token": "55555555-5555-4555-8555-555555555555", "endpoint": "https://api.openai.com/v1"}}, {"id": "codex", "kind": "codex", "configuration": {"token": "55555555-5555-4555-8555-555555555555"}}]}, "version": "1.0.0", "updatedAt": "2026-10-20T09:30:00.000Z", "generation": 3}', '2026-11-30 12:37:27.965+00');
INSERT INTO storage_document VALUES ('core.settings-generation/v1', 'global', 1, '{"generation": 3}', '2026-11-30 12:37:27.965+00');
INSERT INTO storage_document VALUES ('runtime.project/v1', '11111111-1111-4111-8111-111111111111', 1, '{"id": "11111111-1111-4111-8111-111111111111", "name": "Doric", "open": true, "color": null, "state": "ready", "createdAt": "2026-10-20T09:30:00.000Z", "errorCode": null, "startedAt": "2026-10-20T09:30:00.000Z", "updatedAt": "2026-10-20T09:30:00.000Z", "createdKey": "2026-10-20T09:30:00.000Z|11111111-1111-4111-8111-111111111111", "finishedAt": null, "configRevision": 2, "configSnapshot": {"model": "gpt-5", "tools": null}}', '2026-10-20 09:30:00+00');
INSERT INTO storage_document VALUES ('runtime.history/v1', '22222222-2222-4222-8222-222222222222:messages', 1, '{"part": "messages", "value": [{"name": null, "role": "user", "content": "Hello"}, {"role": "assistant", "content": [{"text": "Hi", "type": "text"}]}], "format": "direct.history/v1", "threadId": "22222222-2222-4222-8222-222222222222", "projectId": "11111111-1111-4111-8111-111111111111"}', '2026-10-20 09:30:00+00');
INSERT INTO storage_document VALUES ('runtime.attachment/v1', 'sha256-abababababababababababababababababababababababababababababababab', 1, '{"id": "sha256-abababababababababababababababababababababababababababababababab", "name": "screen.png", "size": 2048, "threadId": "22222222-2222-4222-8222-222222222222", "createdAt": "2026-10-20T09:30:00.000Z", "mediaType": "image/png", "projectId": "11111111-1111-4111-8111-111111111111"}', '2026-10-20 09:30:00+00');
INSERT INTO storage_document VALUES ('runtime.migration/v1', 'legacy-prisma', 1, '{"counts": {"events": 7, "threads": 1, "projects": 1, "histories": 2}, "source": "prisma-legacy", "completedAt": "2026-10-20T09:30:00.000Z"}', '2026-11-30 12:37:27.965+00');
INSERT INTO storage_document VALUES ('mcp.server/v1', '44444444-4444-4444-8444-444444444444', 1, '{"id": "44444444-4444-4444-8444-444444444444", "name": "docs", "oauth": {"scope": null, "tokenType": "Bearer", "discoveryState": {"metadata": {"issuer": "https://auth.example.com", "scopes": null}, "authorizationServerUrl": "https://auth.example.com"}, "clientInformation": {"software": {"id": "doric", "version": 1}, "client_id": "doric-client", "client_name": null, "redirect_uris": ["http://127.0.0.1:8080/callback"]}, "accessCredentialId": "55555555-5555-4555-8555-555555555555"}, "enabled": true, "createdAt": "2026-10-20T09:30:00.000Z", "projectId": "11111111-1111-4111-8111-111111111111", "transport": {"url": "https://mcp.example.com/mcp", "kind": "http", "headers": [{"name": "X-Team", "value": "core"}]}, "updatedAt": "2026-10-20T09:30:00.000Z", "createdKey": "2026-10-20T09:30:00.000Z|44444444-4444-4444-8444-444444444444"}', '2026-10-20 09:30:00+00');
INSERT INTO storage_document VALUES ('runtime.thread/v1', '22222222-2222-4222-8222-222222222222', 1, '{"id": "22222222-2222-4222-8222-222222222222", "cwd": "/workspace", "name": "Main", "open": true, "state": "running", "usage": {"inputTokens": 10, "outputTokens": 5}, "result": null, "cwdRepo": null, "pending": [{"text": "Hello", "source": {"kind": "user", "clientId": "desktop"}, "started": true, "attempts": 1, "promptId": "33333333-3333-4333-8333-333333333333", "revision": 1, "acceptedAt": "2026-10-20T09:30:00.000Z", "acceptedSequence": 1}], "createdAt": "2026-10-20T09:30:00.000Z", "errorCode": null, "projectId": "11111111-1111-4111-8111-111111111111", "startedAt": "2026-10-20T09:30:00.000Z", "updatedAt": "2026-10-20T09:30:00.000Z", "createdKey": "2026-10-20T09:30:00.000Z|22222222-2222-4222-8222-222222222222", "finishedAt": null, "lastStarted": {"at": "2026-10-20T09:30:00.000Z", "promptId": "33333333-3333-4333-8333-333333333333"}, "queuePaused": false, "lastSequence": 7, "activePromptId": "33333333-3333-4333-8333-333333333333", "parentThreadId": null}', '2026-10-20 09:30:00+00');


--
-- Data for Name: storage_index_entry; Type: TABLE DATA; Schema: -; Owner: doric
--



--
-- Data for Name: storage_meta; Type: TABLE DATA; Schema: -; Owner: doric
--

INSERT INTO storage_meta VALUES ('coalesced-thread-deltas', '{"absorbed": 0, "coalesced": 0, "completedAt": "2026-11-30T12:37:27.965Z", "droppedEmpty": 0, "entriesAfter": 0, "entriesBefore": 0, "storageGeneration": null}');
INSERT INTO storage_meta VALUES ('identity', '{"hostId": "77777777-7777-4777-8777-777777777777", "storageGeneration": 3}');


--
-- Data for Name: storage_stream; Type: TABLE DATA; Schema: -; Owner: doric
--

INSERT INTO storage_stream VALUES ('runtime.thread.events/22222222-2222-4222-8222-222222222222', 7);


--
-- Data for Name: storage_stream_entry; Type: TABLE DATA; Schema: -; Owner: doric
--

INSERT INTO storage_stream_entry VALUES ('runtime.thread.events/22222222-2222-4222-8222-222222222222', 1, '{"type": "comments.added/v1", "event": {"text": "Rename this.", "author": "jao", "target": {"id": "src/app.ts", "kind": "file", "anchor": {"form": "source", "line": 3, "path": "src/app.ts", "color": "red"}, "revision": 2}, "commentId": "comment-1", "createdAt": "2026-10-20T09:30:00.000Z", "inReplyTo": null}, "promptId": "33333333-3333-4333-8333-333333333333", "threadId": "22222222-2222-4222-8222-222222222222", "projectId": "11111111-1111-4111-8111-111111111111"}', '2026-10-20 09:30:00+00');
INSERT INTO storage_stream_entry VALUES ('runtime.thread.events/22222222-2222-4222-8222-222222222222', 2, '{"type": "comments.resolved/v1", "event": {"by": "jao", "resolved": true, "commentId": "comment-1"}, "promptId": "33333333-3333-4333-8333-333333333333", "threadId": "22222222-2222-4222-8222-222222222222", "projectId": "11111111-1111-4111-8111-111111111111"}', '2026-10-20 09:30:00+00');
INSERT INTO storage_stream_entry VALUES ('runtime.thread.events/22222222-2222-4222-8222-222222222222', 3, '{"type": "runtime.prompt-finished/v1", "event": {"text": "Done.", "source": {"kind": "user", "clientId": "desktop"}, "status": "completed"}, "promptId": "33333333-3333-4333-8333-333333333333", "threadId": "22222222-2222-4222-8222-222222222222", "projectId": "11111111-1111-4111-8111-111111111111"}', '2026-10-20 09:30:00+00');
INSERT INTO storage_stream_entry VALUES ('runtime.thread.events/22222222-2222-4222-8222-222222222222', 4, '{"type": "openui.answered/v1", "event": {"digest": "cdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcdcd", "answers": [{"id": "q1", "other": null, "options": ["yes"]}], "questionPromptId": "33333333-3333-4333-8333-333333333333"}, "promptId": "33333333-3333-4333-8333-333333333333", "threadId": "22222222-2222-4222-8222-222222222222", "projectId": "11111111-1111-4111-8111-111111111111"}', '2026-10-20 09:30:00+00');
INSERT INTO storage_stream_entry VALUES ('runtime.thread.events/22222222-2222-4222-8222-222222222222', 5, '{"type": "papercraft.cwd/v1", "event": {"cwd": "/workspace/app"}, "promptId": "33333333-3333-4333-8333-333333333333", "threadId": "22222222-2222-4222-8222-222222222222", "projectId": "11111111-1111-4111-8111-111111111111"}', '2026-10-20 09:30:00+00');
INSERT INTO storage_stream_entry VALUES ('runtime.thread.events/22222222-2222-4222-8222-222222222222', 6, '{"type": "tool.finished", "event": {"name": "terminal", "error": null, "output": {"stdout": "ok", "exitCode": 0}, "toolCallId": "call-1"}, "promptId": "33333333-3333-4333-8333-333333333333", "threadId": "22222222-2222-4222-8222-222222222222", "projectId": "11111111-1111-4111-8111-111111111111"}', '2026-10-20 09:30:00+00');
INSERT INTO storage_stream_entry VALUES ('runtime.thread.events/22222222-2222-4222-8222-222222222222', 7, '{"type": "comments.added/v1", "event": {"text": "Rename this.", "author": "jao", "target": {"id": "src/app.ts", "kind": "file", "anchor": {"source": {"line": 3, "path": "src/app.ts"}}, "revision": 2}, "commentId": "comment-1", "createdAt": "2026-10-20T09:30:00.000Z"}, "promptId": "33333333-3333-4333-8333-333333333333", "threadId": "22222222-2222-4222-8222-222222222222", "projectId": "11111111-1111-4111-8111-111111111111"}', '2026-10-20 09:30:00+00');


--
-- Data for Name: storage_truncation; Type: TABLE DATA; Schema: -; Owner: doric
--

INSERT INTO storage_truncation VALUES ('runtime.thread.events/22222222-2222-4222-8222-222222222222', 7, 2, 4);


--
-- Data for Name: storage_type; Type: TABLE DATA; Schema: -; Owner: doric
--

INSERT INTO storage_type VALUES ('runtime.thread/v1', '[{"name": "byProject", "fields": ["projectId", "createdKey"]}]', '2026-11-30 12:37:28.25+00');


--
-- PostgreSQL database dump complete
--
