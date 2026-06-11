/**
 * Reference convention config for the figurints repo.
 * Copy to <figurints>/pinpoint.config.ts (or point PINPOINT_CONFIG at it).
 */
import { defineConfig } from "pinpoint/config";

const HTTP_METHODS = ["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"];

export default defineConfig({
  nodes: [
    // app/api/attendance/[id]/route.ts exporting POST → route "POST /api/attendance/:id"
    {
      type: "file",
      glob: "app/api/**/route.ts",
      kind: "route",
      derive: (p, f) =>
        f.exportedFunctions
          .filter((fn) => HTTP_METHODS.includes(fn.name))
          .map((fn) => ({
            name: `${fn.name} /${p
              .replace(/^app\//, "")
              .replace(/\/route\.ts$/, "")
              .replace(/\[(\w+)\]/g, ":$1")}`,
            line: fn.startLine,
            meta: { method: fn.name },
          })),
    },
    {
      type: "file",
      glob: "lib/services/*-service.ts",
      kind: "service",
      derive: (p) => {
        const m = /([\w-]+)-service\.ts$/.exec(p);
        return m ? { name: m[1]! } : null;
      },
    },
    // Event actions are the keys of interface EventMetadata ("excuse.approved": {…})
    {
      type: "export-literal-union",
      glob: "lib/events/actions.ts",
      kind: "event_action",
      typeName: "EventMetadata",
    },
    // Permissions are the keys of the PERMISSIONS const bitfield map
    {
      type: "export-literal-union",
      glob: "lib/permissions.ts",
      kind: "permission",
      typeName: "PERMISSIONS",
    },
    { type: "prisma-models", schema: "prisma/schema.prisma" },
  ],
  edges: [
    // await emit(ctx, "excuse.approved", subject, metadata)
    {
      type: "call",
      callee: "emit",
      edgeKind: "emits",
      dst: { argIndex: 1, literal: true, toNodeKind: "event_action" },
    },
    // on("excuse.approved", handler) in lib/events/handlers/
    {
      type: "call",
      callee: "on",
      glob: "lib/events/handlers/**",
      edgeKind: "listens_to",
      dst: { argIndex: 0, literal: true, toNodeKind: "event_action" },
    },
    // ctx.db.attendanceRecord.… → touches_model AttendanceRecord
    {
      type: "member-access",
      root: "ctx.db",
      edgeKind: "touches_model",
      toNodeKind: "prisma_model",
      mapName: (m) => (m.startsWith("$") ? null : m.charAt(0).toUpperCase() + m.slice(1)),
    },
    // buildContext({ requirePerm: "MANAGE_ATTENDANCE" })
    {
      type: "call-options-literal",
      callee: "buildContext",
      prop: "requirePerm",
      edgeKind: "requires_perm",
      toNodeKind: "permission",
    },
    // routes importing Zod schemas from lib/validation/
    {
      type: "identifier-ref",
      glob: "app/api/**/route.ts",
      importFromGlob: "lib/validation/**",
      edgeKind: "validates",
    },
  ],
  boundaries: [
    {
      name: "services must not import other services",
      fromGlob: "lib/services/**",
      toGlob: "lib/services/**",
    },
    {
      name: "routes must not import raw prisma",
      fromGlob: "app/api/**",
      toGlob: "lib/prisma.ts",
    },
    {
      name: "services must not import app code",
      fromGlob: "lib/services/**",
      toGlob: "app/**",
    },
  ],
});
