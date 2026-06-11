import { defineConfig } from "pinpoint/config";

export default defineConfig({
  nodes: [
    {
      type: "export-literal-union",
      glob: "src/events.ts",
      kind: "event_action",
      typeName: "Action",
    },
  ],
  edges: [
    {
      type: "call",
      callee: "emit",
      edgeKind: "emits",
      dst: { argIndex: 0, literal: true, toNodeKind: "event_action" },
    },
    {
      type: "call",
      callee: "on",
      glob: "src/handlers.ts",
      edgeKind: "listens_to",
      dst: { argIndex: 0, literal: true, toNodeKind: "event_action" },
    },
  ],
  boundaries: [{ name: "util must not import main", fromGlob: "src/util.ts", toGlob: "src/main.ts" }],
});
