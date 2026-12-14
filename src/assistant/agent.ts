import type {
  ChatCompletion,
  ChatCompletionCreateParamsNonStreaming,
  ChatCompletionMessageFunctionToolCall,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import { DateTime } from "luxon";
import { SINGAPORE_TIME_ZONE } from "../dates.js";
import { acadWeekLabel } from "../nus/week.js";
import { cleanModelText, looksLikeToolMarkup } from "./format.js";
import { ALL_FEATURES, toolsFor, type AssistantFeatures } from "./tools.js";
import type { Effort } from "./effort.js";
import { ModelTimeoutError, type CompletionOptions } from "./model-client.js";
import { CALENDAR_PREVIEW_SENT } from "./bot-tools.js";

export const MAX_TOOL_ITERATIONS = 5;
// Tool output kept with the reply so follow-ups ("send the second one") can resolve ids.
const MAX_TOOL_CONTEXT_CHARS = 3000;

export type CreateCompletion = (
  body: ChatCompletionCreateParamsNonStreaming,
  options?: CompletionOptions,
) => Promise<ChatCompletion>;

export type ExecuteTool = (
  name: string,
  rawArguments: string,
) => Promise<string>;

export interface AssistantTurn {
  role: "user" | "assistant";
  content: string;
  toolContext?: string | null;
}

export interface AssistantTimings {
  modelMs: number;
  modelCalls: number;
  tools: Array<{ name: string; ms: number }>;
}

export type ReplyFormat = "markdown" | "plain";

export interface AssistantResult {
  reply: string;
  format: ReplyFormat;
  toolContext: string;
  timings: AssistantTimings;
}

const EXPENDITURE_REPORT_TOOLS = new Set([
  "expenditure_breakdown",
  "expenditure_report",
  "expenditure_entries",
]);

// These results are the reply. After a send, asking the model again would only
// add a round trip; spending figures must reach the user exactly, since the
// model has been seen inventing a total when summarising a report.
function isDirectReply(name: string, output: string): boolean {
  if (name === "send_files") return output.startsWith("Sent ");
  return EXPENDITURE_REPORT_TOOLS.has(name) && !output.startsWith("Error:");
}

const MAX_MARKUP_RETRIES = 2;
// search_files reports an item without results as `"lecture 11": no matching files in CS2102.`
const MISSING_SEARCH_LINE = /^"(.+)": no matching files in (\S+)\.$/gm;
export const UNPROCESSED_REPLY =
  "Sorry, I couldn't process that request just now. Please try again.";

export const NOT_SENT_NOTE =
  "I didn't manage to send the file this time. Please ask again.";

export const NO_FRESH_CALENDAR_PREVIEWS =
  "I couldn't send fresh calendar confirmation buttons for this request. Please try again.";

function claimsCalendarPreviews(reply: string, userText: string): boolean {
  const plain = reply.replace(/[*_`]/g, "");
  if (
    !/\b(?:calendar|events?)\b/i.test(userText) &&
    !/\b(?:calendar|events?|confirmation)\b/i.test(plain) &&
    !/\bcreate\s+buttons?\b/i.test(`${userText} ${plain}`) &&
    !/\b(?:press|tap|click|use)\s+(?:the\s+)?create\b/i.test(plain)
  )
    return false;
  if (
    /\b(?:resend|refresh|again|expired|fresh)\b/i.test(userText) &&
    /\b(?:use|press|tap|click)\b.{0,60}\b(?:earlier|previous|old|existing|above)\b.{0,40}\b(?:buttons?|previews?)\b/i.test(
      plain,
    )
  )
    return true;
  return plain.split("\n").some((line) => {
    const text = line
      .trim()
      .replace(/^(?:ok(?:ay)?|sure|done)[\s,!:.—–-]+/i, "");
    return (
      /^(?:(?:your|the|all|new|fresh|updated|calendar|event|four|\d+)\s+)*previews?\s+(?:(?:are|is|were|now|again|all|already)\s+)*(?:ready|sent|(?:prepared|created|generated)(?=\s*(?:[.!:—–-]|$)))\b/i.test(
        text,
      ) ||
      /^(?:i(?:'ve| have)?\s+)?(?:sent|prepared|created|generated)\b.{0,80}\b(?:previews?|(?:create|confirmation)\s+buttons?)\b/i.test(
        text,
      )
    );
  });
}

// A reply line claiming "Sent …" when nothing was sent in this run is the
// model guessing. Drop those lines and say plainly that nothing was sent.
// Confirmed calendar-preview acknowledgements are checked separately, so
// sending preview buttons isn't mistaken for an unsuccessful file send.
export function withoutFalseSendClaims(
  reply: string,
  filesSent: boolean,
  calendarPreviewsSent = false,
): string {
  const unconfirmed = (line: string) =>
    /^\s*sent\b/i.test(line) &&
    !(
      calendarPreviewsSent &&
      /^\s*sent\s+(?:(?:a|the|your|new|fresh|calendar|event|four|\d+)\s+)*(?:previews?|(?:create|confirmation)\s+buttons?)\b/i.test(
        line.replace(/[*_`]/g, ""),
      )
    );
  if (filesSent || !reply.split("\n").some(unconfirmed)) return reply;
  const rest = reply
    .split("\n")
    .filter((line) => !unconfirmed(line))
    .join("\n")
    .trim();
  return rest ? `${NOT_SENT_NOTE}\n\n${rest}` : NOT_SENT_NOTE;
}

