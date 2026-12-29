import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return {
    ...actual,
    existsSync: vi.fn(() => false),
    mkdirSync: vi.fn(),
    readFileSync: vi.fn(() => ""),
  };
});

vi.mock("write-file-atomic", () => ({
  sync: vi.fn(),
}));

// One mock for input and password: tests drive either; `mask: true` shows the hidden prompt.
const { ask } = vi.hoisted(() => ({ ask: vi.fn() }));
vi.mock("@inquirer/prompts", () => ({
  checkbox: vi.fn(),
  confirm: vi.fn(),
  input: ask,
  password: ask,
}));

vi.mock("../catalog/types.js", () => ({
  loadCatalog: vi.fn(() => ({ mcp_servers: [] })),
}));

vi.mock("../sync/mcp-sync.js", () => ({
  addMcpServer: vi.fn(),
}));

vi.mock("./mcp-status.js", () => ({
  getSetupInstructions: vi.fn(() => ({})),
}));

import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { ExitPromptError } from "@inquirer/core";
import { confirm, input } from "@inquirer/prompts";
import { sync as writeFileAtomicSync } from "write-file-atomic";
import type { McpServerStatus } from "./mcp-status.js";
import { appendToShellConfig, setupServerEnvVars, setupSingleServer } from "./mcp-wizard.js";

const mockInput = vi.mocked(input);
const mockConfirm = vi.mocked(confirm);

function makeServer(overrides: Partial<McpServerStatus> = {}): McpServerStatus {
  return {
    name: "test-server",
    description: "A test server",
    category: "test",
    installed: true,
    requiredVars: ["TEST_TOKEN"],
    missingVars: ["TEST_TOKEN"],
    ready: false,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.TEST_TOKEN;
});

describe("setupServerEnvVars", () => {
  it("returns false and prints cancellation message when input() throws ExitPromptError (line 109-111)", async () => {
    mockInput.mockRejectedValueOnce(new ExitPromptError());

    const result = await setupServerEnvVars(makeServer());

    expect(result).toBe(false);
    const output = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(output).toContain("cancelled");
    expect(output).toContain("test-server");
  });

  it("invokes the validate callback passed to input() to cover line 103", async () => {
    // Capture the validate fn from the options passed to input() so we can invoke it directly.
    // Use `as never` to avoid fighting the inquirer InputConfig type (which requires a cancel method).
    type ValidateFn = (val: string) => boolean | string | Promise<boolean | string>;
    let capturedValidate: ValidateFn | undefined;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    mockInput.mockImplementationOnce((async (options: { validate?: ValidateFn }) => {
      capturedValidate = options.validate;
      return "my-token";
    }) as never);
    mockConfirm.mockResolvedValueOnce(false);

    await setupServerEnvVars(makeServer());

    expect(capturedValidate).toBeDefined();
    expect(capturedValidate!("hello")).toBe(true);
    expect(capturedValidate!("  ")).toBe("Value cannot be empty");
  });

  it("returns false and prints cancellation message when confirm() throws ExitPromptError (line 130-132)", async () => {
    mockInput.mockResolvedValueOnce("my-token");
    mockConfirm.mockRejectedValueOnce(new ExitPromptError());

    const result = await setupServerEnvVars(makeServer());

    expect(result).toBe(false);
    const output = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(output).toContain("cancelled");
    expect(output).toContain("test-server");
  });

  it("re-throws non-ExitPromptError errors from confirm() (line 134)", async () => {
    mockInput.mockResolvedValueOnce("my-token");
    const boom = new Error("unexpected confirm failure");
    mockConfirm.mockRejectedValueOnce(boom);

    await expect(setupServerEnvVars(makeServer())).rejects.toThrow("unexpected confirm failure");
  });
});

describe("setupServerEnvVars when the shell file cannot be written", () => {
  it("does not say that the variable was saved", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(mkdirSync).mockImplementationOnce(() => {
      throw new Error("EACCES: permission denied");
    });
    mockInput.mockResolvedValueOnce("my-token");
    mockConfirm.mockResolvedValueOnce(true);
    try {
      await expect(setupServerEnvVars(makeServer())).resolves.toBe(true);
      const printed = vi.mocked(console.log).mock.calls.flat().join("\n");
      expect(printed).toContain("0 of 1 var(s) saved");
      expect(printed).toContain("Fix the reason above, then retry.");
      expect(printed).not.toContain("✓ 1 var(s) saved");
      expect(printed).not.toContain("test-server configured.");
      expect(process.exitCode).toBe(1);
    } finally {
      process.exitCode = undefined;
    }
  });
});

