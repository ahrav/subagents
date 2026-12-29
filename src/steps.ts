import { type Theme, getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Markdown, stripTerminalSequences, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import type { Step, Transcript } from "./transcript.ts";

export type Paint = Pick<Theme, "fg" | "bold">;

/** An opened tool result shows this many lines; the session file holds the rest. */
const OPEN_LINES = 2_000;
const TAB = "    ";

export function age(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes < 10 && seconds % 60 ? `${minutes}m${String(seconds % 60).padStart(2, "0")}s` : `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

/** Makes foreign text safe to draw: no escape sequences, no control characters, tabs as spaces. */
export function clean(text: string): string {
  return stripTerminalSequences(text).replace(/\t/g, TAB).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f]/g, "");
}

export const oneLine = (text: string): string => clean(text.replace(/\s*\n\s*/g, " ⏎ ")).trim();

/** Puts `left` and `right` at the two ends of a row. The right part goes first when both do not fit. */
export function ends(left: string, right: string, width: number): string {
  const room = width - visibleWidth(right) - 2;
  if (right === "" || room < Math.min(12, visibleWidth(left))) return truncateToWidth(left, width, "…");
  const cut = truncateToWidth(left, room, "…");
  return cut + " ".repeat(width - visibleWidth(cut) - visibleWidth(right)) + right;
}

const isPlain = (line: string): boolean => /^[\x20-\x7e]*$/.test(line);

function wrap(text: string, width: number, limit = Infinity): string[] {
  const out: string[] = [];
  for (const line of text.split("\n")) {
    if (out.length > limit) break;
    if (line.length <= width && isPlain(line)) out.push(line);
    else out.push(...wrapTextWithAnsi(line, width));
  }
  return out;
}

/** The verb a tool shows, and the mark that stands for it. */
function label(step: Step): { mark: string; colour: "accent" | "success" | "error" } {
  if (step.tool?.result?.error) return { mark: "✗", colour: "error" };
  if (step.tool?.name === "edit" || step.tool?.name === "write") return { mark: "◆", colour: "success" };
  return { mark: "━", colour: "accent" };
}

function change(step: Step): string {
  const args = step.tool?.args ?? {};
  if (step.tool?.name === "write" && typeof args.content === "string") return `${args.content.split("\n").length} lines`;
  if (step.tool?.name === "edit" && Array.isArray(args.edits)) return args.edits.length === 1 ? "" : `${args.edits.length} places`;
  return "";
}

function toolRow(step: Step, width: number, paint: Paint, now: number): string {
  const { mark, colour } = label(step);
  const { tool } = step;
  const lost = tool?.lost === true;
  const running = !tool?.result && !lost;
  const took = (running ? now : step.to) - step.from;
  const facts = [change(step), tool?.result?.error ? "failed" : "", lost ? "cut short" : running ? `running ${age(took)}` : took >= 1000 ? age(took) : ""].filter(Boolean).join(" · ");
  const name = tool?.name === "bash" ? "$" : (tool?.name ?? "");
  const right = facts && paint.fg(tool?.result?.error ? "error" : running ? "accent" : "dim", facts);
  return ends(`${paint.fg(colour, running ? "◌" : lost ? "╌" : mark)} ${paint.fg("muted", name)} ${oneLine(step.text)}`, right, width);
}

function diffLines(diff: string, width: number, paint: Paint): string[] {
  return wrap(clean(diff), width, OPEN_LINES).map((line) => (line.startsWith("+") ? paint.fg("toolDiffAdded", line) : line.startsWith("-") ? paint.fg("toolDiffRemoved", line) : paint.fg("toolDiffContext", line)));
}

function toolBody(step: Step, transcript: Pick<Transcript, "output">, width: number, paint: Paint): string[] {
  const inner = width - 2;
  const { tool } = step;
  const out: string[] = [];
  const command = tool?.name === "bash" ? clean(step.text) : "";
  if (command.includes("\n") || visibleWidth(command) > width - 20) out.push(...wrap(command, inner).map((l) => paint.fg("muted", l)), "");
  const output = transcript.output(step);
  if (output?.diff) out.push(...diffLines(output.diff, inner, paint));
  else if (tool?.name === "write" && typeof tool.args.content === "string") out.push(...wrap(clean(tool.args.content), inner, OPEN_LINES).map((l) => paint.fg("toolDiffAdded", l)));
  if (output && (!output.diff || tool?.result?.error)) {
    const lines = wrap(clean(output.text).trimEnd(), inner, OPEN_LINES);
    out.push(...lines.slice(0, OPEN_LINES).map((l) => paint.fg("toolOutput", l)));
    if (lines.length > OPEN_LINES) out.push(paint.fg("dim", `The rest is in the session file.`));
    if (output.text.trim() === "") out.push(paint.fg("dim", "It printed nothing."));
  } else if (!tool?.result) out.push(paint.fg("dim", tool?.lost ? "It was cut short, so there is no output." : "No output yet."));
  return out.map((l) => `${paint.fg("dim", "│")} ${l}`);
}

/** A message as pi draws it. */
export function markdown(text: string, width: number): string[] {
  try {
    return [...new Markdown(clean(text), 0, 0, getMarkdownTheme()).render(width)];
  } catch {
    // Outside pi no theme is set up; the text is then shown as it is.
    return wrap(clean(text), width);
  }
}

/** Draws one step in `width` columns. Closed steps other than messages take one row. */
export function stepLines(step: Step, open: boolean, width: number, paint: Paint, transcript: Pick<Transcript, "output">, now: number): string[] {
  switch (step.kind) {
    case "text":
      return ["", ...markdown(step.text, width), ""];
    case "tool":
      return [toolRow(step, width, paint, now), ...(open ? toolBody(step, transcript, width, paint) : [])];
    case "thinking": {
      const head = ends(`${paint.fg("dim", "·")} ${paint.fg("thinkingText", oneLine(step.text))}`, "", width);
      return open ? [paint.fg("dim", "· thought"), ...wrap(clean(step.text), width - 2).map((l) => `  ${paint.fg("thinkingText", l)}`)] : [head];
    }
    case "error":
      return wrap(`✗ ${clean(step.text)}`, width).map((l) => paint.fg("error", l));
    default: {
      const title = step.kind === "brief" ? "▶" : "■";
      const lines = wrap(clean(step.text).trim(), width - 2);
      const shown = open || lines.length <= 4 ? lines : lines.slice(0, 3);
      const more = lines.length - shown.length;
      return ["", ...shown.map((l, i) => `${i === 0 ? paint.fg("accent", title) : " "} ${paint.fg("userMessageText", l)}`), ...(more ? [`  ${paint.fg("dim", `${more} more lines`)}`] : []), ""];
    }
  }
}