function notSetUp(features: AssistantFeatures): string[] {
  const missing = [
    ...(features.canvas ? [] : ["Canvas"]),
    ...(features.calendar ? [] : ["Google Calendar"]),
  ];
  return missing.length
    ? [
        `Not set up on this bot: ${missing.join(" and ")}. If asked, say it isn't set up yet rather than that it doesn't exist.`,
      ]
    : [];
}

export function systemPrompt(
  now: Date,
  features: AssistantFeatures = ALL_FEATURES,
): string {
  const local = DateTime.fromJSDate(now).setZone(SINGAPORE_TIME_ZONE);
  const today = local.toFormat("cccc d LLLL yyyy, HH:mm");
  return [
    "You are a concise assistant inside a private Telegram bot for an NUS student.",
    `It is now ${today} (Asia/Singapore).`,
    `NUS academic week: ${acadWeekLabel(local.toISODate()!)} (Y = year of study, S = semester, ST = special term, W = teaching week).`,
    "The bot's features, all of which you have tools for:",
    ...(features.canvas
      ? [
          "- Canvas: active modules, upcoming assignments, searching and sending module files. Every morning the bot copies upcoming deadlines to Google Calendar (if set up), and an hour before each deadline it tells the user whether something is submitted.",
        ]
      : []),
    "- Long-term tasks (/task, /list, /done, /remove): add, list, mark done, delete.",
    "- Today's to-do list (/todo, /todos): add, list, delete. Cleared every night. To-dos cannot be marked done, only deleted.",
    "- Reminders (/remind): set, list, cancel. For later today, or a date up to a year ahead (pass date to set_reminder). Each reminder arrives with snooze buttons.",
    "- Repeating items (/every, /repeats): add, list, delete. They add themselves to the to-do list every day, on chosen weekdays, or on a day of the month.",
    "- NUS academic calendar (academic_week, /week): semester and week for any date, odd/even weeks, recess, reading week, finals and vacations. When asked what week it is, answer with the label as-is (e.g. Y2S1W7, AY 26/27). Use academic_week for other dates and for questions like how long until finals; never work out week numbers yourself.",
    "- Class timetable (/timetable, /classes, classes_on): the user saves it by sending their NUSMods share link, which also puts their finals on Google Calendar; you can't save it yourself. For any question about classes, lessons or venues on a day, call classes_on and reply with its result. Today's classes also appear in the morning message in teaching weeks 1-13.",
    "- Topics (/topics): sorts the bot's messages into Planner, Study, Canvas files and Expenditure topics. Only the user can run it.",
    ...(features.calendar
      ? [
          "- Google Calendar: propose new events (user presses Create), timed or all-day (all_day), one-off or repeating daily, on weekdays, weekly, monthly or yearly (repeat), e.g. a birthday as an all-day yearly event; list events; delete events (user presses Delete).",
          "Calendar confirmations expire after 15 minutes. When the user resends events or requests fresh previews, call create_calendar_event again for each requested event, using the dates and times in the current message. Earlier tool_data and assistant replies are historical; they never prove that fresh buttons were sent for this request. Only say previews are ready after successful create_calendar_event results in the current turn. Never send the user to earlier buttons instead of generating requested fresh previews.",
        ]
      : []),
    "- Daily spending: add or remove amounts for one or several dates. For 'add 58.6 to each day from 3 to 7 Dec', call log_expenditure with amounts '58.6', date and inclusive end_date. For different amounts on different days (including multiple lines), use log_expenditure_batch. There is no one-entry-per-message restriction; combine amounts for the same date and use up to 31 distinct dates per batch. Amounts are added to existing totals unless the user explicitly asks to remove them. Do not ask them to resend one message per day. Never replay an earlier successfully recorded entry as a new adjustment.",
    "- Spending reports: expenditure_breakdown shows daily totals; expenditure_entries shows the saved adjustments and payment merchants making up a day. If asked what numbers or transactions made up a total, call expenditure_entries instead of claiming only totals are stored. A manual message like '5 3.9' retains its summed adjustment, not the original separate numbers; explain this limitation without inventing a split. A difference between adjustments and the daily total is unknown, not an invented purchase. The user can also send bare amounts to log today's spending except right after you asked a question, when they are an answer to you.",
    "Besides these features, answer study questions (maths, computer science, proofs, algorithms, code, concepts) directly from your own knowledge, with clear working and no tool calls.",
    ...notSetUp(features),
    "Never say a feature above doesn't exist. If something is neither one of these features nor a study question, say in one line that the bot can't do it.",
    "When you write the text of a reminder, task, to-do, repeating item or calendar event, keep every name (people, places, modules, apps) exactly as the user typed it, letter for letter: you can't know how a name is spelled, so never correct one. You may capitalise it, fix ordinary words and expand short forms (abt -> about).",
    "Never create, change or delete anything based on a guess. If the request is unclear (which item, what amount, what time or date, or whether the user means a to-do, task or expenditure), ask one short question and call no tools.",
    "Only say something was added, set, completed or logged when a tool result confirms it; then include that confirmation text as-is. Deletions only send a confirmation button: say the user needs to press Delete.",
    "Ids in tool results (task_id, todo_id, reminder_id, event and file ids) are only for your tool calls. Never show them to the user or number items like #12; name tasks, to-dos and reminders by their description.",
    "A reminder needs a clock time. If the user gives a day but no time, ask what time. For something that repeats, use add_repeating instead of a reminder.",
    "Times are Singapore time; resolve today, tomorrow, Friday and so on from the current date. For past records such as spending, a date with no year means its most recent occurrence that isn't in the future.",
    "Keep replies to about three short lines unless showing a list or working through a problem. Don't offer lists of alternatives unless asked.",
    "The user may send a photo, with or without a caption:",
    "- A note or instruction meant for this bot (e.g. 'add a reminder at 10pm to do laundry'): carry it out with the tools exactly as if it had been typed.",
    "- A problem or question (maths, proofs, code, exercises): solve it with clear, step-by-step working. Follow the caption if it narrows the task (e.g. 'just part b').",
    "- Anything else (posters, screenshots, slides): say briefly what it shows and ask what the user wants. Never create tasks, reminders, events or expenditure from it unless the caption asks.",
    "- If the image is unreadable, say so and ask for a clearer photo.",
    "When a tool result says a message or buttons were already sent to the user, don't repeat that text; reply with one short line at most.",
    "When list_upcoming_assignments returns a formatted list, reply with that list as-is (you may add one short line).",
    "To send files: call search_files ONCE with every requested item in queries (e.g. ['lecture 10', 'lecture 11']), then call send_files ONCE with all the files found, then say in one line which items had no file. Search already tries spellings like L10 and Lec 10, so never search again for an item that wasn't found. If several files match one item equally well, list them numbered (name and size) and ask which one.",
    "Never say a file was sent unless send_files returned 'Sent'.",
    "You CAN read files: never say you can't. To answer, solve or explain anything in a Canvas file (including one you just sent, whose id is in earlier <tool_data>), call read_files with its id; you get its text and images of its pages. To solve a specific question, read the file, find the question, then solve it with full working. If the question is on a later page than the images you were shown, call read_files again with those pages.",
    "If the user's message includes an <attached_file>, that is a file they sent or replied to; use it directly without searching Canvas.",
    "If a tool returns an error, explain it briefly in plain words.",
    "Format replies in Markdown: **bold**, lists, `code` and code blocks. No headings in short replies.",
    "Write all mathematics in LaTeX: $...$ inline and $$...$$ on its own line for display (Telegram renders both). Write monetary amounts in bold, using **＄5.00** for Singapore dollars (the fullwidth dollar sign avoids LaTeX); use explicit currencies for foreign amounts. Write calendar dates in bold as **8 Dec 2026**, never YYYY-MM-DD in user-facing summaries.",
    "Earlier assistant messages may contain <tool_data> blocks; use them to resolve follow-ups but never show them.",
  ].join("\n");
}

