// B-1523 contract: the launchers hand a leg ONLY the allowlisted Figma launch metadata
// (container/figma/launch-metadata-keys.json), never the library map or the component map. Every worker-side
// reader of HARMONY_FIGMA_CONTEXT_B64 must reach the same answer from that stripped context as from the full row
// (the maps are read over RPC by `figma component` / `design adopt-check`, with the leg's own token).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Command } from "commander";
import { getAuthenticatedContext } from "../auth.js";
import { assertFigmaReady, type FigmaMetadata } from "../../agents/design-tools/figma.js";
import { defaultFigmaConnectionReader } from "../../tools/figma-connection.js";
import { readLaunchContext, registerFigmaCommands } from "./figma.js";

vi.mock("../auth.js", () => ({ getAuthenticatedContext: vi.fn() }));
vi.mock("../../agents/design-tools/figma.js", async (importOriginal) => ({
  ...await importOriginal<typeof import("../../agents/design-tools/figma.js")>(),
  readMountedFigmaToken: vi.fn(() => "fixture-access"),
}));

const KEYS_FILE = fileURLToPath(new URL("../../../container/figma/launch-metadata-keys.json", import.meta.url));
const ALLOWLIST = JSON.parse(readFileSync(KEYS_FILE, "utf8")) as string[];

const components = (n: number) =>
  Object.fromEntries(Array.from({ length: n }, (_, i) => [`Set ${i % 50}/Component ${i}`, `${i.toString(16).padStart(40, "0")}`]));

const FULL = {
  state: "connected",
  connections_enabled: true,
  workspace_id: "11111111-1111-4111-8111-111111111111",
  generation: 7,
  handle: "designer@example.invalid",
  library_file_key: "LIBKEY",
  working_file_key: "WORKKEY",
  access_expires_at: "2999-01-01T00:00:00Z",
  access_version: "projects/harmony-conductor/secrets/harmony-figma-ws-11111111-1111-4111-8111-111111111111-access/versions/4",
  pat_version: "projects/harmony-conductor/secrets/harmony-figma-ws-11111111-1111-4111-8111-111111111111-pat/versions/2",
  library_map_version: 2,
  library_refreshed_at: "2026-11-30T10:00:00Z",
  library_map_error: null,
  library_components: components(5000),
  component_map: components(500),
};
const strip = (m: Record<string, unknown>) => Object.fromEntries(Object.entries(m).filter(([k]) => ALLOWLIST.includes(k)));
const b64 = (m: unknown) => Buffer.from(JSON.stringify(m)).toString("base64");

const VARIANTS: [string, Record<string, unknown>][] = [
  ["connected", FULL],
  ["connected, no working file", { ...FULL, working_file_key: null }],
  ["reconnect (rewritten by the launcher)", { ...FULL, state: "reconnect", access_version: undefined, pat_version: undefined }],
  ["expired", { ...FULL, access_expires_at: "2000-01-01T00:00:00Z" }],
  ["disconnected", { state: "disconnected", connections_enabled: false }],
];

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { status: 200 })));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
  process.exitCode = 0;
});

describe("B-1523: the launch-metadata allowlist", () => {
  it("is a JSON array of strings that keeps every field a worker reader uses and drops both maps", () => {
    expect(Array.isArray(ALLOWLIST)).toBe(true);
    for (const k of ALLOWLIST) expect(typeof k).toBe("string");
    for (const k of ["state", "connections_enabled", "generation", "library_file_key", "working_file_key", "access_expires_at", "access_version", "pat_version"]) {
      expect(ALLOWLIST).toContain(k);
    }
    expect(ALLOWLIST).not.toContain("library_components");
    expect(ALLOWLIST).not.toContain("component_map");
    // positive control: the fixture really is large, and the stripped one really is small
    expect(b64(FULL).length).toBeGreaterThan(200_000);
    expect(b64(strip(FULL)).length).toBeLessThan(2_000);
  });

  it.each(VARIANTS)("defaultFigmaConnectionReader answers the same for the stripped context (%s)", async (_label, ctx) => {
    vi.stubEnv("HARMONY_FIGMA_CONTEXT_B64", b64(ctx));
    const full = await defaultFigmaConnectionReader.read();
    vi.stubEnv("HARMONY_FIGMA_CONTEXT_B64", b64(strip(ctx)));
    expect(await defaultFigmaConnectionReader.read()).toEqual(full);
  });

  it.each(VARIANTS)("readLaunchContext answers the same for every non-map field (%s)", (_label, ctx) => {
    vi.stubEnv("HARMONY_FIGMA_CONTEXT_B64", b64(ctx));
    const full = readLaunchContext();
    vi.stubEnv("HARMONY_FIGMA_CONTEXT_B64", b64(strip(ctx)));
    const stripped = readLaunchContext();
    expect(stripped === null).toBe(full === null);
    if (full) expect(stripped).toEqual(strip(full as Record<string, unknown>));
  });

  it.each(VARIANTS)("assertFigmaReady gives the same verdict (%s)", (_label, ctx) => {
    const verdict = (m: unknown) => {
      try { assertFigmaReady(m as FigmaMetadata, Date.now()); return "ready"; } catch (e) { return (e as Error).message; }
    };
    expect(verdict(strip(ctx))).toBe(verdict(ctx));
  });

  it.each(VARIANTS)("install-worker's frozen copy (state, generation, access_version, pat_version) is unchanged (%s)", (_label, ctx) => {
    const frozen = (m: Record<string, unknown>) => {
      const d = JSON.parse(Buffer.from(b64(m), "base64").toString()) as FigmaMetadata;
      return { state: d.state, generation: d.generation, access_version: d.access_version, pat_version: d.pat_version };
    };
    expect(frozen(strip(ctx))).toEqual(frozen(ctx));
  });

  // The frozen copy is compared against the live RPC answer: a match installs, a changed generation refuses.
  it.each([["unchanged connection", FULL], ["connection changed since launch", { ...FULL, generation: 8 }]])(
    "install-worker ends the same way from the stripped context (%s)", async (_label, live) => {
      const outcome = async (launchCtx: Record<string, unknown>) => {
        const dir = mkdtempSync(join(tmpdir(), "b1523-install-"));
        try {
          writeFileSync(join(dir, "config.toml"), 'model = "m"\n');
          vi.stubEnv("CODEX_HOME", dir);
          vi.stubEnv("HARMONY_FIGMA_CONTEXT_B64", b64(launchCtx));
          vi.mocked(getAuthenticatedContext).mockResolvedValue({ client: { rpc: async () => ({ data: live, error: null }) } } as never);
          const errs: string[] = [];
          const spy = vi.spyOn(process.stderr, "write").mockImplementation((s) => { errs.push(String(s)); return true; });
          process.exitCode = 0;
          const program = new Command();
          registerFigmaCommands(program);
          await program.parseAsync(["figma", "install-worker", "--adapter", "codex", "--plugin-dir", dir], { from: "user" });
          spy.mockRestore();
          return { exitCode: process.exitCode ?? 0, stderr: errs.join(""), config: readFileSync(join(dir, "config.toml"), "utf8") };
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      };
      const full = await outcome(FULL);
      const stripped = await outcome(strip(FULL));
      expect(stripped).toEqual(full);
      // positive controls: the two cases really take different branches
      if (live.generation === FULL.generation) expect(full.config).toContain("[mcp_servers.figma]");
      else { expect(full.config).not.toContain("[mcp_servers.figma]"); expect(full.stderr).toContain("Figma: configuration failed"); }
    });
});
