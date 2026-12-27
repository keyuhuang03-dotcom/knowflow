import { createServer } from "node:http";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { createPracticeHandler } from "./http-handler.mjs";

const owners = new Map([["Bearer mock-alice", "alice"], ["Bearer mock-bob", "bob"]]);
const fixture = JSON.parse(readFileSync(new URL("fixtures.json", import.meta.url)));

export function createMock() {
  const stores = Object.fromEntries(["sets", "setHeads", "attempts", "exports", "grades",
    "operations", "exportInputs", "references"].map(name => [name, new Map()]));
  return createServer(createPracticeHandler({
    stores,
    authenticate: req => owners.get(req.headers.authorization),
    select: (owner, input) => {
      if (input.subjectId !== fixture.subjectId || input.catalogVersion !== fixture.catalogVersion) return null;
      return fixture.questions.filter(question => question.owner === owner && question.confirmed &&
        (!input.nodeIds.length || question.nodes.some(node => input.nodeIds.includes(node))))
        .slice(0, input.limit).map(({ item }) => structuredClone(item));
    },
  }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createMock().listen(Number(process.env.W5_MOCK_PORT ?? 8875), "127.0.0.1", () => console.log("W5 mock on loopback"));
}