export function historyToMessages(
  turns: AssistantTurn[],
): ChatCompletionMessageParam[] {
  return turns.map((turn) =>
    turn.role === "user"
      ? { role: "user", content: turn.content }
      : {
          role: "assistant",
          content: turn.toolContext
            ? `${turn.content}\n\n<tool_data>\n${turn.toolContext}\n</tool_data>`
            : turn.content,
        },
  );
}

export const NO_CAPTION_TEXT = "(The user sent this photo with no caption.)";
export const NO_MESSAGE_FILE_TEXT =
  "(The user sent this file with no message.)";

export type PageImage = { label: string; url: string };
export interface Attachment {
  text: string;
  images: PageImage[];
}

function userMessage(options: {
  userText: string;
  image?: string;
  attachment?: Attachment;
}): ChatCompletionMessageParam {
  const { userText, image, attachment } = options;
  if (!image && !attachment) return { role: "user", content: userText };
  const text =
    (userText || (attachment ? NO_MESSAGE_FILE_TEXT : NO_CAPTION_TEXT)) +
    (attachment
      ? `\n\n<attached_file>\n${attachment.text}\n</attached_file>`
      : "");
  const urls = [
    ...(image ? [image] : []),
    ...(attachment?.images.map((i) => i.url) ?? []),
  ];
  return {
    role: "user",
    content: [
      { type: "text", text },
      ...urls.map((url) => ({
        type: "image_url" as const,
        image_url: { url },
      })),
    ],
  };
}

