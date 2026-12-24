import { parseArgs } from "node:util";

type OptionSpec = { type: "string" | "boolean"; short?: string; multiple?: boolean };
type Arity = readonly [min: number, max: number];

interface CommandSpec {
  usage: readonly string[];
  options?: Readonly<Record<string, OptionSpec>>;
  /** Positional count after the command, for commands without subcommands. */
  args?: Arity;
  /** Subcommand name -> positional count after the subcommand. */
  subcommands?: Readonly<Record<string, Arity>>;
  /** Hand every argument after the command to another program unparsed. */
  passthrough?: boolean;
}

const UNBOUNDED = Number.POSITIVE_INFINITY;
const STR: OptionSpec = { type: "string" };
const BOOL: OptionSpec = { type: "boolean" };

/** Accepted by every command (task/profile stay global for compatibility with older scripts). */
const GLOBAL_OPTIONS: Readonly<Record<string, OptionSpec>> = {
  "state-dir": STR,
  headless: BOOL,
  timeout: STR,
  task: STR,
  profile: STR,
  help: { type: "boolean", short: "h" }
};

const NO_ARGS: Arity = [0, 0];
const ONE_ARG: Arity = [1, 1];
const page = (usage: string, args: Arity, options?: Record<string, OptionSpec>): CommandSpec => ({
  usage: [usage],
  args,
  ...(options ? { options } : {})
});

