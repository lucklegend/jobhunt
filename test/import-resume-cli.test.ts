import { spawn } from "node:child_process";
import { createServer, type Server } from "node:http";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import example from "../examples/profile.example.json" with { type: "json" };
import { ProfileSchema } from "../src/profile/schema.js";
import { ResumeProfileSchema } from "../src/resume/types.js";
import { makePdf } from "./helpers/make-pdf.js";

// Spawns the real CLI against a stub Ollama on a local port and temp dirs only.
// Plan steps: S8 (guard order, failure dump, re-check), S7 (backup), S5 (off-machine notice).

const repo = process.cwd();
const cli = join(repo, "src", "cli", "import-resume.ts");
const MODEL = "stub-model";
const resumeLines = ["Ana Reyes", "Backend Developer at Acme Test Co.", "ana.reyes@example.com", "Built billing APIs for five years."];
const importedProfile = ResumeProfileSchema.parse({ ...example, name: { first: "Imported", last: "Person" } });

interface Stub {
  server: Server;
  port: number;
  paths: string[];
  /** Runs when /api/chat is called, before the reply; lets a test change the disk mid-import. */
  onChat: () => Promise<void>;
  reply: () => string;
}

function startStub(): Promise<Stub> {
  return new Promise((resolve) => {
    const stub: Stub = {
      server: createServer((req, res) => {
        stub.paths.push(req.url ?? "");
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/api/tags") {
          res.end(JSON.stringify({ models: [{ name: `${MODEL}:latest` }] }));
          return;
        }
        req.resume();
        req.on("end", () => {
          stub.onChat().then(() => res.end(JSON.stringify({ message: { content: stub.reply() } })));
        });
      }),
      port: 0,
      paths: [],
      onChat: async () => {},
      reply: () => JSON.stringify(importedProfile),
    };
    stub.server.listen(0, "0.0.0.0", () => {
      const addr = stub.server.address();
      stub.port = typeof addr === "object" && addr ? addr.port : 0;
      resolve(stub);
    });
  });
}

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], env: Record<string, string>): Promise<Run> {
  const clean = Object.fromEntries(
    Object.entries(process.env).filter(([k, v]) => v !== undefined && !k.startsWith("JOBHUNT_") && k !== "OLLAMA_HOST" && k !== "ANTHROPIC_API_KEY"),
  );
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", cli, ...args], { cwd: repo, env: { ...clean, ...env } });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d) => (stdout += String(d)));
    child.stderr.on("data", (d) => (stderr += String(d)));
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

describe("import-resume CLI", () => {
  let dir: string;
  let stub: Stub;
  let profilePath: string;

  function env(host = `127.0.0.1:${stub.port}`): Record<string, string> {
    return { JOBHUNT_DATA: dir, JOBHUNT_SCORER: "ollama", JOBHUNT_OLLAMA_MODEL: MODEL, OLLAMA_HOST: host };
  }

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "jobhunt-cli-"));
    profilePath = join(dir, "profile.json");
    await writeFile(join(dir, "resume.pdf"), makePdf(resumeLines));
    stub = await startStub();
  });
  afterEach(async () => {
    await new Promise((done) => stub.server.close(done));
    await rm(dir, { recursive: true, force: true });
  });

  it("refuses a filled profile without --force, before any model call, and leaves it untouched", async () => {
    await writeFile(profilePath, "hand-filled, not even JSON");
    const run = await runCli([], env());
    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("already filled in");
    expect(run.stderr).toContain("--force");
    expect(await readFile(profilePath, "utf8")).toBe("hand-filled, not even JSON");
    expect(stub.paths).toEqual([]);
  }, 60_000);

  it("with --force replaces a filled profile and keeps its content in a timestamped .bak", async () => {
    await writeFile(profilePath, "hand-filled original");
    const run = await runCli(["--force"], env());
    expect(run.code).toBe(0);
    const files = await readdir(dir);
    const backups = files.filter((f) => /^profile\.json\.\d{8}-\d{6}.*\.bak$/.test(f));
    expect(backups).toHaveLength(1);
    expect(await readFile(join(dir, backups[0] ?? ""), "utf8")).toBe("hand-filled original");
    const saved = ProfileSchema.parse(JSON.parse(await readFile(profilePath, "utf8")));
    expect(saved.name.first).toBe("Imported");
    expect(saved.resumeFile).toBe("resume.pdf");
  }, 60_000);

  it("writes a missing profile with no backup", async () => {
    const run = await runCli([], env());
    expect(run.code).toBe(0);
    expect((await readdir(dir)).sort()).toEqual(["profile.json", "resume.pdf"]);
  }, 60_000);

  it("keeps a profile filled in during the model call as a .bak instead of overwriting it", async () => {
    stub.onChat = async () => {
      await writeFile(profilePath, "filled in while the model was thinking");
    };
    const run = await runCli(["--force"], env());
    expect(run.code).toBe(0);
    const backups = (await readdir(dir)).filter((f) => f.endsWith(".bak"));
    expect(backups).toHaveLength(1);
    expect(await readFile(join(dir, backups[0] ?? ""), "utf8")).toBe("filled in while the model was thinking");
  }, 60_000);

  it("on failure dumps the last reply into the data folder whatever --out is, and writes nothing to --out", async () => {
    stub.reply = () => "this is not json";
    const elsewhere = await mkdtemp(join(tmpdir(), "jobhunt-cli-out-"));
    try {
      const out = join(elsewhere, "compare.json");
      const run = await runCli(["--out", out], env());
      expect(run.code).not.toBe(0);
      expect(run.stderr).toContain("Could not build a valid profile after 3 attempts");
      expect(await readFile(join(dir, "profile.import-failed.json"), "utf8")).toBe("this is not json");
      expect(await readdir(elsewhere)).toEqual([]);
      expect(stub.paths.filter((p) => p === "/api/chat")).toHaveLength(3);
    } finally {
      await rm(elsewhere, { recursive: true, force: true });
    }
  }, 60_000);

  it("fails with a clear message when resume.pdf is missing, without calling the model", async () => {
    await rm(join(dir, "resume.pdf"));
    const run = await runCli([], env());
    expect(run.code).not.toBe(0);
    expect(run.stderr).toContain("Put your resume PDF there");
    expect(stub.paths).toEqual([]);
  }, 60_000);

  it("prints no off-machine notice for a local Ollama", async () => {
    const run = await runCli([], env());
    expect(run.stdout).not.toContain("will be sent to");
  }, 60_000);

  const lan = Object.values(networkInterfaces())
    .flat()
    .find((i) => i !== undefined && i.family === "IPv4" && !i.internal);

  it.skipIf(lan === undefined)("tells the user when Ollama is not on this machine", async () => {
    const run = await runCli([], env(`${lan?.address ?? ""}:${stub.port}`));
    expect(run.code).toBe(0);
    expect(run.stdout).toContain(`Your resume text will be sent to Ollama at http://${lan?.address ?? ""}:${stub.port}.`);
  }, 60_000);
});
