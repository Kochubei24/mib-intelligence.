import test from "node:test";
import assert from "node:assert/strict";
import { analyzeHistoryInChunks, chunkHistoryRows, chunkHistoryRowsWithMetadata, formatHistoryChunkFromRows, summarizeHistoryChunk, reduceHistorySummaryGroup, synthesizeHistorySummaries, isFullHistoryRequest, isHistoryAnalysisRequest, parseRequestedMessageCount, normalizeHistoryTopicCatalog, summarizeHistoryTopicsChunk, reduceHistoryTopicSummaryGroup, synthesizeHistoryTopicCatalog, parseHistoryTopicSelection, formatHistoryTopicCatalog, formatHistoryTopicDetail } from "../src/history-analysis.js";

function row(id, text = "Сообщение " + id) {
  return {
    message_id: id,
    message_date: new Date(Date.UTC(2026, 0, 1, 0, id)).toISOString(),
    sender_type: id % 3 === 0 ? "bot" : "user",
    username: id % 3 === 0 ? null : "member" + id,
    first_name: "Участник",
    last_name: null,
    text,
  };
}

test("explicit message-count history requests are parsed without confusing time periods", () => {
  assert.equal(parseRequestedMessageCount("Что обсуждали за последние 100 сообщений?"), 100);
  assert.equal(parseRequestedMessageCount("Миб, последние 500 сообщений"), 500);
  assert.equal(parseRequestedMessageCount("Что обсуждали за последние 1000 сообщений?"), 1000);
  assert.equal(parseRequestedMessageCount("Проанализируй 2000 последних сообщений"), 2000);
  assert.equal(parseRequestedMessageCount("Что обсуждали за последние 7 дней?"), null);
  assert.equal(parseRequestedMessageCount("Последние 0 сообщений"), null);
  assert.equal(isHistoryAnalysisRequest("Что было за последние 500 сообщений?"), true);
  assert.equal(isHistoryAnalysisRequest("Проанализируй всю историю чата"), true);
  assert.equal(isHistoryAnalysisRequest("Что происходило за последние 7 дней?"), false);
});

test("full-history intent is explicit and does not capture ordinary period questions", () => {
  assert.equal(isFullHistoryRequest("Проанализируй всю историю чата"), true);
  assert.equal(isFullHistoryRequest("Что происходило с самого начала?"), true);
  assert.equal(isFullHistoryRequest("Сделай полный анализ переписки за всё время"), true);
  assert.equal(isFullHistoryRequest("Что обсуждали за последние 7 дней?"), false);
  assert.equal(isFullHistoryRequest("Кто сегодня был активнее?"), false);
});

test("history rows are split in chronological order by message and character limits", () => {
  const rows = Array.from({ length: 7 }, (_, index) => row(index + 1, "x".repeat(40)));
  const chunks = chunkHistoryRows(rows, { maxMessages: 3, maxCharacters: 10000 });
  assert.equal(chunks.length, 3);
  assert.match(chunks[0][0], /message_id=1/);
  assert.match(chunks[0][2], /message_id=3/);
  assert.match(chunks[1][0], /message_id=4/);
  assert.match(chunks[2][0], /message_id=7/);
  assert.ok(chunks.every(chunk => chunk.length <= 3));

  const byCharacters = chunkHistoryRows(rows, { maxMessages: 100, maxCharacters: 150 });
  assert.ok(byCharacters.length > 1);
  assert.ok(byCharacters.every(chunk => chunk.join("\n").length <= 150));
});

test("long messages are split into linked parts without losing their text", () => {
  const originalText = "x".repeat(1300);
  const chunks = chunkHistoryRows([row(77, originalText)], { maxMessages: 10, maxCharacters: 10000 });
  const lines = chunks.flat();
  assert.equal(lines.length, 3);
  assert.ok(lines[0].includes("message_id=77; part=1/3"));
  assert.ok(lines[1].includes("message_id=77; part=2/3"));
  assert.ok(lines[2].includes("message_id=77; part=3/3"));
  const recovered = lines.map(line => {
    const authorStart = line.indexOf("] ") + 2;
    return line.slice(line.indexOf(": ", authorStart) + 2);
  }).join("");
  assert.equal(recovered, originalText);

  const unicodeText = "🙂".repeat(1300);
  const unicodeLines = chunkHistoryRows([row(78, unicodeText)], { maxMessages: 10, maxCharacters: 10000 }).flat();
  const recoveredUnicode = unicodeLines.map(line => {
    const authorStart = line.indexOf("] ") + 2;
    return line.slice(line.indexOf(": ", authorStart) + 2);
  }).join("");
  assert.equal(recoveredUnicode, unicodeText);
  assert.ok(unicodeLines.every(line => !line.includes("�")));
});