export const COMMANDS: Readonly<Record<string, CommandSpec>> = {
  app: {
    usage: [
      "gordian app start|restart [--headless] [--profile <id>]",
      "gordian app status|stop|focus"
    ],
    subcommands: { start: NO_ARGS, restart: NO_ARGS, status: NO_ARGS, stop: NO_ARGS, focus: NO_ARGS }
  },
  profile: {
    usage: [
      "gordian profile list | create <name> [--switch] | switch <id> | delete <id>",
      "gordian profile discover | sources",
      "gordian profile import --source <dir|name> [--to <id> | --new <name>] [--items cookies,extensions,passwords,bookmarks,history]",
      "gordian profile import --name <id> [--from chrome] [--source-dir <dir>] [--decrypt-cookies] [--safe-storage-password-env <VAR>]",
      "gordian profile logins <id> [--origin <origin>]"
    ],
    options: {
      switch: BOOL,
      name: STR,
      from: STR,
      "source-dir": STR,
      "safe-storage-password-env": STR,
      "decrypt-cookies": BOOL,
      source: STR,
      to: STR,
      new: STR,
      items: STR,
      origin: STR
    },
    subcommands: {
      list: NO_ARGS,
      create: [0, 1],
      switch: [0, 1],
      delete: ONE_ARG,
      discover: NO_ARGS,
      sources: NO_ARGS,
      import: NO_ARGS,
      logins: ONE_ARG
    }
  },
  task: {
    usage: [
      "gordian task list | new <name> [--profile <id>] [--isolated] [--activate]",
      "gordian task focus|takeover|resume|close <name>"
    ],
    options: { isolated: BOOL, activate: BOOL },
    subcommands: {
      list: NO_ARGS,
      new: [0, 1],
      focus: [0, 1],
      takeover: [0, 1],
      resume: [0, 1],
      close: [0, 1]
    }
  },
  tab: {
    usage: ["gordian tab list | new [url] [--activate] | switch <indexOrTabId> | close [indexOrTabId]"],
    options: { isolated: BOOL, activate: BOOL },
    subcommands: { list: NO_ARGS, new: [0, 1], switch: ONE_ARG, close: [0, 1] }
  },
  // Agent commands work in the background; --activate brings the tab group to the front.
  open: page("gordian open <url> [--task <name>] [--profile <id>] [--isolated] [--activate]", ONE_ARG, {
    isolated: BOOL,
    activate: BOOL,
    background: BOOL
  }),
  snapshot: page(
    "gordian snapshot [--interactive] [--scope viewport|full_page|subtree] [--root <@eN>]",
    NO_ARGS,
    { interactive: BOOL, scope: STR, root: STR }
  ),
  click: page("gordian click <refOrSelector>", ONE_ARG),
  hover: page("gordian hover <refOrSelector>", ONE_ARG),
  check: page("gordian check <refOrSelector>", ONE_ARG),
  uncheck: page("gordian uncheck <refOrSelector>", ONE_ARG),
  fill: page("gordian fill <refOrSelector> <text>", [2, 2]),
  type: page("gordian type <refOrSelector> <text>", [2, 2]),
  select: page("gordian select <refOrSelector> <valueOrLabel>", [2, 2]),
  upload: page("gordian upload <refOrSelector> <filePath>...", [2, UNBOUNDED]),
  press: page("gordian press <key> [refOrSelector]", [1, 2]),
  scroll: page("gordian scroll <dx> <dy> [refOrSelector]", [2, 3]),
  wait: page("gordian wait <msOrSelector>", ONE_ARG),
  back: page("gordian back", NO_ARGS),
  forward: page("gordian forward", NO_ARGS),
  reload: page("gordian reload", NO_ARGS),
  url: page("gordian url", NO_ARGS),
  title: page("gordian title", NO_ARGS),
  text: page("gordian text [refOrSelector]", [0, 1]),
  screenshot: page("gordian screenshot <outPath> [--full-page]", ONE_ARG, { "full-page": BOOL }),
  eval: page("gordian eval <expression>", ONE_ARG),
  dialog: {
    usage: ["gordian dialog accept [promptText] | dismiss"],
    subcommands: { accept: [0, 1], dismiss: NO_ARGS }
  },
  handoff: page("gordian handoff [--task <name>]", NO_ARGS),
  run: page("gordian run [-e <code> | <script.mjs> | -]", [0, 1], {
    eval: { type: "string", short: "e" }
  }),
  approvals: {
    usage: [
      "gordian approvals list [--space <name>] [--tab <id>] | history [--limit <n>]",
      "gordian approvals allow <id> [--text <promptText>] [--files <path>]... [--save-path <path>] [--device <id>] [--certificate <fingerprint>] [--username <name>]",
      "gordian approvals deny <id>",
      "gordian approvals wait [--kind <kind>] [--space <name>] [--tab <id>] [--timeout <ms>]"
    ],
    options: {
      space: STR,
      tab: STR,
      kind: STR,
      text: STR,
      files: { type: "string", multiple: true },
      "save-path": STR,
      device: STR,
      certificate: STR,
      username: STR,
      limit: STR
    },
    subcommands: { list: NO_ARGS, history: NO_ARGS, allow: ONE_ARG, deny: ONE_ARG, wait: NO_ARGS }
  },
  policy: {
    usage: ["gordian policy get | set <kind> <ask|allow|deny> [--for agent|human]"],
    options: { for: STR },
    subcommands: { get: NO_ARGS, set: [2, 2] }
  },
  downloads: {
    usage: ["gordian downloads list [--space <name>] [--tab <id>]"],
    options: { space: STR, tab: STR },
    subcommands: { list: NO_ARGS }
  },
  login: {
    usage: ["gordian login fill [--username <name>] [--task <name>]"],
    options: { username: STR },
    subcommands: { fill: NO_ARGS }
  },
  access: {
    usage: ["gordian access status | guide   (Full Disk Access needed to import from Chrome)"],
    subcommands: { status: NO_ARGS, guide: NO_ARGS }
  },
  background: {
    usage: ["gordian background on|off|status"],
    subcommands: { on: NO_ARGS, off: NO_ARGS, status: NO_ARGS }
  },
  mcp: { usage: ["gordian mcp [args...]   (stdio MCP server)"], passthrough: true },
  help: page("gordian help [command]", [0, 1])
};

const ALIASES: Readonly<Record<string, string>> = { daemon: "app" };

export class CliUsageError extends Error {
  constructor(
    message: string,
    readonly command?: string
  ) {
    super(message);
    this.name = "CliUsageError";
  }
}

export interface CliInvocation {
  /** Canonical command name (aliases resolved). */
  command: string;
  /** Positionals after the command, including the subcommand. */
  positionals: string[];
  values: Record<string, string | boolean | string[] | undefined>;
  /** Raw arguments after the command (passthrough commands only). */
  rest: string[];
  help: boolean;
}

// parseArgs reads "-200" as a short option; agents pass negative scroll offsets, so shield them.
const NEGATIVE_NUMBER = /^-\d+(\.\d+)?$/;
const NEGATIVE_SHIELD = "\u0000neg:";
const shield = (arg: string): string => (NEGATIVE_NUMBER.test(arg) ? NEGATIVE_SHIELD + arg : arg);
const unshield = (arg: string): string =>
  arg.startsWith(NEGATIVE_SHIELD) ? arg.slice(NEGATIVE_SHIELD.length) : arg;