describe("setupSingleServer", () => {
  it("returns early with cancellation message when ExitPromptError propagates from setupServerEnvVars (lines 180-182)", async () => {
    // Server is installed with missing vars — calls setupServerEnvVars which calls input()
    // Throw ExitPromptError from outside the inner try/catch so it bubbles to the outer handler
    mockInput.mockResolvedValueOnce("my-token");
    const exitError = new ExitPromptError();
    // The confirm() throw bubbles out of setupServerEnvVars's catch only if it's NOT ExitPromptError there,
    // so instead we throw ExitPromptError from setupServerEnvVars' confirm catch, which returns false,
    // but to trigger the OUTER catch in setupSingleServer we need a path that throws ExitPromptError at the top level.
    // setupSingleServer calls confirm() itself when server is not installed.
    mockConfirm.mockRejectedValueOnce(exitError);

    await setupSingleServer(makeServer({ installed: false }));

    const output = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(output).toContain("cancelled");
  });

  it("returns early without calling env setup when server has no missing vars", async () => {
    const server = makeServer({ missingVars: [] });

    await setupSingleServer(server);

    expect(mockInput).not.toHaveBeenCalled();
    const output = [
      ...(console.log as ReturnType<typeof vi.fn>).mock.calls,
      ...(console.error as ReturnType<typeof vi.fn>).mock.calls,
    ]
      .flat()
      .join(" ");
    expect(output).toContain("fully configured");
  });
});