test("full-history analysis summarizes every chunk before final synthesis", async () => {
  const rows = Array.from({ length: 5 }, (_, index) => row(index + 1));
  const calls = [];
  const result = await analyzeHistoryInChunks({
    env: { GEMINI_API_KEY: "test" },
    rows,
    question: "Проанализируй всю историю чата",
    isCreator: true,
    modelRunner: async (_env, input, options) => {
      calls.push({ input, options });
      const stage = options.stage;
      return { choices: [{ message: { content: stage === "history_synthesis"
        ? "Итоговый анализ истории."
        : "Сводка фрагмента." } }] };
    },
  });

  assert.equal(result.messageCount, 5);
  assert.equal(result.chunkCount, 1);
  assert.equal(result.answer, "Итоговый анализ истории.");
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.stage, "history_chunk");
  assert.equal(calls[1].options.stage, "history_synthesis");
  assert.match(calls[0].input.messages[1].content, /message_id=1/);
  assert.match(calls[0].input.messages[0].content, /сохраняй точные исходные message_id/);
  assert.match(calls[1].input.messages[0].content, /ссылки на исходные message_id/);
  assert.match(calls[1].input.messages[1].content, /пределах текущего лимита хранения/);
});

test("full-history analysis validates source IDs against the exact chunk and final evidence set", async () => {
  const rows = [row(11), row(12)];
  const calls = [];
  const result = await analyzeHistoryInChunks({
    env: { GEMINI_API_KEY: "test" },
    rows,
    question: "Проанализируй всю историю чата",
    modelRunner: async (_env, input, options) => {
      calls.push({ input, options });
      if (options.stage === "history_chunk") {
        return { choices: [{ message: { content:
          "Участник предложил идею [message_id=11]. Несуществующий источник [message_id=999]." } }] };
      }
      return { choices: [{ message: { content:
        "Подтверждённый вывод [message_id=11]. Выдуманный источник [message_id=12] и [message_id=999]." } }] };
    },
  });

  assert.match(calls[1].input.messages[1].content, /message_id=11/);
  assert.doesNotMatch(calls[1].input.messages[1].content, /message_id=999/);
  assert.match(result.answer, /Подтверждённый вывод \[message_id=11\]/);
  assert.doesNotMatch(result.answer, /message_id=12|message_id=999/);
  assert.deepEqual(result.evidence, [{
    messageId: "11",
    author: "@member11",
    timestamp: rows[0].message_date,
    quote: "Сообщение 11",
  }]);
  assert.match(result.answer, /не прошли проверку/);
});

test("the full retained 25,000-message window is preserved across analysis chunks", () => {
  const rows = Array.from({ length: 25000 }, (_, index) => ({ ...row(index + 1, "x"), username: null, first_name: "A" }));
  const chunks = chunkHistoryRows(rows);
  const referencedIds = chunks.flat().map(line => {
    const match = line.match(/message_id=(\d+)/);
    return match?.[1];
  }).filter(Boolean);

  assert.equal(referencedIds.length, 25000);
  assert.equal(new Set(referencedIds).size, 25000);
  assert.equal(referencedIds[0], "1");
  assert.equal(referencedIds.at(-1), "25000");
  assert.ok(chunks.length >= 25);
});


