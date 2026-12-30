import { createHash } from "node:crypto";
import * as path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Report } from "./protocol.ts";

/** A test, lint, type check or build that a child ran, as its tool result has it. */
export interface Check {
  /** The command in one line, for a result. */
  command: string;
  /** Tells its command and folder from others, also where the line above looks the same. */
  key: string;
  cwd: string;
  /** When it began. The children of a session run on one host, so their times compare. */
  at: number;
  /** Missing where the command did not end by itself. */
  code?: number;
  /** Why the exit code does not say how the check ended. Missing where it does. */
  doubt?: string;
  /** The line of the output that says how it ended, where the exit code leaves something open. */
  said?: string;
}

/** Something that changed files, or a command that can have. */
export interface Change {
  what: string;
  sure: boolean;
  /** When it was through. */
  at: number;
  /** The check that it leaves alone, since it lies ahead of it in the same command line. */
  ahead?: string;
}

const words = (text: string): Set<string> => new Set(text.split(" "));
/** Programs whose exit code is a verdict, whatever they are given. So are those whose name ends as `pytest`, `eslint` and `shellcheck` do. */
const RUNNERS = words("tox nox jest mocha ava cypress xcodebuild mypy pyright flake8 tsc vue-tsc rspec rubocop bats gotestsum pre-commit");
const CHECKER = /(?:test|unit|lint|check)$/i;
/** Programs whose next word says what they do. */
const TOOLS = words("cargo go npm pnpm yarn bun make gmake just mvn mvnw gradle gradlew dotnet deno ruff biome swift mix rake rails bazel nx turbo ng playwright composer zig sbt terraform cmake docker");
const FORMATTERS = words("prettier black isort gofmt rustfmt clang-format dprint");
const SCRIPTS = /^(?:bash|sh|zsh|node|tsx|ts-node|bun|deno|python[\d.]*|ruby|php|perl)$/;
/** A script, a target or a subcommand that is named for a check. */
const NAMED = /(?:^|[^a-z])(?:tests?|specs?|checks?|lint|typecheck|types|tsc|build|compile|verify|validate|vet|clippy|nextest)(?:$|[^a-z])/i;
/** Words that stand ahead of a command and leave its exit code alone. */
const AHEAD = words("env time nice nohup exec command builtin sudo timeout npx pnpx bunx uvx xvfb-run");
const AHEAD_BY_TWO = words("npm_exec pnpm_exec pnpm_dlx yarn_exec yarn_dlx uv_run poetry_run pipenv_run pdm_run hatch_run rye_run coverage_run bundle_exec");
/** Options of these that have a value behind them, and those that stand alone. With another one it is open what runs. */
const AHEAD_WITH = /^-[uUgksCp]$/;
const AHEAD_ALONE = /^(?:--?|-[ynqEHiBm\d]|-n\d+|--(?:yes|quiet|silent|foreground|preserve-status|no-install|login))$/;
/** With one of these a check looks at nothing. */
const LOOKS = /^(?:--version|--help|-h|--list|--list-?tests|--listFilesOnly|-list|--collect-only|--co|--dry-run|--just-print|--recon|--show-only\S*|--no-run|--print-config|--show-?config|--setup-plan|--setup-only|--fixtures|--markers)$/i;
/** With one of these the exit code does not say how a check ended. */
const HIDES = /^-(?:DskipTests|Dmaven\.test\.skip)|^--(?:exit-zero|ignore-errors|if-present|pass-?with-?no-?tests|allow-no-tests|warn-only|soft-fail|touch|question|watch\w*)$/i;
const HIDES_BY_NAME = /^(?:\w*ADDOPTS|\w*MAKEFLAGS|GOFLAGS|SKIP)=/;
/** Options of `make` that run nothing or leave out errors. */
const MAKE_HIDES = /^-[a-zA-Z]*[nitq]/;
/** Words of the shell that end a line ahead of its last command, or that change what the words behind them mean. */
const TURNS = words("exit return break continue eval trap alias unalias enable coproc [[");
const REWRITES = /^(?:--fix\w*|--write|--unsafe-fixes)$/;
const ONLY_TELLS = /^(?:--?check\w*|--list-different|--diff|--dry-run|-c|-l|-d)$/;
/** Commands that change no file of the work. */
const READS = words("cat head tail less grep egrep fgrep rg ag find fd ls tree stat file wc sort uniq cut tr awk sed jq yq diff cmp comm column nl tac strings od xxd md5sum sha1sum sha256sum du df ps pgrep free uptime date env printenv which type command whoami id hostname uname pwd cd pushd popd echo printf true false : test [ [[ sleep wait export set unset source . ulimit umask kill pkill lsof ss basename dirname realpath readlink seq man");
const GIT_READS = words("status diff log show show-ref blame branch rev-parse rev-list ls-files ls-tree grep describe remote config reflog shortlog cat-file merge-base fetch add commit push tag");
const WRITES_WITH: Record<string, RegExp> = { sed: /^(?:-\w*i|--in-place)/, find: /^-(?:delete|exec\w*|ok\w*|fprint\w*)$/, awk: /^-i$/, yq: /^(?:-\w*i|--inplace)/, sort: /^(?:-o|--output)/ };
/** Files that no check reads. */
const SCRATCH = /^(?:\/tmp\/|\/var\/tmp\/|\$\{?TMPDIR\b|\/dev\/)|\.log$/;
const NOWHERE = /^(?:&?\d|&-|\/dev\/(?:null|stdout|stderr))$/;
/** Options ahead of a subcommand that have a value behind them. */
const WITH_VALUE = /^(?:--(?:prefix|dir|cwd|directory|manifest-path|workspace|filter|package|project|file|config|target-dir|loglevel|userconfig|color)|-[CFwpfP])$/;
/** Those that stand alone. Behind another one the next word can be its value or the subcommand. */
const ALONE = /^(?:--|-[srqvkBdihw]+|-j\d*|--(?:silent|quiet|verbose|offline|locked|frozen|recursive|workspaces|workspace-root|if-present|daemon|stacktrace|info|build|no-\S+)|--\S+=\S*|-[DP]\S+)$/;
/** Programs that take several tasks. */
const TASKS = words("make gmake just rake gradle gradlew mvn mvnw");
/** With one of these a shell, or another interpreter, runs no script that is named on the line. */
const SHELL_ONLY = /^-\w*[cn]/;
const INLINE = /^(?:-[ceplE]|-[pn]e|--eval|--print|--check)$/;
/** Words of the shell ahead of a command in a compound one, and those behind which no command stands. */
const KEYWORDS = words("if then else elif fi while until do done esac { } !");
const HEADS = words("for case select function");
/** Tools of other packages that are named for a change of files. */
const CHANGING = /(?:^|[^a-z])(?:write|edit|replace|rename|patch|apply|move|delete)(?:$|[^a-z])/i;

interface Part {
  words: string[];
  /** The files that its output goes into. */
  into: string[];
}

/** Splits a command line into its commands. `plain` is true where only `&&` joins them, so the exit code 0 says that each of them ended with 0. */
function split(text: string): { parts: Part[]; plain: boolean } {
  const parts: Part[] = [{ words: [], into: [] }];
  let plain = true;
  let word: string | undefined;
  /** What the next word is, where it is no word of the command: a file that is read or written, or the end of a here-document. */
  let target: "in" | "out" | "end" | "end behind tabs" | undefined;
  /** What stands between the last command and the next one. */
  let between = "";
  /** The here-documents whose content begins with the next line. */
  let documents: Array<{ end: string; tabs: boolean; quoted: boolean }> = [];
  /** Whether a sign of the word is quoted. */
  let quoted = false;
  const last = (): Part => parts.at(-1)!;
  const endWord = (): void => {
    if (word === undefined) return;
    if (between && between !== "&&") plain = false;
    between = "";
    if (target === "end" || target === "end behind tabs") documents.push({ end: word, tabs: target !== "end", quoted });
    else if (target === "out" && !NOWHERE.test(word)) last().into.push(word);
    else if (target === undefined) {
      const first = last().words.length === 0;
      if (first && (KEYWORDS.has(word) || HEADS.has(word))) plain = false;
      if (first && HEADS.has(word)) last().words.push(":");
      else if (!first || !KEYWORDS.has(word)) last().words.push(word);
    }
    [word, target, quoted] = [undefined, undefined, false];
  };
  const endCommand = (sign: string): void => {
    endWord();
    if (sign !== "&&" && sign !== ";" && sign !== "\n") plain = false;
    if (last().words.length + last().into.length === 0) return;
    parts.push({ words: [], into: [] });
    between = sign;
  };
  /** The start of the line behind the here-documents whose content begins at `from`. What they hold is data. */
  const behindDocuments = (from: number): number => {
    for (const { end, tabs, quoted: data } of documents) {
      for (let line: string | undefined; line !== end && from < text.length; ) {
        const to = text.indexOf("\n", from);
        line = text.slice(from, to === -1 ? undefined : to).replace(tabs ? /^\t+/ : "", "");
        // Without quotes around the end, such a line goes on in the next one.
        if (!data && line.endsWith("\\")) plain = false;
        from = to === -1 ? text.length : to + 1;
      }
    }
    documents = [];
    return from;
  };
  for (let i = 0; i < text.length; i += 1) {
    const sign = text[i]!;
    const two = text.slice(i, i + 2);
    // Quotes with a dollar ahead, and blanks that part no words in a shell, are read in another way there.
    if (two === "$'" || two === '$"' || /[^\S \t\n]/.test(sign)) plain = false;
    if (sign === "'" || sign === '"') {
      let to = i + 1;
      while (to < text.length && text[to] !== sign) to += sign === '"' && text[to] === "\\" ? 2 : 1;
      const inside = text.slice(i + 1, to);
      if (sign === '"' && /\$\(|`/.test(inside)) plain = false;
      word = (word ?? "") + inside;
      quoted = true;
      i = to;
    } else if (sign === "\\") {
      if (text[i + 1] !== "\n") [word, quoted] = [(word ?? "") + (text[i + 1] ?? ""), true];
      i += 1;
    } else if (two === "&>" || sign === ">" || sign === "<") {
      const [operator = sign] = /^(?:&>>?|>>?\|?|<<<|<<-?|<>|<)/.exec(text.slice(i, i + 3)) ?? [];
      // A number right ahead of the sign names a stream.
      if (word !== undefined && /^\d+$/.test(word)) word = undefined;
      endWord();
      target = operator === "<<" ? "end" : operator === "<<-" ? "end behind tabs" : operator.startsWith("<") ? "in" : "out";
      i += operator.length - 1;
      if (text[i + 1] === "&") [word, i] = ["&", i + 1];
    } else if (two === "&&" || two === "||" || two === "|&" || two === ";;") {
      endCommand(two);
      i += 1;
    } else if (";|&\n()".includes(sign)) {
      endCommand(sign);
      if (sign === "\n" && documents.length) i = behindDocuments(i + 1) - 1;
    } else if (sign === " " || sign === "\t") endWord();
    else if (sign === "#" && word === undefined) i = (text.indexOf("\n", i) + 1 || text.length + 1) - 2;
    else {
      if (sign === "`") plain = false;
      word = (word ?? "") + sign;
    }
  }
  endWord();
  return { parts: parts.filter((part) => part.words.length + part.into.length), plain };
}

/** The command without what stands ahead of it: assignments, and programs that run another one. Nothing where one of those only tells of itself. */
function bare(all: string[]): string[] {
  for (let i = 0; i < all.length; i += 1) {
    const word = all[i]!;
    if (AHEAD_BY_TWO.has(`${word}_${all[i + 1]}`)) i += 1;
    else if (i > 0 && /^(?:-|\d+(?:\.\d+)?[smhd]?$)/.test(word)) {
      if (LOOKS.test(word) || (all[i - 1] === "command" && /^-[vV]$/.test(word))) return [];
      if (AHEAD_WITH.test(word)) i += 1;
    } else if (!/^\w+=/.test(word) && !AHEAD.has(word)) return all.slice(i);
  }
  return [];
}

const nameOf = (word: string): string => word.slice(word.lastIndexOf("/") + 1).replace(/\.(?:exe|cmd)$/, "");
/** Whether it is open what such a word runs, or whether it runs anything. */
const isOpen = (all: string[]): boolean => {
  const own = bare(all);
  const ahead = own.length ? all.slice(0, all.length - own.length) : all;
  return own[0]?.includes("{") === true || ahead.some((word, i) => word.startsWith("-") && i > 0 && !AHEAD_ALONE.test(word) && !AHEAD_WITH.test(word));
};
const isShell = (program: string): boolean => /^(?:ba|z)?sh$/.test(program);
const isNamed = (word = ""): boolean => NAMED.test(word) || RUNNERS.has(word) || CHECKER.test(word);

/** Whether an interpreter runs a script that is named for a check, or one of its own runners. */
function runsCheck(program: string, rest: string[]): boolean {
  const module = /^python/.test(program) ? rest.indexOf("-m") : -1;
  if (module !== -1 && !rest.slice(0, module).some((word) => word.endsWith(".py") || word === "-c")) return /^(?!python)[\w.]+$/.test(rest[module + 1] ?? "") && isCheck(rest.slice(module + 1));
  const at = rest.findIndex((word) => !word.startsWith("-"));
  const options = at === -1 ? rest : rest.slice(0, at);
  if (options.some((word) => (isShell(program) ? SHELL_ONLY : INLINE).test(word))) return false;
  return (program === "node" && options.includes("--test")) || (at !== -1 && NAMED.test(nameOf(rest[rest[at] === "run" ? at + 1 : at] ?? "")));
}

function isCheck([first = "", ...rest]: string[]): boolean {
  const program = nameOf(first);
  if (program === "test" || rest.some((word) => LOOKS.test(word)) || rest.join() === "-V" || (program === "ctest" && rest.includes("-N")) || (program === "tsc" && rest.includes("-v"))) return false;
  if (RUNNERS.has(program) || CHECKER.test(program)) return true;
  if (FORMATTERS.has(program)) return rest.some((word) => ONLY_TELLS.test(word));
  if (!TOOLS.has(program)) return SCRIPTS.test(program) ? runsCheck(program, rest) : NAMED.test(program);
  const given = rest.filter((word, i) => !/^[-+]/.test(word) && !takesNext(program, rest[i - 1]));
  if (given[0] === "format" || given[0] === "fmt") return rest.some((word) => ONLY_TELLS.test(word));
  if (TASKS.has(program)) return given.some(isNamed) || (given.length === 0 && /^g?make$|^just$/.test(program));
  if (program === "npm" && /^t(?:st)?$/.test(given[0] ?? "")) return true;
  return rest[0] === "--build" || isNamed(given[/^run(?:-script)?$/.test(given[0] ?? "") ? 1 : 0]) || (SCRIPTS.test(program) && runsCheck(program, rest));
}

/** Whether an option ahead of the subcommand of a tool can have the next word as its value. */
const isAmbiguous = ([first = "", ...rest]: string[]): boolean => {
  const program = nameOf(first);
  const at = rest.findIndex((word, i) => !word.startsWith("-") && !takesNext(program, rest[i - 1]));
  return TOOLS.has(program) && at > 0 && rest[at - 1]!.startsWith("-") && !ALONE.test(rest[at - 1]!) && !takesNext(program, rest[at - 2]);
};

/** `-w` stands alone in pnpm, and in npm it has the name of a package behind it. */
const takesNext = (program: string, option = ""): boolean => WITH_VALUE.test(option) && !(option === "-w" && program !== "npm");

/** Whether a command can have changed a file. One that nobody knows here can. */
function canChange({ words: all, into }: Part): boolean {
  if (into.some((file) => !SCRATCH.test(file))) return true;
  const own = bare(all);
  const [first = "", ...rest] = own;
  const program = nameOf(first);
  if (isCheck(own)) return rest.some((word) => REWRITES.test(word));
  if (program === "" || rest.some((word) => LOOKS.test(word)) || rest.join() === "-V") return false;
  if (program === "git") return !GIT_READS.has(rest.find((word, i) => !word.startsWith("-") && !/^-[Cc]$/.test(rest[i - 1] ?? "")) ?? "status");
  return !READS.has(program) || rest.some((word) => WRITES_WITH[program]?.test(word));
}

/** What a command line is to a receipt: a check or none, whether its exit code is that of the check, and which of its commands can change files ahead of the check and behind its start. */
export function readCommand(line: string): { check: boolean; plain: boolean; before?: string | undefined; after?: string | undefined } {
  const { parts, plain } = split(line);
  const [only] = parts;
  const inWords = (part: Part | undefined): string | undefined => part && [...part.words, ...part.into.flatMap((file) => [">", file])].join(" ");
  // A shell inside the shell: what it is given is the command.
  if (only && parts.length === 1 && isShell(nameOf(only.words[0] ?? "")) && /^-[a-mo-z]*c$/.test(only.words[1] ?? "")) {
    const inner = readCommand(only.words[2] ?? "");
    const own = canChange({ words: [], into: only.into }) ? inWords(only) : undefined;
    // Words behind the command are its arguments, and those can say what runs.
    return { ...inner, plain: inner.plain && plain && only.words.length === 3, before: inner.before ?? own, after: inner.after ?? own };
  }
  const changing = (some: Part[]): string | undefined => inWords(some.findLast(canChange));
  const at = parts.findIndex((part) => isCheck(bare(part.words)));
  if (at === -1) return { check: false, plain, after: changing(parts) };
  const hides = parts.some(({ words: all }, i) => {
    const own = bare(all);
    const [first = "", ...rest] = own;
    if (TURNS.has(first) || (own.length > 0 && i < parts.length - 1 && all.slice(0, -own.length).includes("exec")) || (first === "set" && rest.some((word) => SHELL_ONLY.test(word) || word === "noexec"))) return true;
    if (isOpen(all) || (i === at && isAmbiguous(own))) return true;
    return all.some((word) => HIDES.test(word) || HIDES_BY_NAME.test(word)) || (/^g?make$/.test(nameOf(own[0] ?? "")) && own.some((word) => MAKE_HIDES.test(word)));
  });
  return { check: true, plain: plain && !hides, before: changing(parts.slice(0, at + 1)), after: changing(parts.slice(at + 1)) };
}

/** The value of a variable that is named for a secret has no place in a result. */
const SECRET = /\b(\w{0,40}(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD)\w{0,40})=("[^"]*"?|'[^']*'?|\S+)/gi;

/** A text in one line of at most `head` and `tail` signs and what stands between them. */
const short = (text: string, head: number, tail = 0): string => {
  const line = stripVTControlCharacters(text)
    .replace(/[\s\p{Cc}]+/gu, " ")
    .trim()
    .replace(SECRET, "$1=…");
  return line.length > head + tail ? `${line.slice(0, head)}…${tail ? line.slice(-tail) : ""}` : line;
};

/** A line in which a test run, a linter or a compiler sums up. */
const VERDICT = /\b\d+ (?:pass|fail|error|problem|warning)|\b(?:pass|fail|error)\w*:? +\d|\btest result:|^(?:FAIL|PASS|OK)\b|no issues found/i;
/** What such a line says of a failure. The second is that of lines that known runners and compilers write, so it counts anywhere in the output. */
const FAILED = /\b[1-9]\d* (?:tests? |specs? |suites? )?(?:fail(?:ed|ures?|ing)?|errors?)\b|\b(?:fail(?:ed|ures?|ing)?|errors?):? +[1-9]/i;
const FAILED_FOR_SURE = /^\W*(?:Tests?|Test Suites|Test Files|Suites|Snapshots):? .*\b[1-9]\d* failed|^(?:--- )?FAIL\b|^\S+\(\d+,\d+\): error TS\d+|\btest result: FAILED|^=+ .*\b[1-9]\d* failed|^FAILED \(|\b[1-9]\d* tests failed out of \d|^\W*fail [1-9]\d*$|^make(?:\[\d+\])?: .*\bError \d/;
const NO_TEST = /\bno tests? (?:ran|run|found|were|to run)|\bno test (?:files|suites)|\b0 tests?\b(?! fail)|\btests?:? 0\b|\bcollected 0 items|\b0 pass(?:ed|ing)\b|\bpass 0\b|\b[1-9]\d* (?:tests? )?skipped\b/i;
const TEST = /\b[1-9]\d* (?:tests? |examples? )?pass|\bpass\w*:? +[1-9]/i;

/** What an output says of how a check ended: the line that sums up, and what speaks against an exit code 0. */
function readOutput(output: string): { said?: string; against?: string } {
  const lines = stripVTControlCharacters(output).split("\n").filter((line) => line.trim());
  const last = lines.findLast((one) => VERDICT.test(one));
  const failure = last !== undefined && FAILED.test(last) ? last : lines.findLast((one) => FAILED_FOR_SURE.test(one));
  const said = failure ?? last ?? lines.at(-1);
  // Go says of each package that it is well, also of one in which no test ran.
  const packages = lines.filter((one) => /^ok\s/.test(one) && !one.includes("[no test")).length - lines.filter((one) => /^testing: warning: no tests to run/.test(one)).length;
  const none = lines.some((one) => NO_TEST.test(one)) && packages <= 0 && !lines.some((one) => TEST.test(one));
  const against = failure !== undefined ? "its output speaks of a failure" : none ? "its output speaks of no test that ran" : undefined;
  return { ...(said === undefined ? {} : { said: short(said, 120) }), ...(against === undefined ? {} : { against }) };
}

/** In a child: tells the parent of each check and of what can have changed files, each with its time. The parent puts them in order, those of the child's own children among them. */
export function keepReceipts(pi: ExtensionAPI, tell: (report: Report) => void): void {
  const now = (): number => performance.timeOrigin + performance.now();
  /** The calls at work. Handlers behind this one can change what stands in `input`. */
  const calls = new Map<string, { at: number; input: object }>();
  const changed = (what: string, sure: boolean, ahead?: string): void => tell({ type: "change", change: { what: short(what, 80), sure, at: now(), ...(ahead === undefined ? {} : { ahead }) } });
  pi.on("tool_call", ({ toolCallId, input }) => void calls.set(toolCallId, { at: now(), input }));
  // Behind every handler of the result, so a receipt says no more than the child was told. Without a duration the call did not run.
  pi.on("tool_execution_end", ({ toolName, toolCallId, result, isError, durationMs }, { cwd }) => {
    const call = calls.get(toolCallId);
    calls.delete(toolCallId);
    if (!call || durationMs === undefined) return;
    const { command, path: file } = call.input as { command?: unknown; path?: unknown };
    if ((toolName === "write" || toolName === "edit") && !isError) return changed(String(file), true);
    // A write that failed can have reached the file. An edit that failed found nothing to change.
    if (toolName !== "bash" || typeof command !== "string") return toolName === "write" || (CHANGING.test(toolName) && !isError) ? changed(toolName === "write" ? String(file) : toolName, false) : undefined;
    const { check, plain, before, after } = readCommand(command);
    const key = createHash("sha256").update(`${cwd}\n${command}`).digest("hex").slice(0, 16);
    if (before) changed(before, false, key);
    if (check) {
      const { exit_code: code, output } = ((result as { structuredContent?: unknown }).structuredContent ?? {}) as { exit_code?: number; output?: string };
      const text = ((result as { content?: Array<{ text?: string }> }).content ?? []).map((part) => part.text ?? "").join("\n");
      // The text for the model is what other handlers have left of the output.
      const { said, against } = readOutput(output !== undefined && text.includes(output.slice(-200).trim()) ? output : text);
      const doubt = code === undefined ? "it has no exit code" : !plain ? `the exit code ${code} need not be that of the check` : code !== 0 ? undefined : isError ? "its result is an error although the exit code is 0" : against;
      const open = doubt !== undefined || code !== 0;
      tell({ type: "check", check: { command: short(command, 110, 47), key, cwd, at: call.at, ...(code === undefined ? {} : { code }), ...(doubt === undefined ? {} : { doubt }), ...(open && said ? { said } : {}) } });
    }
    if (after) changed(after, false);
  });
}

/** The checks that a parent keeps for one pass, and those that a result names. */
const KEPT = 40;
const NAMED_IN_RESULT = 8;

/** Words with which an answer speaks of a check. */
const CLAIM = /\b(?:(?:py|vi|unit)?tests?|tested|\w*lint\w*|type-?check\w*|checks?|checked|builds?|built|compil\w+|verif\w+|ci|suites?|jest|mypy|pyright|tsc|clippy)\b/i;

const passed = ({ code, doubt }: Check): boolean => code === 0 && doubt === undefined;

/** What the tool results of one pass say of its checks, also of those that the child's own children ran. */
export class Receipts {
  private checks: Check[] = [];
  /** The checks that no longer have a place in the list, by key. A result counts them. */
  private readonly beyond = new Map<string, Check>();
  /** The last three changes of files, and the last commands that can have been one. A check that none of these came after is up to date. */
  private changes: Change[] = [];
  private perhaps: Change[] = [];

  add(report: Report): void {
    if (report.type === "change") {
      const { change } = report;
      const last = [...(change.sure ? this.changes : this.perhaps), change].sort((a, b) => a.at - b.at);
      const latest = last.filter((one, i) => !last.slice(i + 1).some((later) => later.what === one.what && later.ahead === one.ahead)).slice(-3);
      if (change.sure) this.changes = latest;
      else this.perhaps = latest;
    } else if (report.type === "check") {
      const { check } = report;
      // The last run of a command stands for all of its runs.
      const same = this.checks.findIndex(({ key }) => key === check.key);
      if (same !== -1 && this.checks[same]!.at > check.at) return;
      if (same !== -1) this.checks.splice(same, 1);
      if ((this.beyond.get(check.key)?.at ?? 0) > check.at) return;
      this.beyond.delete(check.key);
      this.checks.push(check);
      this.checks.sort((a, b) => a.at - b.at);
      if (this.checks.length <= KEPT) return;
      const spare = [this.checks.findIndex((one) => this.after(one).length), this.checks.findIndex(passed), 0].find((at) => at !== -1)!;
      for (const { said: _, ...one } of this.checks.splice(spare, 1)) this.beyond.set(one.key, { ...one, command: "" });
    }
  }

  /** The changes of files that were through after a check began. The check can have read those files ahead of them. */
  private after({ at }: Check): string[] {
    return this.changes.filter((change) => change.at > at).map(({ what }) => what);
  }

  /**
   * What a result says of the checks. Only an exit code 0 that nothing speaks against counts as passed, and only until a file changes. Where there are many,
   * those on the files as they are come first, the ones that did not pass ahead of the others. Without a check there is something to say only where the
   * child changed a file or its `answer` speaks of one. A check in another folder than `cwd` names it.
   */
  text(cwd: string, answer: string): string | undefined {
    const wrote = this.changes.length > 0;
    if (this.checks.length === 0) return wrote || CLAIM.test(answer) ? `${wrote ? "It changed files, and no" : "No"} test, lint, type check or build shows in its tool results.` : undefined;
    const old = (check: Check): boolean => this.after(check).length > 0;
    const now = this.checks.filter((check) => !old(check));
    const kept = new Set([...this.checks.filter(old), ...now.filter(passed), ...now.filter((check) => !passed(check))].slice(-NAMED_IN_RESULT));
    const lines = this.checks.filter((check) => kept.has(check)).map((check) => {
      const { command, code, doubt, said } = check;
      const how = doubt !== undefined ? `not proven, since ${doubt}` : code === 0 ? "passed" : `failed with exit code ${code}`;
      const after = this.after(check);
      const perhaps = this.perhaps.findLast((change) => change.at > check.at && change.ahead !== check.key);
      const age = after.length ? `. Out of date: ${after.join(", ")} changed after it` : perhaps ? `. Perhaps out of date: ${perhaps.what} came after it` : "";
      return `- ${command}${check.cwd === cwd ? "" : ` (in ${path.relative(cwd, check.cwd) || check.cwd})`}: ${how}${said ? `. Its output says: ${said}` : ""}${age}`;
    });
    const rest = [...this.beyond.values(), ...this.checks.filter((check) => !kept.has(check))];
    const open = rest.filter((check) => old(check) || !passed(check)).length;
    if (rest.length) lines.push(`- and ${rest.length} more${open ? `, of which ${open} did not pass or are out of date` : ""}`);
    return ["Checks that it ran, by its tool results:", ...lines].join("\n");
  }
}