describe("appendToShellConfig", () => {
  it("warns and prints manual instruction when write fails", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(existsSync).mockReturnValue(false);
    vi.mocked(mkdirSync).mockImplementation(() => {
      throw new Error("EACCES: permission denied");
    });

    appendToShellConfig("MY_KEY", "my-value");

    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("Could not write"));
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("MY_KEY"));
  });

  it("returns false and never prints the value when the write fails", () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.mocked(existsSync).mockReturnValue(false);
    vi.mocked(mkdirSync).mockImplementation(() => {
      throw new Error("EACCES: permission denied");
    });

    expect(appendToShellConfig("MY_KEY", "my-secret-value")).toBe(false);

    const output = vi.mocked(console.warn).mock.calls.flat().join("\n");
    expect(output).toContain("export MY_KEY=");
    expect(output).not.toContain("my-secret-value");
  });

  it("keeps a $& in the value literal when it updates an existing line", () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue('export K="old-secret"\n');
    vi.mocked(writeFileAtomicSync).mockReturnValue(undefined);

    expect(appendToShellConfig("K", "ab$&cd")).toBe(true);

    const writtenContent = vi.mocked(writeFileAtomicSync).mock.calls[0]?.[1] as string;
    expect(writtenContent).toBe('export K="ab\\$&cd"\n');
  });

  function updateLine(content: string, value = "east"): { saved: boolean; written?: string } {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue(content);
    vi.mocked(writeFileAtomicSync).mockReset();
    const saved = appendToShellConfig("REGION", value);
    return { saved, written: vi.mocked(writeFileAtomicSync).mock.calls[0]?.[1] as string | undefined };
  }

  it.each([
    ["export REGION=west LANG=C\n", 'export REGION="east" LANG=C\n'],
    ['export REGION="us west" # home\n', 'export REGION="east" # home\n'],
    ["export REGION='west'; export LANG=C\n", 'export REGION="east"; export LANG=C\n'],
    ["export REGION=$(pass show region) LANG=C\n", 'export REGION="east" LANG=C\n'],
    ["export REGION=\nexport LANG=C\n", 'export REGION="east"\nexport LANG=C\n'],
    ['export REGION="a"$(cmd)\n', 'export REGION="east"\n'],
    ["set -gx REGION us west; set -gx LANG C\n", 'export REGION="east"; set -gx LANG C\n'],
  ])("replaces one assignment and keeps the rest of %j (#3212)", (before, after) => {
    vi.stubEnv("SHELL", "/bin/zsh");

    expect(updateLine(before)).toEqual({ saved: true, written: after });
    vi.unstubAllEnvs();
  });

  it("leaves a line alone when it cannot tell where the value ends (#3212)", () => {
    expect(updateLine('export REGION="west LANG=C\n')).toEqual({ saved: false, written: undefined });
  });

  it.each([
    'export REGION="$(op read "op://P/My Item/token")"\n',
    "export REGION=${REGION:-us west}\n",
    'export REGION=$(printf "1) west")\n',
    'set -gx REGION (printf "1); west")\n',
    "export REGION=$(case $HOST in prod) echo west;; *) echo east;; esac)\n",
    "export REGION=$(a $(b))\n",
    "export REGION=$'O\\'Brien West'\n",
    "set -gx REGION 'a\\' ; b'\n",
  ])("leaves %j alone: the end of its value is not clear (#3212)", (before) => {
    expect(updateLine(before)).toEqual({ saved: false, written: undefined });
  });

  it("appends to shell config on success", () => {
    vi.mocked(existsSync).mockReturnValue(false);
    vi.mocked(mkdirSync).mockReturnValue(undefined);
    vi.mocked(writeFileAtomicSync).mockReturnValue(undefined);

    appendToShellConfig("MY_KEY", "my-value");

    expect(writeFileAtomicSync).toHaveBeenCalled();
  });

  it("escapes shell-special characters in values", () => {
    vi.mocked(existsSync).mockReturnValue(false);
    vi.mocked(mkdirSync).mockReturnValue(undefined);
    vi.mocked(writeFileAtomicSync).mockReturnValue(undefined);

    appendToShellConfig("MY_KEY", 'value"with$pecial`chars\\');

    const writtenContent = vi.mocked(writeFileAtomicSync).mock.calls[0]?.[1] as string;
    expect(writtenContent).toContain('\\"');
    expect(writtenContent).toContain("\\$");
    expect(writtenContent).toContain("\\`");
    expect(writtenContent).toContain("\\\\");
    expect(writtenContent).not.toContain('value"with');
  });

  it("updates existing var with escaped regex in varName", () => {
    vi.mocked(existsSync).mockReturnValue(true);
    vi.mocked(readFileSync).mockReturnValue('export MY.KEY="old-value"\n');
    vi.mocked(writeFileAtomicSync).mockReturnValue(undefined);

    appendToShellConfig("MY.KEY", "new-value");

    const writtenContent = vi.mocked(writeFileAtomicSync).mock.calls[0]?.[1] as string;
    expect(writtenContent).toContain("new-value");
    expect(writtenContent).not.toContain("old-value");
  });
});

describe("setupLink rendering — setupServerEnvVars", () => {
  it("prints a Setup guide line with a clickable URL when setupLink is present", async () => {
    mockInput.mockResolvedValue("xoxb-abc123");
    mockConfirm.mockResolvedValue(false); // skip saving to avoid side effects

    const server = makeServer({
      name: "slack-work",
      setupLink: "https://docs.google.com/document/d/example/edit",
    });

    await setupServerEnvVars(server);

    const output = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(output).toContain("Setup guide:");
    expect(output).toContain("https://docs.google.com/document/d/example/edit");
  });

  it("omits the Setup guide line when setupLink is undefined", async () => {
    mockInput.mockResolvedValue("xoxb-abc123");
    mockConfirm.mockResolvedValue(false);

    const server = makeServer({ name: "generic-server" });

    await setupServerEnvVars(server);

    const output = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(output).not.toContain("Setup guide:");
  });
});