test("25,000-message history uses bounded hierarchical synthesis requests", async () => {
  const rows = Array.from({ length: 25000 }, (_, index) => row(index + 1));
  const calls = [];
  const result = await analyzeHistoryInChunks({
    env: { GEMINI_API_KEY: "test" },
    rows,
    question: "Проанализируй всю историю чата",
    modelRunner: async (_env, input, options) => {
      const content = input.messages.map(message => message.content).join("\n");
      calls.push({
        stage: options.stage,
        maxTokens: input.max_tokens,
        contentLength: content.length,
        content,
      });

      const userContent = input.messages[1].content;
      if (options.stage === "history_chunk") {
        const ids = [...userContent.matchAll(/message_id=(\d+)/g)].map(match => match[1]);
        return "Сводка фрагмента [message_id=" + ids[0] + "] [message_id=" + ids.at(-1) + "]";
      }
      if (options.stage === "history_reduce") {
        const ids = [...userContent.matchAll(/\[message_id=(\d+)\]/g)].map(match => match[1]);
        return "Объединённая сводка [message_id=" + ids[0] + "] [message_id=" + ids.at(-1) + "]";
      }
      const finalIds = [...userContent.matchAll(/\[message_id=(\d+)\]/g)].map(match => match[1]);
      return "Итоговый анализ [message_id=" + finalIds[0] + "].";
    },
  });

  const chunkCalls = calls.filter(call => call.stage === "history_chunk");
  const reduceCalls = calls.filter(call => call.stage === "history_reduce");
  const finalCalls = calls.filter(call => call.stage === "history_synthesis");

  assert.equal(result.messageCount, 25000);
  assert.ok(result.chunkCount >= 25);
  assert.equal(chunkCalls.length, result.chunkCount);
  let remainingSummaries = chunkCalls.length;
  let expectedReductionCalls = 0;
  while (remainingSummaries > 5) {
    expectedReductionCalls += Math.ceil(remainingSummaries / 5);
    remainingSummaries = Math.ceil(remainingSummaries / 5);
  }
  assert.equal(reduceCalls.length, expectedReductionCalls);
  assert.equal(finalCalls.length, 1);
  assert.equal(calls.length, chunkCalls.length + expectedReductionCalls + 1);
  assert.ok(chunkCalls.every(call => call.contentLength <= 61000));
  assert.ok(reduceCalls.every(call => call.maxTokens === 700));
  assert.ok(reduceCalls.every(call => call.contentLength < 30000));
  assert.ok(finalCalls[0].contentLength < 30000);
  const finalReference = result.answer.match(/\[message_id=(\d+)\]/)?.[0];
  assert.ok(finalReference);
  assert.ok(finalCalls[0].content.includes(finalReference));
});

test("hierarchical reduction repeats until the final request contains at most five summaries", async () => {
  const rows = Array.from({ length: 12000 }, (_, index) => ({ ...row(index + 1, "x"), username: null, first_name: "A" }));
  const stages = [];
  const result = await analyzeHistoryInChunks({
    env: { GEMINI_API_KEY: "test" },
    rows,
    question: "Проанализируй всю историю чата",
    modelRunner: async (_env, input, options) => {
      stages.push(options.stage);
      if (options.stage === "history_chunk") {
        const ids = [...input.messages[1].content.matchAll(/message_id=(\d+)/g)].map(match => match[1]);
        return "Сводка [message_id=" + ids[0] + "]";
      }
      if (options.stage === "history_reduce") {
        const match = input.messages[1].content.match(/\[message_id=(\d+)\]/);
        return "Сводка уровня [message_id=" + (match?.[1] || "1") + "]";
      }
      return "Готовый анализ.";
    },
  });

  assert.ok(result.reductionLevels >= 1);
  assert.equal(stages.at(-1), "history_synthesis");
  assert.equal(stages.filter(stage => stage === "history_reduce").length, 3);
  assert.equal(result.answer, "Готовый анализ.");
});


test("durable chunk metadata reconstructs the exact original formatted parts", () => {
  const source = row(77, "x".repeat(1300));
  const [chunk] = chunkHistoryRowsWithMetadata([source], { maxMessages: 10, maxCharacters: 10000 });
  assert.deepEqual(chunk.messageIds, ["77"]);
  assert.deepEqual(chunk.sourceParts.map(part => part.partIndex), [1, 2, 3]);
  assert.equal(formatHistoryChunkFromRows([source], chunk.sourceParts), chunk.lines.join("\n"));
});