function valueTakingOptions(): Set<string> {
  const names = new Set<string>();
  for (const spec of [GLOBAL_OPTIONS, ...Object.values(COMMANDS).map((c) => c.options ?? {})]) {
    for (const [name, opt] of Object.entries(spec)) {
      if (opt.type === "string") {
        names.add(`--${name}`);
        if (opt.short) names.add(`-${opt.short}`);
      }
    }
  }
  return names;
}

/** Index of the command token, skipping leading options and their values. */
function findCommandIndex(argv: readonly string[]): number {
  const takesValue = valueTakingOptions();
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i]!;
    if (token === "--") return i + 1 < argv.length ? i + 1 : -1;
    if (!token.startsWith("-")) return i;
    if (!token.includes("=") && takesValue.has(token)) i += 1;
  }
  return -1;
}

export function parseCliInvocation(argv: readonly string[]): CliInvocation {
  const shielded = argv.map(shield);
  const commandIndex = findCommandIndex(shielded);
  if (commandIndex === -1) {
    return { command: "help", positionals: [], values: {}, rest: [], help: true };
  }
  const typed = shielded[commandIndex]!;
  const command = ALIASES[typed] ?? typed;
  const spec = COMMANDS[command];
  if (!spec) {
    throw new CliUsageError(`Unknown command "${typed}".`);
  }
  if (spec.passthrough) {
    const before = shielded.slice(0, commandIndex);
    const { values } = parseArgs({ args: before, options: GLOBAL_OPTIONS, strict: false });
    return { command, positionals: [], values, rest: argv.slice(commandIndex + 1), help: false };
  }

  let parsed: ReturnType<typeof parseArgs>;
  try {
    parsed = parseArgs({
      args: shielded,
      options: { ...GLOBAL_OPTIONS, ...spec.options },
      strict: true,
      allowPositionals: true
    });
  } catch (err) {
    throw new CliUsageError(err instanceof Error ? err.message : String(err), command);
  }
  const values: CliInvocation["values"] = {};
  for (const [key, value] of Object.entries(parsed.values)) {
    values[key] = typeof value === "string" ? unshield(value) : Array.isArray(value) ? value.map((v) => unshield(String(v))) : value;
  }
  const positionals = parsed.positionals.map(unshield).slice(1);
  const invocation = { command, positionals, values, rest: [], help: values.help === true };
  if (!invocation.help) {
    validateArity(command, spec, positionals);
  }
  return invocation;
}

function validateArity(command: string, spec: CommandSpec, positionals: readonly string[]): void {
  let arity = spec.args;
  let label = command;
  let given = positionals.length;
  if (spec.subcommands) {
    const sub = positionals[0];
    const names = Object.keys(spec.subcommands).join("|");
    if (sub === undefined) {
      throw new CliUsageError(`Missing subcommand for "${command}" (expected ${names}).`, command);
    }
    arity = spec.subcommands[sub];
    if (!arity) {
      throw new CliUsageError(`Unknown subcommand "${command} ${sub}" (expected ${names}).`, command);
    }
    label = `${command} ${sub}`;
    given -= 1;
  }
  const [min, max] = arity ?? NO_ARGS;
  if (given < min) {
    throw new CliUsageError(`Missing argument for "${label}".`, command);
  }
  if (given > max) {
    throw new CliUsageError(`Too many arguments for "${label}".`, command);
  }
}

export function optString(inv: CliInvocation, name: string): string | undefined {
  const value = inv.values[name];
  return typeof value === "string" ? value : undefined;
}

export function optBool(inv: CliInvocation, name: string): boolean {
  return inv.values[name] === true;
}

export function optList(inv: CliInvocation, name: string): string[] {
  const value = inv.values[name];
  return Array.isArray(value) ? value : typeof value === "string" ? [value] : [];
}

export function formatUsage(command?: string): string {
  const spec = command ? COMMANDS[ALIASES[command] ?? command] : undefined;
  if (spec) {
    return `Usage:\n${spec.usage.map((line) => `  ${line}`).join("\n")}\n`;
  }
  const lines = Object.values(COMMANDS).flatMap((c) => c.usage);
  return `Gordian CLI - desktop browser control for agents

Usage:
${lines.map((line) => `  ${line}`).join("\n")}

Global options:
  --state-dir <dir>   State directory (default: $GORDIAN_STATE_DIR or ~/.gordian)
  --headless          Start the app without a visible window
  --timeout <ms>      Budget for each browser call and page load (default: $GORDIAN_TIMEOUT_MS)
  -h, --help          Show help for a command
`;
}