describe("setupLink rendering — setupSingleServer", () => {
  it("prints the Setup guide line in the single-server flow when installed and setupLink is set", async () => {
    mockInput.mockResolvedValue("xoxb-abc123");
    mockConfirm.mockResolvedValue(false);

    const server = makeServer({
      name: "slack-work",
      installed: true,
      setupLink: "https://docs.google.com/document/d/example/edit",
    });

    await setupSingleServer(server);

    const output = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(output).toContain("Setup guide:");
    expect(output).toContain("https://docs.google.com/document/d/example/edit");
  });

  it("renders the Setup guide link alongside the note when both are present", async () => {
    mockInput.mockResolvedValue("xoxb-abc123");
    mockConfirm.mockResolvedValue(false);

    const server = makeServer({
      name: "slack-work",
      installed: true,
      note: "Approval required for Prod via ServiceNow.",
      setupLink: "https://docs.google.com/document/d/example/edit",
    });

    await setupSingleServer(server);

    const output = (console.log as ReturnType<typeof vi.fn>).mock.calls.flat().join("\n");
    expect(output).toContain("Approval required");
    expect(output).toContain("Setup guide:");
    expect(output).toContain("https://docs.google.com/document/d/example/edit");
  });
});

describe("the setup wizard never prints a value", () => {
  // Distinct ends, so a masked preview (first and last 4 characters) is caught too.
  const SECRET = "AAAAsecret-wizard-valueZZZZ";

  function everythingPrinted(): string {
    const calls = [
      ...vi.mocked(console.log).mock.calls,
      ...vi.mocked(console.error).mock.calls,
      ...vi.mocked(console.warn).mock.calls,
      ...vi.mocked(process.stdout.write).mock.calls,
      ...vi.mocked(process.stderr.write).mock.calls,
    ];
    return calls.flat().map(String).join("\n");
  }

  beforeEach(() => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    vi.mocked(existsSync).mockReturnValue(false);
    vi.mocked(mkdirSync).mockReturnValue(undefined);
  });

  it("asks with hidden input, and refuses an empty value when there is none to keep", async () => {
    mockInput.mockResolvedValue(SECRET);
    mockConfirm.mockResolvedValue(true);
    await setupServerEnvVars(makeServer());
    expect(mockInput).toHaveBeenCalledWith(expect.objectContaining({ mask: true }));
    const { validate } = mockInput.mock.calls[0]?.[0] as { validate: (value: string) => boolean | string };
    expect(validate("")).toBe("Value cannot be empty");
  });

  it("does not offer to keep an empty current value", async () => {
    process.env.TEST_TOKEN = "";
    mockInput.mockResolvedValue(SECRET);
    mockConfirm.mockResolvedValue(false);
    await setupServerEnvVars(makeServer({ missingVars: [] }));
    const { validate } = mockInput.mock.calls[0]?.[0] as { validate: (value: string) => boolean | string };
    expect(validate("")).toBe("Value cannot be empty");
  });

  it("prints key names only when the user declines to save", async () => {
    mockInput.mockResolvedValue(SECRET);
    mockConfirm.mockResolvedValue(false);
    await setupServerEnvVars(makeServer());
    const printed = everythingPrinted();
    expect(printed).toContain("TEST_TOKEN");
    for (const piece of [SECRET, "AAAA", "ZZZZ"]) expect(printed).not.toContain(piece);
  });

  it("prints key names only when the values are saved", async () => {
    mockInput.mockResolvedValue(SECRET);
    mockConfirm.mockResolvedValue(true);
    await setupServerEnvVars(makeServer());
    const printed = everythingPrinted();
    for (const piece of [SECRET, "AAAA", "ZZZZ"]) expect(printed).not.toContain(piece);
  });

  it("never shows the current value as the prompt default, and Enter keeps it", async () => {
    process.env.TEST_TOKEN = SECRET;
    mockInput.mockResolvedValue("");
    mockConfirm.mockResolvedValue(false);
    await setupServerEnvVars(makeServer({ missingVars: [] }));
    expect(JSON.stringify(mockInput.mock.calls)).not.toContain(SECRET);
    expect(process.env.TEST_TOKEN).toBe(SECRET);
    // Enter (empty or blank) is accepted only when a current value exists to keep.
    const { validate } = mockInput.mock.calls[0]?.[0] as { validate: (value: string) => boolean | string };
    expect(validate("")).toBe(true);
    expect(validate("  ")).toBe(true);
    for (const piece of [SECRET, "AAAA", "ZZZZ"]) expect(everythingPrinted()).not.toContain(piece);
  });
});
