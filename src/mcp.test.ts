import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { openableLink } from "./actions.ts";
import { createServer, parseSince, strandText } from "./mcp.ts";
import { handle } from "./server.ts";
import { harness } from "./test-harness.ts";

async function setup(komux?: (request: unknown) => Promise<{ ok: boolean; error?: string }>) {
  const { core, hear } = harness();
  await hear({ type: "snapshot", tabs: [{ id: 1, number: 1, name: "widgets", dir: "/w/stories/sc-7", labels: { strand: "sc-7" } }], agents: [{ paneId: 2, tabId: 1, state: "working" }], jobs: [] });
  const send = async (request: Parameters<typeof handle>[1]) => {
    const response = await handle(core, request);
    if (!response.ok) throw new Error(response.error);
    return response.result;
  };
  const server = createServer({ self: "komux:s1:2", dir: "/w/stories/sc-7" }, send, async () => core.snapshot(), komux);
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: "test", version: "0" });
  await client.connect(clientSide);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const result = await client.callTool({ name, arguments: args });
    return (result.content as { text: string }[])[0]!.text;
  };
  return { core, call };
}

describe("the ponpoko MCP", () => {
  test("split starts a fresh Claude in its own workspace for each part given a start, without taking the user there", async () => {
    const opened: unknown[] = [];
    const { core, call } = await setup(async (request) => (opened.push(request), { ok: true }));
    const text = await call("split", { names: [{ name: "froggy 2", start: { prompt: "Read plan.md, then split out the froggy changes.", dir: "/w/stories/sc-7/froggy-2" } }, { name: "notes", title: "Just a list item" }] });
    expect(text).toBe("Made sc-7 › froggy 2; sc-7 › notes. Started a Claude for froggy 2 in its own workspace.");
    expect(opened).toEqual([{ method: "project.open", params: { target: "/w/stories/sc-7/froggy-2", layout: "strand", args: { strand: "sc-7 › froggy 2", prompt: "Read plan.md, then split out the froggy changes." }, focus: false } }]);
    expect(core.snapshot().strands.map((strand) => strand.name)).toContain("froggy 2");
  });

  test("split still makes the strands when komux can't start a Claude, and says why", async () => {
    const { call } = await setup(async () => ({ ok: false, error: "No layout named strand" }));
    expect(await call("split", { names: [{ name: "part", start: { prompt: "go" } }] })).toBe("Made sc-7 › part. No Claude started for part: No layout named strand.");
  });

  test("agents link the strand to its pull request through status", async () => {
    const { core, call } = await setup();
    expect(await call("status", { text: "opened the PR", pr: "https://github.com/acme/widgets/pull/821/files" })).toBe("Now on sc-7, watching widgets#821.");
    expect(core.snapshot().strands[0]!.links.filter((link) => link.adapter === "github").map((link) => [link.ref, link.label])).toEqual([["https://github.com/acme/widgets/pull/821", "widgets#821"]]);
    expect(await call("status", { text: "pushed", pr: "acme/widgets#821" })).toContain("isn't a GitHub pull request URL");
  });

  test("agents can title the strands status and split make", async () => {
    const { core, call } = await setup();
    await call("status", { text: "starting", strand: "titles", title: "Let agents title strands" });
    await call("split", { names: [{ name: "status", title: "Title from status" }, "split"] });
    const titles = Object.fromEntries(core.snapshot().strands.map((entry) => [entry.name, entry.title]));
    expect(titles).toEqual({ "sc-7": "Widget CSV import", titles: "Let agents title strands", status: "Title from status", split: undefined });
  });

  test("agents say what they're doing on which strand, split it, ask others, and ask what needs the user", async () => {
    const { core, call } = await setup();
    await call("status", { text: "warming up" });
    expect(await call("split", { strand: "sc-7 › review findings", names: ["1", "2"] })).toBe("Made sc-7 › review findings › 1; sc-7 › review findings › 2.");
    expect(await call("status", { text: "fixing the report id", strand: "review findings › 1", page: "ponpoko/review-findings.md" })).toBe("Now on sc-7 › review findings › 1.");
    expect(await call("ask", { who: "Copilot", kind: "machine", what: "reviewing PR #821", strand: "review findings › 2" })).toBe("Asked on sc-7 › review findings › 2.");
    expect(await call("moves")).toBe("Nothing is waiting on the user.");
    const strand = await call("strand", { strand: "review findings" });
    expect(strand).toContain("Asked here and under it: 1 for Copilot");
    expect(strand).toContain("- 1: claude working, reported: fixing the report id");
    expect(strand).toContain("- 2: waiting on Copilot, reported: reviewing PR #821");
    expect(await call("requests", { strand: "review findings" })).toMatch(/^1 unanswered on sc-7 › review findings:\n- sc-7 › review findings › 2: for Copilot: reviewing PR #821, asked by claude \[ask\], now \(r\d+\)$/);
    expect(await call("requests", { strand: "sc-7 › review findings › 1" })).toBe("Nothing is asked on sc-7 › review findings › 1 or under it.");
    expect(await call("strand")).toContain("sc-7 › review findings › 1");
    expect(await call("changes", { since: "1970-01-01T00:00:00Z" })).toContain("agent: sc-7 › review findings › 2 → Copilot: reviewing PR #821");
    expect(await call("ask", { who: "Copilot", kind: "machine", what: "review in", over: true, strand: "review findings › 2" })).toContain("Answered");
    expect(await call("moves")).toBe("Nothing is waiting on the user.");
    await call("ask", { who: "you", kind: "you", what: "try the report", strand: "review findings › 2" });
    expect(await call("moves")).toMatch(/^1 strand waiting on the user, oldest first:\n- sc-7 › review findings › 2: claude · reported: try the report, now \(tab 1 widgets\)$/);
    expect(await call("done", { strand: "review findings › 2" })).toBe("sc-7 › review findings › 2 is done.");
    expect(core.snapshot().strands.map((entry) => entry.name)).toEqual(["sc-7", "review findings", "1"]);
  });

  test("outside komux, the strand tool finds the strand by directory, not by an unrelated wait", async () => {
    const { core } = await setup();
    core.wait({ strand: "elsewhere", who: "Copilot", kind: "machine", what: "review" });
    core.point("/w/stories/sc-7", "sc-7");
    expect(strandText(core.snapshot(), undefined, { dir: "/w/stories/sc-7/app" }).split("\n")[0]).toBe("sc-7  Widget CSV import");
  });

  test("errors come back as tool errors", async () => {
    const { call } = await setup();
    expect(await call("done", { strand: "nothing" })).toContain("no strand nothing");
  });

  test("reads spans and times", () => {
    expect(parseSince("90m", 10_000_000)).toBe(10_000_000 - 90 * 60_000);
    expect(parseSince("2026-11-06T00:00:00Z", 0)).toBe(Date.parse("2026-11-06T00:00:00Z"));
    expect(parseSince("soon", 0)).toBeUndefined();
  });
  test("forgives the usual slips: answering an ask with just who or just the strand, and a done on a path that doesn't exist", async () => {
    const { core, call } = await setup();
    expect(await call("status", { text: "warming up" })).toBe("Now on sc-7.");
    expect(await call("split", { names: ["review merlin", "docs"] })).toBe("Made sc-7 › review merlin; sc-7 › docs.");
    await call("ask", { who: "Copilot", kind: "machine", what: "reviewing PR #821", strand: "docs" });
    await call("ask", { who: "Sam", kind: "person", what: "the terms question", strand: "docs" });
    expect(await call("ask", { who: "copilot", over: true, strand: "docs" })).toBe("Answered on sc-7 › docs.");
    expect(core.snapshot().strands.find((strand) => strand.name === "docs")!.open.map((move) => move.by.who)).toEqual(["Sam"]);
    expect(await call("ask", { over: true, strand: "docs" })).toBe("Answered on sc-7 › docs.");
    expect(core.snapshot().strands.find((strand) => strand.name === "docs")!.open).toEqual([]);
    expect(await call("ask", { over: true, strand: "docs" })).toBe("ponpoko: no such wait: sc-7 › docs has no open wait");
    await call("ask", { who: "you", kind: "you", what: "try it in the browser", strand: "docs" });
    await call("ask", { who: "CI", kind: "machine", what: "the build", strand: "docs" });
    expect(await call("ask", { kind: "machine", over: true, strand: "docs" })).toBe("Answered on sc-7 › docs.");
    expect(core.snapshot().strands.find((strand) => strand.name === "docs")!.open.map((move) => move.what)).toEqual(["try it in the browser"]);
    await call("ask", { kind: "you", over: true, strand: "docs" });
    core.record("github", [
      { type: "player.joined", player: "person:the-team", kind: "person", who: "the team" },
      { type: "move.opened", move: "m-gh", strand: core.snapshot().strands.find((strand) => strand.name === "docs")!.id, player: "person:the-team", what: "0 of 1 reviews" },
    ]);
    expect(await call("ask", { who: "the team", over: true, strand: "docs" })).toContain("no such wait");
    await call("ask", { over: true, strand: "docs" });
    expect(core.snapshot().strands.find((strand) => strand.name === "docs")!.open.map((move) => move.what)).toEqual(["0 of 1 reviews"]);
    core.block(core.snapshot().strands.find((strand) => strand.name === "docs")!.id, core.snapshot().strands.find((strand) => strand.name === "review merlin")!.id);
    await call("ask", { over: true, strand: "docs" });
    await call("ask", { over: true, strand: "docs" });
    expect(Object.keys(core.snapshot().strands.find((strand) => strand.name === "docs")!.blockedOn)).toHaveLength(1);
    expect(await call("ask", { over: true, strand: "nowhere at all" })).toContain("ponpoko knows of no strand nowhere at all");
    expect(await call("done", { strand: "sc-7 › review merlins" })).toBe("ponpoko: ponpoko knows of no strand sc-7 › review merlins; the nearest is sc-7 › review merlin");
    expect(await call("done", { strand: "merlin" })).toContain("the nearest is sc-7 › review merlin");
    expect(await call("status", { line: "warming up" })).toContain("text");
    expect(await call("split", { strands: ["docs"] })).toContain("names");
  });
  test("o offers the notebook page, not the job or tab links ponpoko keeps on the strand", async () => {
    const { core, call } = await setup();
    await call("status", { text: "planning", page: "ponpoko/plan.md" });
    core.workFor({ strand: "sc-7", player: "job:s1:9" });
    const strand = core.snapshot().strands.find((candidate) => candidate.name === "sc-7")!;
    expect(strand.links.map((link) => link.adapter).sort()).toContain("player-for");
    expect(openableLink(strand)?.ref).toBe("ponpoko/plan.md");
  });
});
