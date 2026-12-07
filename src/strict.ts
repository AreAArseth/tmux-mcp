import { z } from "zod";

/**
 * McpServer.tool() wraps a parameter shape in a plain z.object(), which strips
 * unknown keys. A call such as wait-command-completion({ timeout: 900 }) was
 * therefore accepted and ran with the defaults, although the advertised JSON
 * schema says additionalProperties: false. makeToolsStrict() swaps every tool's
 * input schema for a strict one that rejects unknown parameters by name.
 */

function editDistance(a: string, b: string): number {
  const row = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diagonal = row[0];
    row[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const above = row[j];
      row[j] = Math.min(row[j] + 1, row[j - 1] + 1, diagonal + (a[i - 1] === b[j - 1] ? 0 : 1));
      diagonal = above;
    }
  }
  return row[b.length];
}

/** Closest valid parameter name for an unknown one: prefix match first, then small edit distance. */
export function suggestParameter(unknown: string, valid: string[]): string | undefined {
  const lower = unknown.toLowerCase();
  const prefixed = valid.find(
    (name) => name.toLowerCase().startsWith(lower) || lower.startsWith(name.toLowerCase())
  );
  if (prefixed) return prefixed;
  let best: { name: string; distance: number } | undefined;
  for (const name of valid) {
    const distance = editDistance(lower, name.toLowerCase());
    if (distance <= 3 && (!best || distance < best.distance)) best = { name, distance };
  }
  return best?.name;
}

// Single quotes: the SDK embeds this message in JSON, where double quotes would show up escaped.
export function unknownParametersMessage(tool: string, unknown: string[], valid: string[]): string {
  const parts = unknown.map((key) => {
    const hint = suggestParameter(key, valid);
    return hint ? `Unknown parameter '${key}'; did you mean '${hint}'?` : `Unknown parameter '${key}'.`;
  });
  const validList = valid.length > 0 ? valid.join(", ") : "(none)";
  return `${parts.join(" ")} Tool ${tool} accepts: ${validList}.`;
}

export function strictToolSchema(tool: string, shape: z.ZodRawShape): z.ZodObject<z.ZodRawShape> {
  const valid = Object.keys(shape);
  return z
    .object(shape, {
      errorMap: (issue, ctx) =>
        issue.code === "unrecognized_keys"
          ? { message: unknownParametersMessage(tool, issue.keys, valid) }
          : { message: ctx.defaultError },
    })
    .strict();
}

interface RegisteredTools {
  _registeredTools?: Record<string, { inputSchema?: z.ZodObject<z.ZodRawShape> }>;
}

/** Call after every server.tool() registration and before server.connect(). */
export function makeToolsStrict(server: object): string[] {
  const registry = (server as RegisteredTools)._registeredTools;
  if (!registry) {
    throw new Error("MCP SDK no longer exposes _registeredTools; strict parameter checking cannot be applied");
  }
  const hardened: string[] = [];
  for (const [name, tool] of Object.entries(registry)) {
    if (!tool.inputSchema) continue;
    tool.inputSchema = strictToolSchema(name, tool.inputSchema.shape);
    hardened.push(name);
  }
  return hardened;
}