test("durable chunk, reduction and final synthesis helpers validate message references", async () => {
  const calls = [];
  const modelRunner = async (_env, input, options) => {
    calls.push({ input, options });
    if (options.stage === "history_chunk") {
      return "Основа [message_id=11]. Выдуманный ID [message_id=999].";
    }
    if (options.stage === "history_reduce") {
      return "Сводка [message_id=11] и несуществующая [message_id=12].";
    }
    return "Итог [message_id=11] и выдумка [message_id=12].";
  };

  const chunk = await summarizeHistoryChunk({
    env: {},
    transcript: "[2026-01-01; message_id=11] @member: текст",
    question: "Всю историю",
    chunkIndex: 0,
    chunkCount: 1,
    messageIds: ["11"],
    modelRunner,
  });
  assert.match(chunk.summary, /message_id=11/);
  assert.doesNotMatch(chunk.summary, /message_id=999/);
  assert.deepEqual(chunk.messageIds, ["11"]);

  const reduced = await reduceHistorySummaryGroup({
    env: {},
    question: "Всю историю",
    summaries: [chunk.summary],
    level: 1,
    batchIndex: 1,
    batchCount: 1,
    modelRunner,
  });
  assert.match(reduced.summary, /message_id=11/);
  assert.doesNotMatch(reduced.summary, /message_id=12/);

  const final = await synthesizeHistorySummaries({
    env: {},
    question: "Всю историю",
    summaries: [reduced.summary],
    messageCount: 1,
    modelRunner,
  });
  assert.match(final, /message_id=11/);
  assert.doesNotMatch(final, /message_id=12/);
  const finalSystemPrompt = calls.at(-1).input.messages[0].content;
  assert.match(finalSystemPrompt, /наблюдательност/iu);
  assert.match(finalSystemPrompt, /не поддакивай автоматически/iu);
  assert.doesNotMatch(finalSystemPrompt, /444 видимых символ/iu,
    "the distinctive voice applies to full-history reports without imposing the ordinary reply cap");
  assert.equal(calls.length, 3);
});


test("topic catalog normalization bounds titles, details, topics, and source references", () => {
  const allowed = new Set(["11", "12"]);
  const catalog = normalizeHistoryTopicCatalog({
    topics: [
      { title: " A clear topic title ", detail: "  Short analytical detail.  ", source_ids: ["11", "999", "11"] },
      { title: "a CLEAR topic title", detail: "Duplicate topic.", source_ids: ["12"] },
      { title: "B".repeat(80), detail: "D".repeat(1900), source_ids: ["12"] },
      { title: "Unverified", detail: "No valid source remains.", source_ids: ["999"] },
    ],
  }, allowed);
  assert.equal(catalog.topics.length, 2);
  assert.equal(catalog.topics[0].title, "A clear topic title");
  assert.equal(catalog.topics[0].detail, "Short analytical detail.");
  assert.deepEqual(catalog.topics[0].source_ids, ["11"]);
  assert.equal(Array.from(catalog.topics[1].title).length, 63);
  assert.equal(Array.from(catalog.topics[1].detail).length, 1200);
  assert.deepEqual(catalog.topics[1].source_ids, ["12"]);
  assert.throws(() => normalizeHistoryTopicCatalog({ topics: [] }, allowed), /no valid topics/);
  assert.throws(() => normalizeHistoryTopicCatalog({
    topics: [{ title: "Unverified", detail: "No matching snapshot message.", source_ids: ["999"] }],
  }, allowed), /no valid topics/);
});

test("topic analysis chunk output is structured and rejects invented message IDs", async () => {
  let call;
  const result = await summarizeHistoryTopicsChunk({
    env: {},
    transcript: "[2026-01-01; message_id=11] @a: обсуждали план",
    question: "Что обсуждали?",
    chunkIndex: 0,
    chunkCount: 1,
    messageIds: ["11"],
    modelRunner: async (_env, input, options) => {
      call = { input, options };
      return JSON.stringify({ topics: [
        { title: "Планы", detail: "Участники сравнили несколько вариантов.", source_ids: ["11", "999"] },
      ] });
    },
  });
  const stored = JSON.parse(result.summary);
  assert.equal(call.options.stage, "history_topic_chunk");
  assert.match(call.input.messages[0].content, /недоверенные данные/);
  assert.deepEqual(stored.topics[0].source_ids, ["11"]);
  assert.deepEqual(result.messageIds, ["11"]);
});