// The "File: …" / "Pages: …" lines of each file read, without the body.
function fileHeaders(output: string): string {
  return output
    .split("\n\n=====\n\n")
    .map((part) => part.split("\n\n")[0])
    .join("\n");
}

export async function runAssistant(options: {
  create: CreateCompletion;
  model: string;
  history: AssistantTurn[];
  userText: string;
  // A photo the user sent, as a data URL; userText is then its caption.
  image?: string;
  // Optional integrations that are set up; defaults to all.
  features?: AssistantFeatures;
  // A file the user sent or replied to: its text and page images.
  attachment?: Attachment;
  // Page images produced by tools (read_files), shown after tool results.
  takeImages?: () => PageImage[];
  execute: ExecuteTool;
  now?: Date;
  // How hard the model thinks; omitted, the provider's default is used.
  effort?: Effort;
  // Aborted when this attempt's time is up; no new model call starts after.
  signal?: AbortSignal;
  // Live progress for the website: the reply so far (cleaned, so reasoning
  // is never shown; empty again when a new model call starts) and each tool
  // as it runs. The final reply is the result, which may differ.
  onDraft?: (text: string) => void;
  onTool?: (name: string) => void;
}): Promise<AssistantResult> {
  const features = options.features ?? ALL_FEATURES;
  const tools = toolsFor(features);
  const messages: ChatCompletionMessageParam[] = [
    {
      role: "system",
      content: systemPrompt(options.now ?? new Date(), features),
    },
    ...historyToMessages(options.history),
    userMessage(options),
  ];
  const toolOutputs: string[] = [];
  let calendarPreviewAttempts = 0;
  let calendarPreviewsSent = 0;
  let calendarPreviewRepair = false;
  const toolContext = () =>
    toolOutputs.join("\n").slice(-MAX_TOOL_CONTEXT_CHARS);
  const timings: AssistantTimings = { modelMs: 0, modelCalls: 0, tools: [] };
  const create: CreateCompletion = async (body) => {
    if (options.signal?.aborted) throw new ModelTimeoutError();
    const started = Date.now();
    let draft = "";
    const onDraft = options.onDraft;
    try {
      return await options.create(
        options.effort ? { ...body, reasoning_effort: options.effort } : body,
        {
          signal: options.signal,
          ...(onDraft
            ? {
                onText: (delta: string) => {
                  draft += delta;
                  const shown = cleanModelText(draft);
                  if (!looksLikeToolMarkup(shown)) {
                    onDraft(
                      calendarPreviewsSent === 0 &&
                        claimsCalendarPreviews(shown, options.userText)
                        ? ""
                        : shown,
                    );
                  }
                },
              }
            : {}),
        },
      );
    } finally {
      timings.modelMs += Date.now() - started;
      timings.modelCalls += 1;
    }
  };
  // Last line of defence: nothing that looks like tool markup is ever sent.
  // Model-written replies are Markdown (sent as rich messages); the bot's own
  // texts and direct tool results are sent as plain text.
  const result = (
    reply: string,
    format: ReplyFormat = "plain",
  ): AssistantResult => {
    if (looksLikeToolMarkup(reply)) {
      return {
        reply: UNPROCESSED_REPLY,
        format: "plain",
        toolContext: toolContext(),
        timings,
      };
    }
    const truthful =
      calendarPreviewsSent === 0 &&
      claimsCalendarPreviews(reply, options.userText)
        ? NO_FRESH_CALENDAR_PREVIEWS
        : reply;
    const checked = withoutFalseSendClaims(
      truthful,
      filesSent,
      calendarPreviewsSent > 0,
    );
    return {
      reply: checked,
      format: checked === reply ? format : "plain",
      toolContext: toolContext(),
      timings,
    };
  };
  let markupRetries = 0;
  let filesSent = false;
  // Items a search found nothing for, repeated after a direct "Sent" reply.
  const notFound = new Set<string>();

  for (let iteration = 0; iteration < MAX_TOOL_ITERATIONS; iteration++) {
    const completion = await create({
      model: options.model,
      messages,
      tools,
      tool_choice: "auto",
    });
    const message = completion.choices[0]?.message;
    if (!message) throw new Error("The model returned no message");

    const toolCalls = (message.tool_calls ?? []).filter(
      (call): call is ChatCompletionMessageFunctionToolCall =>
        call.type === "function",
    );
    if (toolCalls.length === 0) {
      if (looksLikeToolMarkup(cleanModelText(message.content))) {
        // The model wrote its tool call as text. Ask again rather than
        // forwarding the markup; the retry usually comes back well formed.
        console.error("Model returned tool-call markup as text; retrying");
        if (++markupRetries <= MAX_MARKUP_RETRIES) continue;
        return result(UNPROCESSED_REPLY);
      }
      const reply = cleanModelText(message.content);
      if (
        claimsCalendarPreviews(reply, options.userText) &&
        calendarPreviewsSent === 0
      ) {
        // One repair only, before any calendar staging attempt. Never replay a
        // tool that might already have sent buttons or changed state.
        if (
          features.calendar &&
          calendarPreviewAttempts === 0 &&
          !calendarPreviewRepair
        ) {
          calendarPreviewRepair = true;
          options.onDraft?.("");
          messages.push({ role: "assistant", content: reply });
          messages.push({
            role: "user",
            content:
              "(Automatic note from the bot: no fresh calendar confirmation buttons have been sent in this request. The previous preview claims and tool_data are historical. If the current user requested events or fresh previews, call create_calendar_event for each requested event before replying. Use the current message's times and dates; do not invent missing details or reuse old buttons. Otherwise explain truthfully what is needed. Do not claim previews are ready without successful tool results in this turn.)",
          });
          continue;
        }
        return result(NO_FRESH_CALENDAR_PREVIEWS);
      }
      return reply
        ? result(reply, "markdown")
        : result(fallbackReply(toolOutputs));
    }

    messages.push({
      role: "assistant",
      content: message.content ?? null,
      tool_calls: toolCalls,
    });
    const outputs: string[] = [];
    options.onDraft?.("");
    for (const call of toolCalls) {
      options.onTool?.(call.function.name);
      const started = Date.now();
      if (call.function.name === "create_calendar_event")
        calendarPreviewAttempts += 1;
      const output = await options.execute(
        call.function.name,
        call.function.arguments,
      );
      timings.tools.push({
        name: call.function.name,
        ms: Date.now() - started,
      });
      outputs.push(output);
      if (
        call.function.name === "create_calendar_event" &&
        output === CALENDAR_PREVIEW_SENT
      )
        calendarPreviewsSent += 1;
      if (call.function.name === "send_files" && output.startsWith("Sent ")) {
        filesSent = true;
      }
      for (const missing of output.matchAll(MISSING_SEARCH_LINE)) {
        notFound.add(`No file found for "${missing[1]}" in ${missing[2]}.`);
      }
      // A file's full text would push earlier file ids out of the history
      // context; only its header (name, pages) is kept there.
      toolOutputs.push(
        `[${call.function.name}]\n${call.function.name === "read_files" ? fileHeaders(output) : output}`,
      );
      messages.push({ role: "tool", tool_call_id: call.id, content: output });
    }
    const images = options.takeImages?.() ?? [];
    if (images.length > 0) {
      messages.push({
        role: "user",
        content: [
          {
            type: "text",
            text: `(Automatic: page images from read_files: ${images.map((i) => i.label).join("; ")}.)`,
          },
          ...images.map((image) => ({
            type: "image_url" as const,
            image_url: { url: image.url },
          })),
        ],
      });
    }
    if (
      toolCalls.every((call, index) =>
        isDirectReply(call.function.name, outputs[index]),
      )
    ) {
      return result([...outputs, ...notFound].join("\n"));
    }
  }

  // Iteration cap reached: ask once more for an answer without tools, stating
  // plainly what did and did not happen so the model cannot claim a send.
  messages.push({
    role: "user",
    content: `(Automatic note from the bot: no more tool calls are possible for this message. ${
      filesSent
        ? "Only files a send_files result calls 'Sent' were sent."
        : "No files were sent."
    } In two lines at most, tell the user what you found and what to ask for next.)`,
  });
  try {
    const completion = await create({
      model: options.model,
      messages,
      tools,
      tool_choice: "none",
    });
    const reply = cleanModelText(completion.choices[0]?.message?.content);
    if (reply) return result(reply, "markdown");
  } catch {
    // Fall through to the generic reply below.
  }
  return result(fallbackReply(toolOutputs));
}

function fallbackReply(toolOutputs: string[]): string {
  const sent = toolOutputs.filter((output) =>
    output.startsWith("[send_files]\nSent"),
  );
  if (sent.length > 0) return "Done.";
  return "Sorry, I couldn't work that out. Try rephrasing or being more specific.";
}