test("topic reduction merges source summaries and never retains unverified IDs", async () => {
  const summaries = [
    JSON.stringify({ topics: [{ title: "Планы", detail: "Обсудили вариант A.", source_ids: ["11"] }] }),
    JSON.stringify({ topics: [{ title: "Продолжение планов", detail: "Обсудили вариант B.", source_ids: ["12"] }] }),
  ];
  let call;
  const result = await reduceHistoryTopicSummaryGroup({
    env: {},
    question: "Что обсуждали?",
    summaries,
    level: 1,
    batchIndex: 1,
    batchCount: 1,
    modelRunner: async (_env, input, options) => {
      call = { input, options };
      return JSON.stringify({ topics: [
        { title: "Планы", detail: "Сопоставили варианты A и B.", source_ids: ["11", "12", "999"] },
      ] });
    },
  });
  const stored = JSON.parse(result.summary);
  assert.equal(call.options.stage, "history_topic_reduce");
  assert.match(call.input.messages[0].content, /Объединяй повторяющиеся/);
  assert.deepEqual(stored.topics[0].source_ids, ["11", "12"]);
});

test("final topic catalog is capped at 15 and selection summaries are ready before delivery", async () => {
  const summaries = [JSON.stringify({ topics: Array.from({ length: 18 }, (_, i) => ({
    title: "Тема " + (i + 1),
    detail: "Содержательный пересказ темы " + (i + 1) + ".",
    source_ids: ["11"],
  })) })];
  let call;
  const catalog = await synthesizeHistoryTopicCatalog({
    env: {},
    question: "Что обсуждали за последние 500 сообщений?",
    summaries,
    messageCount: 500,
    modelRunner: async (_env, input, options) => {
      call = { input, options };
      return JSON.stringify({ topics: Array.from({ length: 18 }, (_, i) => ({
        title: "Тема " + (i + 1),
        detail: "Подробный пересказ, контекст, позиции участников и результат обсуждения.",
        source_ids: ["11", "999"],
      })) });
    },
  });
  assert.equal(call.options.stage, "history_topic_catalog");
  assert.match(call.input.messages[0].content, /не длиннее 63 символов/);
  assert.equal(catalog.topics.length, 12);
  assert.deepEqual(catalog.topics[0].source_ids, ["11"]);
});

test("topic selection accepts only a clear single number", () => {
  assert.equal(parseHistoryTopicSelection("1"), 1);
  assert.equal(parseHistoryTopicSelection("тема 2"), 2);
  assert.equal(parseHistoryTopicSelection("15."), 15);
  assert.equal(parseHistoryTopicSelection("0"), null);
  assert.equal(parseHistoryTopicSelection("выбери тему 2"), null);
  assert.equal(parseHistoryTopicSelection("два"), null);
});

test("topic catalog and detailed answer use bounded, HTML-escaped text", () => {
  const catalog = normalizeHistoryTopicCatalog({
    topics: [{ title: "<Планы>", detail: "Контекст обсуждения & выбора.\n\nУчастники сравнили варианты.\n\nИтог: отложили решение.", source_ids: ["11"] }],
  }, new Set(["11"]));
  const listing = formatHistoryTopicCatalog(catalog, 500);
  const detail = formatHistoryTopicDetail(catalog, 1);
  assert.match(listing, /Темы последних 500 сообщений/);
  assert.match(listing, /1\. &lt;Планы&gt;/);
  assert.match(listing, /Ответь на это сообщение номером темы/);
  assert.match(detail, /&lt;Планы&gt;/);
  assert.match(detail, /Контекст обсуждения &amp; выбора\./);
  assert.ok(detail.includes("Участники сравнили варианты.\n\nИтог: отложили решение."));
  assert.equal(formatHistoryTopicDetail(catalog, 2), null);
  const escapedCatalog = normalizeHistoryTopicCatalog({
    topics: [{ title: "A", detail: "A & B.", source_ids: ["11"] }],
  }, new Set(["11"]));
  assert.match(formatHistoryTopicDetail(escapedCatalog, 1), /A &amp; B\./);
});
